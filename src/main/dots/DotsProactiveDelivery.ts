import type Database from "better-sqlite3";
import { discoveryUrl, type DiscoveryItem } from "../../shared/dots-discovery";
import { DOTS_TASK_ID } from "../../shared/dots";
import { encodeDotsCardMarker, stripDotsCardMarker, type DotsResidentCard } from "../../shared/dots-resident-card";
import type { DotsTodoRef } from "../../shared/todo-domain";
import type { DotsProactiveOutcome } from "../agent/durable/DurableDotsProactive";
import { saveDotsBrief, type DotsResidentSource } from "./DotsWorkspace";

export interface DotsProactiveNotice {
  key: string;
  source: DotsResidentSource;
  title: string;
  body: string;
  items?: DiscoveryItem[];
  intro?: string;
  /** 站内去向（如「打开收件箱」）：正文末尾补一行可点的引导，不打开外部浏览器。 */
  link?: { label: string; href: string };
  /** 跟催待办时携带的引用；普通提醒没有。 */
  todo?: DotsTodoRef;
  /** 常驻能力给的固定卡片：随正文一起落库，历史消息没有它时照旧渲染 Markdown。 */
  card?: DotsResidentCard;
}

const escapeMarkdown = (text: string) => text.replace(/[\\`*_{}\[\]<>()#+.!|~]/g, "\\$&");

/** 从队列行的 JSON 还原待办引用；损坏或缺失就当普通提醒投递。 */
function parseTodoRef(raw: string | null | undefined): DotsTodoRef | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<DotsTodoRef>;
    if (typeof value.id !== "string" || !value.id || typeof value.title !== "string" || !value.title) return undefined;
    return { ...value, id: value.id, title: value.title, sourceKind: value.sourceKind ?? "reminder" } as DotsTodoRef;
  } catch {
    return undefined;
  }
}

/** 提醒 → 对话正文：标题加粗、链接成行、末尾补站内去向（有的话），最后挂卡片负载。 */
export function renderDotsProactiveNotice(notice: DotsProactiveNotice) {
  const title = "**" + escapeMarkdown(notice.title.replace(/\s+/g, " ")) + "**";
  const links = notice.items?.flatMap(item => {
    const url = discoveryUrl(item.url);
    if (!url) return [];
    const label = escapeMarkdown(item.title.replace(/\s+/g, " "));
    return ["- [" + label + "](<" + url + ">)"
      + (item.summary ? " — " + escapeMarkdown(item.summary.replace(/\s+/g, " ")) : "")];
  }) ?? [];
  const sections = links.length ? [notice.intro && escapeMarkdown(notice.intro), links.join("\n")] : [escapeMarkdown(notice.body)];
  const markdown = [title, ...sections, internalLink(notice.link)].filter(Boolean).join("\n\n");
  // 卡片是隐藏标记：进对话历史即可渲染，旧消息/导出仍是一段普通 Markdown。
  return notice.card ? markdown + encodeDotsCardMarker(notice.card) : markdown;
}

/**
 * 站内跳转只放行已实现的 `mybuddy://` 路由：提醒正文会进聊天记录，不能把任意 scheme
 * 变成可点链接。标签照旧转义，地址必须是我们自己的形状。
 */
function internalLink(link: DotsProactiveNotice["link"]) {
  const label = link?.label.replace(/\s+/g, " ").trim();
  if (!label || !link) return;
  if (!/^mybuddy:\/\/(?:mailbox|task|space)\/[^\s)]+$/u.test(link.href)) return;
  return "[" + escapeMarkdown(label) + "](<" + link.href + ">)";
}

interface TaskNoticeRow {
  dedupe_key: string;
  source_id: "dots-google" | "dots-discovery";
  title: string;
  body: string | null;
  created_at: number;
}

export class DotsProactiveDelivery {
  private timer?: ReturnType<typeof setInterval>;
  private flight?: Promise<void>;

  constructor(private readonly db: Database.Database, private readonly paused: () => boolean,
    private readonly append: (key: string, text: string, todo: DotsTodoRef | undefined, isCurrent: () => boolean) => Promise<DotsProactiveOutcome>) {
    db.exec(`CREATE TABLE IF NOT EXISTS dots_proactive_delivery (
      delivery_key TEXT PRIMARY KEY, source TEXT NOT NULL, text TEXT NOT NULL, queued_at INTEGER NOT NULL,
      todo_json TEXT,
      message_id TEXT, workspace TEXT, archived_at INTEGER, archive_retry_at INTEGER
    )`);
    const columns = db.prepare("PRAGMA table_info(dots_proactive_delivery)").all() as { name: string }[];
    if (!columns.some((column) => column.name === "todo_json")) {
      db.exec("ALTER TABLE dots_proactive_delivery ADD COLUMN todo_json TEXT");
    }
  }

  private enqueue(notice: DotsProactiveNotice, timestamp: number) {
    this.db.prepare("INSERT OR IGNORE INTO dots_proactive_delivery(delivery_key,source,text,queued_at,todo_json) VALUES (?,?,?,?,?)")
      .run(notice.key, notice.source, renderDotsProactiveNotice(notice), timestamp, notice.todo ? JSON.stringify(notice.todo) : null);
  }

  post(notice: DotsProactiveNotice) {
    this.enqueue(notice, Date.now());
    void this.refresh();
  }

  /** Recover only notices already issued to the same Dots conversation. */
  restoreNotifications(findLinks: (key: string) => DiscoveryItem[] | undefined, now = Date.now()) {
    const rows = this.db.prepare(`SELECT dedupe_key,source_id,title,body,created_at FROM (
      SELECT dedupe_key,source_id,title,body,created_at FROM notifications
      WHERE task_id=? AND source_id IN ('dots-discovery','dots-google') AND dedupe_key IS NOT NULL
        AND dismissed_at IS NULL AND read_at IS NULL AND created_at>=?
      ORDER BY created_at DESC LIMIT 30
    ) ORDER BY created_at, dedupe_key`).all(DOTS_TASK_ID, now - 24 * 60 * 60_000) as TaskNoticeRow[];
    this.db.transaction(() => {
      for (const row of rows) this.enqueue({
        key: row.dedupe_key, source: row.source_id === "dots-google" ? "Google" : row.dedupe_key.startsWith("dream:") ? "Dream" : "RSS",
        title: row.title, body: row.body ?? "", items: findLinks(row.dedupe_key),
      }, row.created_at);
    })();
    void this.refresh();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.refresh(), 5_000);
    this.timer.unref();
    void this.refresh();
  }

  refresh() {
    if (!this.timer || this.paused()) return Promise.resolve();
    if (this.flight) return this.flight;
    const current = () => Boolean(this.timer) && !this.paused();
    const drain = async () => {
      const rows = this.db.prepare("SELECT delivery_key,text,todo_json FROM dots_proactive_delivery WHERE message_id IS NULL ORDER BY queued_at,rowid LIMIT 30")
        .all() as { delivery_key: string; text: string; todo_json: string | null }[];
      for (const row of rows) {
        if (!current()) return;
        const result = await this.append(row.delivery_key, row.text, parseTodoRef(row.todo_json), current);
        if (result.status === "pending") break;
        this.db.prepare("UPDATE dots_proactive_delivery SET message_id=?,workspace=? WHERE delivery_key=?")
          .run(result.messageId, result.workspace ?? null, row.delivery_key);
      }
      const archives = this.db.prepare(`SELECT delivery_key,source,text,workspace,queued_at FROM dots_proactive_delivery
        WHERE workspace IS NOT NULL AND archived_at IS NULL AND coalesce(archive_retry_at,0)<=? ORDER BY queued_at,rowid LIMIT 30`)
        .all(Date.now()) as { delivery_key: string; source: DotsResidentSource; text: string; workspace: string; queued_at: number }[];
      for (const row of archives) {
        if (!current()) return;
        // 落盘简报是纯 Markdown：隐藏卡片标记不外泄。
        try { saveDotsBrief(row.workspace, row.source, row.delivery_key, stripDotsCardMarker(row.text), row.queued_at); }
        catch {
          this.db.prepare("UPDATE dots_proactive_delivery SET archive_retry_at=? WHERE delivery_key=?")
            .run(Date.now() + 60_000, row.delivery_key);
          continue;
        }
        this.db.prepare("UPDATE dots_proactive_delivery SET archived_at=? WHERE delivery_key=?").run(Date.now(), row.delivery_key);
      }
    };
    this.flight = drain().catch(error => console.warn("[Dots] 主动消息尚未写入对话，将稍后重试。", error))
      .finally(() => { this.flight = undefined; });
    return this.flight;
  }

  async close() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.flight;
  }
}
