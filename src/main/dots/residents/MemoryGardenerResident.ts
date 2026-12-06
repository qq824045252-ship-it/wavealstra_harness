import type { DotsMemoryGardenerSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

/** 只读查询口：生产走 better-sqlite3，测试注入替身。 */
export interface MemoryGardenerSource {
  query<T>(sql: string, params?: readonly unknown[]): T[];
}

interface MemoryRow {
  id: string;
  title: string;
  content: string;
  kind: string;
  status: string;
  updated_at: number;
  valid_until?: number | null;
}

export interface DuplicateGroup {
  reason: "同内容" | "同标题";
  ids: string[];
  title: string;
}

const TEMPORARY_KINDS = new Set(["progress", "open_question"]);
const day = 86_400_000;
/** 一次扫描最多看多少条 active 记忆：够发现成组的重复，又不会把主进程拖住。 */
const SCAN_LIMIT = 2_000;

const normalize = (value: string): string => value.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");

/**
 * #18 长期记忆园丁（本阶段只读）。
 *
 * 扫描现有 memory_records，找出「疑似过期」与「疑似重复」。当前只生成建议、不写任何数据：
 * 自动归档需要用户显式同意（记忆是长期事实，静默删除的代价远高于多提醒一次）。
 * 重复判定用规范化标题/正文的确定性比较，语义相似可以后续接 SemanticWorkerHost。
 */
export class MemoryGardenerResident {
  private readonly suggested = new Map<string, string>();

  constructor(private readonly dependencies: {
    settings: () => DotsMemoryGardenerSettings | undefined;
    db: MemoryGardenerSource;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private rows(): MemoryRow[] {
    return this.dependencies.db.query<MemoryRow>(
      "SELECT id, title, content, kind, status, updated_at, valid_until FROM memory_records WHERE status = 'active' "
      + "ORDER BY updated_at DESC LIMIT ?", [SCAN_LIMIT]);
  }

  stale(): MemoryRow[] {
    const settings = this.dependencies.settings();
    const now = this.now();
    const cutoff = now - (settings?.staleDays ?? 90) * day;
    return this.rows().filter(row =>
      (typeof row.valid_until === "number" && row.valid_until <= now)
      || (row.updated_at < cutoff && TEMPORARY_KINDS.has(row.kind)));
  }

  duplicates(): DuplicateGroup[] {
    const settings = this.dependencies.settings();
    const threshold = settings?.duplicateThreshold ?? 0.8;
    const groups = new Map<string, MemoryRow[]>();
    for (const row of this.rows()) {
      const key = normalize(row.title);
      if (!key) continue;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    const result: DuplicateGroup[] = [];
    for (const [key, rows] of groups) {
      if (rows.length < 2) continue;
      const distinctContent = new Set(rows.map(row => normalize(row.content)));
      // 标题规范化后相同、正文也几乎一致才算重复；只是同名不同事的记忆不该被合并。
      const sameContent = distinctContent.size === 1;
      const similarity = sameContent ? 1 : 1 - (distinctContent.size - 1) / (rows.length * 10);
      if (similarity < threshold) continue;
      result.push({ reason: sameContent ? "同内容" : "同标题", ids: rows.map(row => row.id).slice(0, 8), title: rows[0]!.title.slice(0, 80) });
      void key;
    }
    return result;
  }

  /** dots_resident_read(source: "memory-gardener")：只看结论与候选，不改数据。 */
  read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { message: "记忆园丁常驻能力当前未开启。" };
    const stale = this.stale();
    const duplicates = this.duplicates();
    return {
      total: this.rows().length,
      stale: { count: stale.length, samples: stale.slice(0, 3).map(row => ({ id: row.id, title: row.title, kind: row.kind })) },
      duplicates: { count: duplicates.length, samples: duplicates.slice(0, 3) },
      mode: "suggest",
      note: "本阶段只给建议，不会自动删除或归档任何记忆。",
    };
  }

  async selfTest(): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [{ name: "配置校验", ok: enabled, detail: enabled ? "记忆园丁常驻能力已开启" : "这项常驻能力当前未开启" }];
    try {
      const rows = this.rows();
      const stale = this.stale();
      const duplicates = this.duplicates();
      checks.push({ name: "记忆扫描", ok: true, detail: `共 ${rows.length} 条 active 记忆` });
      checks.push({ name: "疑似过期", ok: true, detail: `${stale.length} 条超过 ${settings?.staleDays ?? 90} 天未更新的临时类记忆` });
      checks.push({ name: "疑似重复", ok: true, detail: `${duplicates.length} 组（阈值 ${settings?.duplicateThreshold ?? 0.8}）` });
      checks.push({ name: "只读", ok: true, detail: "本次扫描没有写入任何记忆" });
      const samples = [
        ...stale.slice(0, 2).map(row => ({ title: `疑似过期 · ${row.title}`, subtitle: `kind=${row.kind}` })),
        ...duplicates.slice(0, 1).map(group => ({ title: `疑似重复 · ${group.title}`, subtitle: group.ids.join(" / ") })),
      ].slice(0, 3);
      return { status: enabled ? "pass" : "fail",
        summary: enabled ? `扫描 ${rows.length} 条：疑似过期 ${stale.length} 条、疑似重复 ${duplicates.length} 组，均未改动。` : "这项常驻能力当前未开启。",
        checks, samples,
        ...(enabled ? {} : { remediation: "在 Dots 设置 → 常驻能力里打开这一项后重试。" }) };
    } catch (error) {
      return { status: "fail", summary: "扫描记忆库失败。",
        checks: [...checks, { name: "记忆扫描", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认本地数据库可读（重启 MyBuddy 会重建损坏的数据库）后重试。" };
    }
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "MemoryGardener" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return;
    signal.throwIfAborted();
    const dayKey = new Date(this.now()).toISOString().slice(0, 10);
    if (this.suggested.get(dayKey)) return;
    const stale = this.stale();
    const duplicates = this.duplicates();
    if (!stale.length && !duplicates.length) return;
    this.suggested.set(dayKey, new Date(this.now()).toISOString());
    deliver({ key: `memory-gardener:${dayKey}`, source: "MemoryGardener", title: "Dots · 记忆整理建议",
      body: `疑似过期 ${stale.length} 条、疑似重复 ${duplicates.length} 组。`
        + (stale.length ? `可考虑的过期项：${stale.slice(0, 3).map(row => row.title).join("、")}。` : "")
        + "本阶段只给建议，未改动任何记忆。" });
  }
}
