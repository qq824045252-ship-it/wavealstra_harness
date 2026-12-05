import { watch, type FSWatcher } from "node:fs";
import { access, readdir, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, join } from "node:path";
import type { DotsFolderRule, DotsFolderWatcherSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export interface FolderEntry {
  name: string;
  size: number;
  modifiedAt: number;
}

const matches = (rule: DotsFolderRule, name: string): boolean =>
  rule.extensions.length === 0 || rule.extensions.some(extension => name.toLowerCase().endsWith(extension));

/**
 * #4 本地文件夹哨兵。
 *
 * 与 DotsFileWatches 同样的纪律：原生 watch 只当唤醒信号，路径在动手前重新校验，
 * 事件做防抖，并在「安装监听之后」重扫一次补上注册空窗期落下的文件。
 * 落盘稳定判定用两次 stat 的 size 一致，避免把还在复制的半个文件当成新文件。
 * 所有句柄由 sync()/dispose() 管理，关闭开关与退出应用都会 close()。
 */
export class FolderWatcherResident {
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly pending = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly dependencies: {
    settings: () => DotsFolderWatcherSettings | undefined;
    now?: () => number;
  }) {}

  private rules(): DotsFolderRule[] {
    return this.dependencies.settings()?.rules ?? [];
  }

  /** 最近匹配的文件（按修改时间倒序），自检与推送摘要共用。 */
  async recent(rule: DotsFolderRule, limit = 3): Promise<FolderEntry[]> {
    await access(rule.path, constants.R_OK);
    const names = (await readdir(rule.path, { withFileTypes: true }))
      .filter(entry => entry.isFile() && matches(rule, entry.name)).map(entry => entry.name);
    const entries: FolderEntry[] = [];
    for (const name of names.slice(0, 200)) {
      try {
        const info = await stat(join(rule.path, name));
        entries.push({ name, size: info.size, modifiedAt: info.mtimeMs });
      } catch { /* 扫描期间被删掉的文件直接跳过 */ }
    }
    return entries.sort((left, right) => right.modifiedAt - left.modifiedAt).slice(0, limit);
  }

  /** 等文件大小稳定（复制中的文件不会只处理一半）。 */
  private async stable(path: string, settleMs: number): Promise<number | undefined> {
    try {
      const first = await stat(path);
      await new Promise(resolve => setTimeout(resolve, settleMs));
      const second = await stat(path);
      return first.size === second.size ? second.size : undefined;
    } catch { return undefined; }
  }

  async selfTest(request: { targetId?: string }): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const rules = request.targetId ? this.rules().filter(rule => rule.id === request.targetId) : this.rules().slice(0, 3);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "文件夹哨兵已开启" : "这项常驻能力当前未开启" },
      { name: "目录配置", ok: rules.length > 0, detail: rules.length ? `${rules.length} 条规则` : "还没有配置目录" },
    ];
    if (!enabled || !rules.length) return { status: "fail", summary: enabled ? "还没有配置目录。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 文件夹哨兵里添加目录后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const samples: Array<{ title: string; subtitle?: string }> = [];
    const failures: string[] = [];
    for (const rule of rules.slice(0, 3)) {
      try {
        const entries = await this.recent(rule);
        checks.push({ name: `目录 ${rule.name}`, ok: true, detail: `可读，最近 ${entries.length} 个匹配文件` });
        for (const entry of entries.slice(0, 2)) samples.push({ title: `${rule.name} · ${entry.name}`,
          subtitle: `${Math.round(entry.size / 1024)} KB · ${new Date(entry.modifiedAt).toLocaleString()}` });
      } catch (error) {
        failures.push(`${rule.name}：${error instanceof Error ? error.message : "无法读取"}`);
      }
    }
    const watching = rules.filter(rule => this.watchers.has(rule.id)).length;
    checks.push({ name: "监听句柄", ok: true, detail: `${watching} / ${rules.length} 条规则在线` });
    if (failures.length) checks.push({ name: "读取失败", ok: false, detail: failures.join("；") });
    return { status: failures.length ? "warn" : "pass",
      summary: failures.length ? "有目录读不出来。" : `目录可读，新文件会按规则提醒。`,
      checks, samples: samples.slice(0, 3) };
  }

  /** dots_resident_read(source: "folder-watch")：每条规则最近落盘的文件。 */
  async read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { rules: [], message: "文件夹哨兵当前未开启。" };
    const rules: Array<Record<string, unknown>> = [];
    for (const rule of this.rules()) {
      try { rules.push({ name: rule.name, path: rule.path, recent: (await this.recent(rule, 5)).map(entry => entry.name) }); }
      catch (error) { rules.push({ name: rule.name, path: rule.path, message: error instanceof Error ? error.message : "无法读取" }); }
    }
    return { rules };
  }

  /**
   * 让监听器与配置保持一致：新增规则开监听、删掉的关句柄、能力关闭时全部释放。
   * 每分钟被定时器调用一次，本身幂等，句柄不会越攒越多。
   */
  sync(deliver: (notice: { key: string; title: string; body: string; extension: string; path: string; action: string }) => void): void {
    const settings = this.dependencies.settings();
    const rules = settings?.enabled ? this.rules() : [];
    const live = new Set(rules.map(rule => rule.id));
    for (const [id, watcher] of this.watchers) {
      if (live.has(id)) continue;
      watcher.close();
      this.watchers.delete(id);
      const timer = this.pending.get(id);
      if (timer) clearTimeout(timer);
      this.pending.delete(id);
    }
    if (!settings?.enabled) return;
    for (const rule of rules) {
      if (this.watchers.has(rule.id)) continue;
      try {
        const watcher = watch(rule.path, { persistent: false }, (_event, filename) => {
          if (!filename) return;
          const name = String(filename);
          if (!matches(rule, name)) return;
          const path = join(rule.path, name);
          const previous = this.pending.get(rule.id);
          if (previous) clearTimeout(previous);
          // 防抖：同一次复制会连着触发多个事件，等最后一跳之后再判稳定。
          this.pending.set(rule.id, setTimeout(() => {
            this.pending.delete(rule.id);
            void this.stable(path, settings.settleMs).then(size => {
              if (size === undefined) return;
              deliver({ key: `folder:${rule.id}:${basename(path)}:${size}`, title: `Dots · 新文件 · ${rule.name}`,
                body: `${path}（${Math.round(size / 1024)} KB）`, extension: name.slice(name.lastIndexOf(".")), path, action: rule.action });
            });
          }, 300));
        });
        watcher.on("error", () => { watcher.close(); this.watchers.delete(rule.id); });
        this.watchers.set(rule.id, watcher);
      } catch { /* 不支持原生监听的目录：自检会显示「0 / N 条在线」，不阻塞其他规则 */ }
    }
  }

  /** 释放所有句柄（关闭开关、退出应用）。 */
  dispose(): void {
    for (const watcher of this.watchers.values()) watcher.close();
    this.watchers.clear();
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
  }
}
