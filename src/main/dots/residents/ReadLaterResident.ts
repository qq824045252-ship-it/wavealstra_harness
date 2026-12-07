import type Database from "better-sqlite3";
import type { DotsReadLaterSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";
import { fetchRemoteUrl } from "../../capabilities/web-access/ssrf-protection";
import { readableText } from "./WebWatchResident";

export type ReadLaterStatus = "queued" | "ready" | "failed" | "digested";

export interface ReadLaterRow {
  id: string;
  url: string;
  title: string;
  status: ReadLaterStatus;
  summary: string;
  createdAt: number;
}

export interface ReadLaterStore {
  list(statuses: ReadLaterStatus[], limit: number): ReadLaterRow[];
  enqueue(url: string): ReadLaterRow | { duplicate: ReadLaterRow };
  markReady(id: string, title: string, summary: string): void;
  markFailed(id: string): void;
  markDigested(ids: string[]): void;
}

/** 生产存储：dots_read_later 表 + (status, created_at) 索引，IF NOT EXISTS 自建。 */
export class SqliteReadLaterStore implements ReadLaterStore {
  constructor(private readonly connection: Database.Database) {
    connection.exec(`CREATE TABLE IF NOT EXISTS dots_read_later(
      id TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued',
      summary TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_dots_read_later_status ON dots_read_later(status, created_at DESC)`);
  }

  private project(row: Record<string, unknown>): ReadLaterRow {
    return { id: String(row.id), url: String(row.url), title: String(row.title ?? ""),
      status: String(row.status) as ReadLaterStatus, summary: String(row.summary ?? ""), createdAt: Number(row.created_at) };
  }

  list(statuses: ReadLaterStatus[], limit: number): ReadLaterRow[] {
    const placeholders = statuses.map(() => "?").join(",");
    return (this.connection.prepare(`SELECT id,url,title,status,summary,created_at FROM dots_read_later
      WHERE status IN (${placeholders}) ORDER BY created_at DESC LIMIT ?`).all(...statuses, limit) as Array<Record<string, unknown>>)
      .map(row => this.project(row));
  }

  enqueue(url: string): ReadLaterRow | { duplicate: ReadLaterRow } {
    const existing = this.connection.prepare("SELECT id,url,title,status,summary,created_at FROM dots_read_later WHERE url=?").get(url) as
      Record<string, unknown> | undefined;
    if (existing) return { duplicate: this.project(existing) };
    const row: ReadLaterRow = { id: `rl-${Date.now().toString(36)}`, url, title: "", status: "queued", summary: "", createdAt: Date.now() };
    this.connection.prepare("INSERT INTO dots_read_later(id,url,title,status,summary,created_at) VALUES(?,?,'','queued','',?)")
      .run(row.id, row.url, row.createdAt);
    return row;
  }

  markReady(id: string, title: string, summary: string): void {
    this.connection.prepare("UPDATE dots_read_later SET title=?, summary=?, status='ready' WHERE id=?").run(title, summary, id);
  }

  markFailed(id: string): void {
    this.connection.prepare("UPDATE dots_read_later SET status='failed' WHERE id=?").run(id);
  }

  markDigested(ids: string[]): void {
    const statement = this.connection.prepare("UPDATE dots_read_later SET status='digested' WHERE id=?");
    for (const id of ids) statement.run(id);
  }
}

export interface ArticleDigest {
  title: string;
  summary: string;
  chars: number;
}

export type ArticleFetch = (url: string, signal: AbortSignal) => Promise<ArticleDigest>;

/** 生产抓取：复用 SSRF 守卫 + WebWatch 的正文提取。 */
export const ssrfGuardedArticleFetch: ArticleFetch = async (url, signal) => {
  const response = await fetchRemoteUrl(url, { signal, headers: { "user-agent": "MyBuddy-Dots-ReadLater/1.0" } });
  if (!response.ok) throw new Error(`页面返回 HTTP ${response.status}。`);
  const html = await response.text();
  const text = readableText(html);
  const title = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html)?.[1]?.trim();
  const sentences = text.split(/(?<=[。！？.!?])\s*/u).map(value => value.trim()).filter(Boolean);
  return { title: (title ?? text.slice(0, 60)).slice(0, 120), summary: sentences.slice(0, 3).join(" ").slice(0, 400), chars: text.length };
};

/**
 * #8 稍后阅读自动消化。
 *
 * 用户把链接丢进队列，后台空闲时抓正文、提炼三句摘要，晚上合成一条推送。
 * 抓取复用 fetchRemoteUrl（内网/元数据地址在发请求前就被拒）。自检是 dry-run：不入库、不改状态。
 */
export class ReadLaterResident {
  constructor(private readonly dependencies: {
    settings: () => DotsReadLaterSettings | undefined;
    store: ReadLaterStore;
    fetchArticle?: ArticleFetch;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  private fetchArticle(): ArticleFetch {
    return this.dependencies.fetchArticle ?? ssrfGuardedArticleFetch;
  }

  async selfTest(request: { targetId?: string }): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const checks = [{ name: "配置校验", ok: enabled, detail: enabled ? "稍后阅读已开启" : "这项常驻能力当前未开启" }];
    if (!enabled) return { status: "fail", summary: "这项常驻能力当前未开启。", checks,
      remediation: "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const queued = this.dependencies.store.list(["queued", "ready"], 10);
    const target = request.targetId
      ? queued.find(row => row.id === request.targetId)
      : queued[0];
    checks.push({ name: "队列", ok: true, detail: `待消化 ${queued.length} 条` });
    if (!target) return { status: "warn", summary: "队列是空的，先丢一个链接进来。", checks, samples: [] };
    try {
      const article = await this.fetchArticle()(target.url, new AbortController().signal);
      checks.push({ name: "正文提取", ok: article.chars > 0, detail: `${article.chars} 字` });
      checks.push({ name: "摘要", ok: Boolean(article.summary), detail: article.summary ? `${article.summary.length} 字` : "没有提取到摘要" });
      checks.push({ name: "只读", ok: true, detail: "测试没有写入队列，也没有改变状态" });
      return { status: "pass", summary: `${target.url} 抓到 ${article.chars} 字正文。`, checks,
        samples: [{ title: article.title || target.url, subtitle: article.summary }] };
    } catch (error) {
      return { status: "fail", summary: "抓取失败。",
        checks: [...checks, { name: "正文提取", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认链接可公开访问；内网与元数据地址会被安全策略拦截。" };
    }
  }

  async read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { items: [], message: "稍后阅读当前未开启。" };
    const items = this.dependencies.store.list(["queued", "ready"], 20);
    return { items: items.map(row => ({ id: row.id, url: row.url, title: row.title, status: row.status,
      summary: row.summary, ageHours: Math.round((this.now() - row.createdAt) / 3_600_000) })),
    nextDigestAt: settings.digestAt };
  }

  /** 后台消化：把 queued 的抓完；到点把 ready 的合成一条推送。 */
  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "ReadLater" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return;
    signal.throwIfAborted();
    const queued = this.dependencies.store.list(["queued"], 5);
    for (const row of queued) {
      signal.throwIfAborted();
      try {
        const article = await this.fetchArticle()(row.url, signal);
        this.dependencies.store.markReady(row.id, article.title, article.summary);
      } catch { this.dependencies.store.markFailed(row.id); }
    }
    const time = new Date(this.now());
    const nowClock = `${String(time.getHours()).padStart(2, "0")}:${String(time.getMinutes()).padStart(2, "0")}`;
    if (nowClock < settings.digestAt) return;
    const ready = this.dependencies.store.list(["ready"], 20);
    if (!ready.length) return;
    this.dependencies.store.markDigested(ready.map(row => row.id));
    deliver({ key: `read-later:${time.toISOString().slice(0, 10)}`, source: "ReadLater",
      title: `Dots · 稍后阅读 · ${ready.length} 篇`,
      body: ready.map(row => `${row.title || row.url}\n  ${row.summary.slice(0, 120)}`).join("\n") });
  }
}
