/**
 * PR 6 · SQLite 热查询巡检（EXPLAIN QUERY PLAN）。
 *
 * 目的：把「生产高频查询是否还在全表扫描」变成一条可重跑的门禁，而不是口头结论。
 * 做法：真实 AppDatabase + 真实量级种子数据 + ANALYZE 统计 → 对每条热查询取查询计划，
 * 出现「SCAN <基表>」（不带 USING INDEX 的全表扫描）即失败。
 *
 * 查询文本取自生产代码（行号见注释），参数用占位符/真实量级值替换，形状不简化。
 * 运行：pnpm run test:db-query-plan
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/main/db/AppDatabase";

type Row = { detail: string };

interface HotQuery {
  /** 巡检项：生产代码里的哪条路径。 */
  id: string;
  source: string;
  sql: string;
  params: unknown[] | Record<string, unknown>;
  /**
   * 允许的最差计划：默认要求零全表扫描。
   * "index-scan" 表示允许「SCAN <表> USING INDEX <索引>」（有序索引扫描），
   * 仅用于全局 ORDER BY 浏览这类天然要按序扫全部行的查询。
   */
  allow?: "index-scan";
  /** UPDATE 只审计划，不进基准（better-sqlite3 的 .all() 不接受写语句）。 */
  explainOnly?: boolean;
}

const spaces = 20;
const tasks = 12_000;
const todos = 6_000;
const usage = 12_000;
const memories = 5_000;
const items = 4_000;
const chunks = 15_000;
const jobs = 300;
const runs = 3_000;
const now = 1_770_000_000_000;

function seed(db: AppDatabase): void {
  const c = db.connection;
  // #20 的台账表由 RenewalExpiryResident 用 IF NOT EXISTS 自建；审计这里镜像同一份 DDL。
  c.exec(`CREATE TABLE IF NOT EXISTS dots_renewals(
    id TEXT PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, due_at INTEGER NOT NULL,
    cycle TEXT NOT NULL DEFAULT 'none', amount REAL NOT NULL DEFAULT 0,
    notified_stage TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_dots_renewals_due ON dots_renewals(due_at)`);
  c.exec(`CREATE TABLE IF NOT EXISTS dots_read_later(
    id TEXT PRIMARY KEY, url TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'queued',
    summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_dots_read_later_status ON dots_read_later(status, created_at DESC)`);
  c.exec(`CREATE TABLE IF NOT EXISTS dots_focus_buckets(
    day TEXT NOT NULL, app TEXT NOT NULL, category TEXT NOT NULL,
    seconds INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(day, app))`);
  // 收件箱直达：dots_todos.source_id → dots_proactive_delivery.delivery_key（主键）取 message_id。
  c.exec(`CREATE TABLE IF NOT EXISTS dots_proactive_delivery(
    delivery_key TEXT PRIMARY KEY, source TEXT NOT NULL, text TEXT NOT NULL, queued_at INTEGER NOT NULL,
    todo_json TEXT, message_id TEXT, workspace TEXT, archived_at INTEGER, archive_retry_at INTEGER)`);
  // #17 消息星标：复合主键去重 + 收藏时间索引供列表倒序。
  c.exec(`CREATE TABLE IF NOT EXISTS starred_messages(
    task_id TEXT NOT NULL, message_id TEXT NOT NULL, excerpt TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL, PRIMARY KEY(task_id, message_id));
    CREATE INDEX IF NOT EXISTS idx_starred_messages_created ON starred_messages(created_at DESC)`);
  const transaction = c.transaction(() => {
    const renewal = c.prepare("INSERT INTO dots_renewals(id,title,category,due_at,cycle,amount,notified_stage,updated_at) VALUES(?,?,'subscription',?,'yearly',0,'',?)");
    for (let i = 0; i < 2_000; i += 1) renewal.run(`rn-${i}`, `renewal ${i}`, now + i * 3_600_000, now);
    const readLater = c.prepare("INSERT INTO dots_read_later(id,url,title,status,summary,created_at) VALUES(?,?,'','ready','',?)");
    for (let i = 0; i < 2_000; i += 1) readLater.run(`rl-${i}`, `https://example.com/${i}`, now - i * 60_000);
    const focus = c.prepare("INSERT INTO dots_focus_buckets(day,app,category,seconds) VALUES(?,?,'coding',30)");
    const delivery = c.prepare("INSERT INTO dots_proactive_delivery(delivery_key,source,text,queued_at,message_id) VALUES(?,?,?,?,?)");
    for (let i = 0; i < 500; i += 1) delivery.run(`dl-${i}`, "RSS", "notice", now - i, `msg-${i}`);
    const starred = c.prepare("INSERT INTO starred_messages(task_id,message_id,excerpt,created_at) VALUES(?,?,?,?)");
    for (let i = 0; i < 300; i += 1) starred.run(`td-${i % 100}`, `msg-${i}`, `摘录 ${i}`, now - i * 60_000);
    // 跨 60 天铺开：只查某一天时 day 前缀才有选择性（否则全表扫描才是对的计划）。
    for (let i = 0; i < 2_000; i += 1) {
      const day = new Date(now - Math.floor(i / 34) * 86_400_000).toISOString().slice(0, 10);
      focus.run(day, `app-${i}`);
    }
    const space = c.prepare("INSERT INTO spaces(id,name,path,parent_id,sort_order,created_at,updated_at) VALUES(?,?,?,NULL,0,?,?)");
    for (let i = 0; i < spaces; i += 1) space.run(`sp-${i}`, `space ${i}`, `C:/ws/${i}`, now, now);

    const task = c.prepare(
      "INSERT INTO tasks(id,title,space_id,project_id,status,updated_at,session_file,cwd,archived,due_at,space_sort_order,is_favorited) VALUES(?,?,?,NULL,?,?,?,?,?,?,?,0)",
    );
    for (let i = 0; i < tasks; i += 1) {
      const status = i % 7 === 0 ? "in_progress" : i % 11 === 0 ? "failed" : "completed";
      task.run(
        `t-${i}`, `task ${i}`, `sp-${i % spaces}`, status, now - i * 1_000,
        `s-${i}.jsonl`, `C:/ws/${i % spaces}`, i % 3 === 0 ? 1 : 0,
        i % 4 === 0 ? now - 86_400_000 : null, i,
      );
    }

    const todo = c.prepare(
      "INSERT INTO dots_todos(id,title,source_kind,source_id,merge_key,status,due_at,snoozed_until,created_at,updated_at) VALUES(?,?,'manual',?,?,?,?,?,?,?)",
    );
    const statuses = ["inbox", "doing", "done", "archived"];
    for (let i = 0; i < todos; i += 1) {
      todo.run(
        `td-${i}`, `todo ${i}`, `manual:${i}`, `mk-${i}`, statuses[i % 4],
        i % 5 === 0 ? now - 3_600_000 : null, i % 6 === 0 ? now + 3_600_000 : null, now - i, now - i,
      );
    }

    const event = c.prepare(
      "INSERT INTO usage_events(entry_id,task_id,session_file,source_kind,provider,model,ts,total_tokens,cost_total) VALUES(?,?,?,'main','openai','gpt',?,10,0.01)",
    );
    for (let i = 0; i < usage; i += 1) {
      // 3 分钟一条：12000 条覆盖约 25 天，7 日预算查询才有真实的选择性（否则全表扫描才是最优计划）。
      event.run(`e-${i}`, `t-${i % tasks}`, `s-${i % tasks}.jsonl`, now - i * 180_000);
    }

    const memory = c.prepare(
      "INSERT INTO memory_records(id,kind,title,content,status,importance,explicit,source_type,content_hash,created_at,updated_at) VALUES(?,'fact',?,'body',?,1,0,'agent',?,?,?)",
    );
    const scope = c.prepare("INSERT INTO memory_scopes(id,memory_id,scope_type,scope_id,binding,created_at) VALUES(?,?,'workspace',?,'owned',?)");
    for (let i = 0; i < memories; i += 1) {
      memory.run(`m-${i}`, `memory ${i}`, i % 3 === 0 ? "superseded" : "active", `h-${i}`, now - i, now - i);
      scope.run(`ms-${i}`, `m-${i}`, `sp-${i % spaces}`, now);
    }
    c.prepare("INSERT INTO memory_scopes(id,memory_id,scope_type,scope_id,binding,created_at) VALUES('ms-global','m-0','global',NULL,'owned',?)").run(now);

    const libSpace = c.prepare("INSERT INTO library_spaces(id,name,kind,created_at,updated_at) VALUES(?,?,'personal',?,?)");
    for (let i = 0; i < spaces; i += 1) libSpace.run(`lib-${i}`, `library ${i}`, now, now);

    const item = c.prepare(
      "INSERT INTO library_items(id,space_id,collection_id,kind,title,filename,mime_type,size_bytes,owner,favorite,source_type,created_at,updated_at,trashed_at) VALUES(?,?,NULL,'markdown',?,?,'text/markdown',10,'',0,'created',?,?,NULL)",
    );
    for (let i = 0; i < items; i += 1) {
      item.run(`i-${i}`, `lib-${i % spaces}`, `item ${i}`, `item-${i}.md`, now - i, now - i);
    }

    const chunk = c.prepare("INSERT INTO library_chunks(id,item_id,chunk_index,content,char_offset,hash,updated_at) VALUES(?,?,?,?,?,?,?)");
    for (let i = 0; i < chunks; i += 1) {
      chunk.run(`c-${i}`, `i-${i % items}`, i % 8, `chunk body ${i}`, i * 100, `ch-${i}`, now - i);
    }

    const job = c.prepare(
      "INSERT INTO cron_jobs(id,name,prompt,schedule_type,schedule_expr,timezone,space_id,cwd,enabled,created_at,updated_at,last_run_at,execution_json) VALUES(?,?,?,'every','1h','Asia/Shanghai',?,?,?,?,?,NULL,'{}')",
    );
    for (let i = 0; i < jobs; i += 1) {
      job.run(`j-${i}`, `job ${i}`, "prompt", `sp-${i % spaces}`, `C:/ws/${i % spaces}`, i % 5 === 0 ? 0 : 1, now - i, now - i);
    }
    const run = c.prepare("INSERT INTO cron_runs(id,job_id,started_at,finished_at,status,error,task_id) VALUES(?,?,?,?,'success',NULL,?)");
    for (let i = 0; i < runs; i += 1) run.run(`r-${i}`, `j-${i % jobs}`, now - i * 60_000, now - i * 60_000 + 1_000, `t-${i % tasks}`);
  });
  transaction();
  // 统计信息决定计划质量：没有 ANALYZE，SQLite 只能猜，计划结论不可复现。
  c.exec("ANALYZE");
}

const queries: HotQuery[] = [
  // ── 1. tasks：空间内排序 / 归档过滤 / 侧栏按最近活动 ──────────────────────────
  {
    id: "tasks.space-order",
    source: "AppDatabase.applySpaceTaskOrder：SELECT id FROM tasks WHERE space_id = ? ORDER BY space_sort_order, updated_at, id",
    sql: "SELECT id FROM tasks WHERE space_id = ? ORDER BY space_sort_order ASC, updated_at ASC, id ASC",
    params: ["sp-3"],
  },
  {
    id: "tasks.space-archived-updated",
    source: "侧栏/归档视图：空间内未归档任务按最近活动倒序",
    sql: "SELECT id, title, status, updated_at FROM tasks WHERE space_id = ? AND archived = 0 ORDER BY updated_at DESC LIMIT 50",
    params: ["sp-3"],
  },
  {
    id: "tasks.due-overdue",
    source: "TaskBoardRepository.page（attention/today）：SELECT id,due_at FROM tasks WHERE archived=0 AND due_at<@end ...",
    sql: "SELECT id, due_at FROM tasks WHERE archived = 0 AND due_at IS NOT NULL AND due_at < ? AND status IS NOT 'completed' AND status IS NOT 'stopped'",
    params: [now],
  },

  // ── 2. dots_todos：待办收件箱计数与看板过滤 ─────────────────────────────────
  {
    id: "dots_todos.open-count",
    source: "TodoInboxService.countAsync：SELECT count(*) FROM dots_todos WHERE status IN ('inbox','doing')",
    sql: "SELECT count(*) AS n FROM dots_todos WHERE status IN ('inbox','doing')",
    params: [],
  },
  {
    id: "dots_todos.overdue-count",
    source: "TodoInboxService.countAsync.overdue",
    sql: "SELECT count(*) AS n FROM dots_todos WHERE status IN ('inbox','doing') AND due_at IS NOT NULL AND due_at < ?",
    params: [now],
  },
  {
    id: "dots_todos.active-merge",
    source: "CronTodoSync / TodoCapture：合并键去重",
    sql: "SELECT id FROM dots_todos WHERE merge_key = ? AND status IN ('inbox','doing') LIMIT 1",
    params: ["mk-42"],
  },
  {
    id: "dots_renewals.due-order",
    source: "R3 RenewalExpiryResident：台账按到期日升序（扫描 + 设置页列表）",
    sql: "SELECT id,title,category,due_at,cycle,amount,notified_stage FROM dots_renewals ORDER BY due_at",
    params: [],
    // 台账本来就是「全表按到期日排序」：走 due_at 索引顺序扫描是对的计划，不是基表顺序扫描。
    allow: "index-scan",
  },
  {
    id: "dots_renewals.mark-notified",
    source: "R3 RenewalExpiryResident.markNotified：按主键更新已提醒梯度（UPDATE 不进基准，只用 EXPLAIN 看计划）",
    sql: "UPDATE dots_renewals SET notified_stage=?, updated_at=? WHERE id=?",
    params: ["30,7", now, "rn-3"],
    explainOnly: true,
  },
  {
    id: "dots_read_later.queue",
    source: "R4 ReadLaterResident：按状态取最近待消化（status, created_at 索引）",
    sql: "SELECT id,url,title,status,summary,created_at FROM dots_read_later WHERE status IN ('queued') ORDER BY created_at DESC LIMIT ?",
    params: [5],
    allow: "index-scan",
  },
  {
    id: "dots_focus_buckets.today",
    source: "R4 FocusPulseResident.today：当日各应用时长（主键 (day, app) 前缀匹配）",
    sql: "SELECT app,category,seconds FROM dots_focus_buckets WHERE day=? ORDER BY seconds DESC LIMIT ?",
    params: ["2026-12-05", 20],
    allow: "index-scan",
  },
  {
    id: "dots_todos.inbox-with-message",
    source: "W1-A 收件箱直达：dots_todos 左连接 dots_proactive_delivery(delivery_key) 取原始 messageId",
    sql: "SELECT t.id,t.title,t.status,d.message_id AS delivery_message_id FROM dots_todos t LEFT JOIN dots_proactive_delivery d ON d.delivery_key = t.source_id WHERE t.status IN ('inbox','doing') ORDER BY t.created_at DESC LIMIT ?",
    params: [100],
    allow: "index-scan",
  },
  {
    id: "starred_messages.recent",
    source: "W2-A 星标列表：按收藏时间倒序（idx_starred_messages_created）",
    sql: "SELECT task_id,message_id,excerpt,created_at FROM starred_messages ORDER BY created_at DESC, rowid DESC LIMIT ?",
    params: [200],
    allow: "index-scan",
  },
  {
    id: "starred_messages.toggle-check",
    source: "W2-A 星标切换：复合主键等值查找（已收藏则取消）",
    sql: "SELECT 1 FROM starred_messages WHERE task_id=? AND message_id=?",
    params: ["td-1", "msg-1"],
  },
  {
    id: "usage_events.task-ts",
    source: "UsageStatsService 按任务聚合（task_id + ts 区间）",
    sql: "SELECT entry_id, input_tokens, output_tokens, total_tokens FROM usage_events WHERE task_id = ? AND ts >= ? ORDER BY ts",
    params: ["t-42", now - 86_400_000],
  },
  {
    id: "usage_events.session-live",
    source: "UsageStatsService 实时会话回放：WHERE session_file=? AND entry_id LIKE 'live:%' ORDER BY COALESCE(turn_index,0), ts",
    sql: "SELECT entry_id, ts, total_tokens FROM usage_events WHERE session_file = ? AND entry_id LIKE 'live:%' ORDER BY COALESCE(turn_index, 0), ts ASC",
    params: ["s-42.jsonl"],
  },
  {
    id: "usage_events.budget-totals",
    source: "R1 UsageBudgetResident.totals：今日/近 7 日费用与 token 合计",
    sql: "SELECT COALESCE(SUM(cost_total),0) AS cost, COALESCE(SUM(total_tokens),0) AS tokens, COUNT(*) AS calls FROM usage_events WHERE ts >= ?",
    params: [now - 7 * 86_400_000],
  },
  {
    id: "usage_events.budget-top-tasks",
    source: "R1 UsageBudgetResident.topTasks：窗口内按任务聚合费用 Top N",
    sql: "SELECT task_id, COALESCE(SUM(cost_total),0) AS cost, COALESCE(SUM(total_tokens),0) AS tokens, COUNT(*) AS calls FROM usage_events WHERE ts >= ? AND task_id IS NOT NULL GROUP BY task_id ORDER BY cost DESC LIMIT ?",
    params: [now - 7 * 86_400_000, 3],
  },

  // ── 4. memory_records / memory_scopes：作用域召回 ───────────────────────────
  {
    id: "memory.scope-records",
    source: "MemoryRepository.listScopeRecords：status + EXISTS(memory_scopes)",
    sql: `SELECT m.id, m.title FROM memory_records m WHERE m.status = ? AND EXISTS (
            SELECT 1 FROM memory_scopes s WHERE s.memory_id = m.id AND s.scope_type = ? AND COALESCE(s.scope_id,'') = ?
          ) ORDER BY m.id`,
    params: ["active", "workspace", "sp-3"],
    // 完整性枚举（对账要求「全量、非 top-N」）：按主键索引有序走完一遍才是正确计划。
    allow: "index-scan",
  },
  {
    id: "memory.scope-ids",
    source: "MemoryService：SELECT DISTINCT memory_id FROM memory_scopes WHERE scope_type=? AND scope_id=?",
    sql: "SELECT DISTINCT memory_id FROM memory_scopes WHERE scope_type = ? AND scope_id = ?",
    params: ["workspace", "sp-3"],
  },
  {
    id: "memory.explorer-scope",
    source: "MemoryRepository.listFiltered（设置页浏览：作用域 + 最近更新分页）",
    sql: `SELECT m.id, m.title, m.updated_at FROM memory_records m
          WHERE EXISTS (SELECT 1 FROM memory_scopes s WHERE s.memory_id = m.id AND s.scope_type = ? AND s.scope_id = ?)
          ORDER BY m.updated_at DESC, m.id DESC LIMIT ? OFFSET ?`,
    params: ["workspace", "sp-3", 50, 0],
    // 全局按最近更新浏览：驱动表没有选择性谓词，按 updated_at 索引有序扫描才是正确计划
    // （替换掉原来的全表扫描 + TEMP B-TREE）。
    allow: "index-scan",
  },
  {
    id: "memory.gardener-scan",
    source: "R1 MemoryGardenerResident：active 记忆按最近更新扫描（疑似过期/重复判定）",
    sql: "SELECT id, title, content, kind, status, updated_at FROM memory_records WHERE status = 'active' ORDER BY updated_at DESC LIMIT ?",
    params: [2000],
  },

  // ── 5. library_items / library_chunks：资料库列表与 chunk 读取 ───────────────
  {
    id: "library.items-space",
    source: "LibraryRepository.listItems：WHERE trashed_at IS NULL AND space_id=? ORDER BY updated_at DESC",
    sql: "SELECT id, title, updated_at FROM library_items WHERE trashed_at IS NULL AND space_id = ? ORDER BY updated_at DESC LIMIT 50",
    params: ["lib-3"],
  },
  {
    id: "library.item-by-name",
    source: "LibraryRepository.findByFilename：space_id + filename COLLATE NOCASE",
    sql: "SELECT id FROM library_items WHERE space_id = ? AND trashed_at IS NULL AND filename = ? COLLATE NOCASE LIMIT 1",
    params: ["lib-3", "item-3.md"],
  },
  {
    id: "library.chunks-of-item",
    source: "LibraryRepository.listChunks：WHERE item_id=? ORDER BY chunk_index",
    sql: "SELECT id, chunk_index, content FROM library_chunks WHERE item_id = ? ORDER BY chunk_index",
    params: ["i-42"],
  },

  // ── 6. cron_jobs / cron_runs：自动化列表与运行历史 ─────────────────────────
  {
    id: "cron_jobs.list-run-count",
    source: "AppDatabase.listCronJobs：全部 job + 每条 job 的 run_count 子查询",
    sql: `SELECT c.id, c.name, c.enabled,
            (SELECT COUNT(id) FROM cron_runs WHERE job_id = c.id AND CASE WHEN json_extract(c.execution_json, '$.reminder.kind') = 'bot-reminder' THEN status = 'success' ELSE status != 'skipped' END) AS run_count
          FROM cron_jobs c ORDER BY c.updated_at DESC`,
    params: [],
    // 自动化列表天生要列出全部 job 并按最近更新排序；子查询必须命中 cron_runs(job_id)。
    allow: "index-scan",
  },
  {
    id: "cron_jobs.enabled",
    source: "CronService 调度：已启用自动化（enabled + 最近更新）",
    sql: "SELECT id, name, schedule_type, schedule_expr, updated_at FROM cron_jobs WHERE enabled = 1 ORDER BY updated_at DESC",
    params: [],
  },
  {
    id: "cron_runs.by-job",
    source: "AppDatabase.listCronRuns：WHERE job_id IN (...) ORDER BY started_at DESC LIMIT",
    sql: "SELECT id, job_id, started_at, status FROM cron_runs WHERE job_id IN (?, ?) ORDER BY started_at DESC, id DESC LIMIT ?",
    params: ["j-1", "j-2", 50],
  },
  {
    id: "cron_runs.running",
    source: "AppDatabase.markInterruptedCronRuns 启动自愈：WHERE status='running'",
    sql: "SELECT id, job_id, task_id, started_at FROM cron_runs WHERE status = 'running'",
    params: [],
  },
];

/** 计划里的基表全表扫描（不带索引），以及「有序索引扫描」。 */
function classify(rows: readonly Row[]): { tableScans: string[]; indexScans: string[] } {
  const tableScans: string[] = [];
  const indexScans: string[] = [];
  for (const row of rows) {
    const detail = row.detail;
    if (!/\bSCAN\s+/.test(detail)) continue;
    if (/SCAN\s+CONSTANT ROW/.test(detail)) continue;
    if (/USING\s+(COVERING\s+)?INDEX/.test(detail)) { indexScans.push(detail); continue; }
    // 子查询里的 SCAN 同样算：它们是热路径上的同一笔开销。
    tableScans.push(detail);
  }
  return { tableScans, indexScans };
}

/** PR6 补齐的索引；用于 A/B 计时（同一批种子数据，仅摘掉索引）。 */
const PR6_INDEXES = [
  "idx_tasks_space_order",
  "idx_tasks_space_archived_updated",
  "idx_tasks_archived_due",
  "dots_todos_open_due",
  "idx_usage_events_task_ts",
  "idx_memory_records_updated",
  "idx_cron_runs_job_started",
  "idx_cron_runs_status_started",
  "idx_cron_runs_task",
  "idx_cron_jobs_enabled_updated",
  "idx_cron_jobs_updated",
  "idx_library_items_space_active",
];

/** 单条查询的 p50 耗时（毫秒，保留 3 位小数）。 */
function medianMs(run: () => void, samples = 7): number {
  const times: number[] = [];
  for (let index = 0; index < samples; index += 1) {
    const started = performance.now();
    run();
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  return Math.round(times[Math.floor(times.length / 2)]! * 1000) / 1000;
}

const root = mkdtempSync(join(tmpdir(), "mybuddy-query-plan-"));
const dbPath = join(root, "app.db");
const failures: string[] = [];
let checked = 0;
try {
  const db = new AppDatabase(dbPath);
  try {
    const seedStarted = performance.now();
    seed(db);
    const seedMs = Math.round(performance.now() - seedStarted);
    console.log(`db-query-plan: 种子数据渲染完成 ${seedMs}ms（tasks=${tasks} todos=${todos} usage=${usage} memory=${memories} chunks=${chunks} cron_runs=${runs}）`);
    for (const query of queries) {
      const rows = db.connection.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(query.params as never) as Row[];
      checked += 1;
      const { tableScans, indexScans } = classify(rows);
      const plan = rows.map((row) => row.detail.replace(/\s+/g, " ").trim());
      const tolerated = query.allow === "index-scan" ? indexScans : [];
      const ok = tableScans.length === 0 && (query.allow === "index-scan" || indexScans.length === 0);
      console.log(`${ok ? "PASS" : "FAIL"} ${query.id}  ${query.source}`);
      for (const line of plan) console.log(`      ${line}`);
      if (!ok) failures.push(`${query.id}: ${[...tableScans, ...(query.allow === "index-scan" ? [] : indexScans)].join(" | ")}`);
      else if (tolerated.length) console.log(`      允许：有序索引扫描（${query.allow}）`);
    }

    // A/B 计时：同一份数据，先带 PR6 索引，再摘掉这些索引重跑，量化索引的实际收益。
    const bench = (): Map<string, number> => new Map(queries.filter(query => !query.explainOnly).map((query) => {
      const statement = db.connection.prepare(query.sql);
      return [query.id, medianMs(() => statement.all(query.params as never))] as const;
    }));
    const withIndexes = bench();
    for (const name of PR6_INDEXES) db.connection.exec(`DROP INDEX IF EXISTS ${name}`);
    const withoutIndexes = bench();
    console.log("\nendpoint                                 前(无PR6索引)   后(有索引)      提速");
    for (const query of queries) {
      const before = withoutIndexes.get(query.id) ?? 0;
      const after = withIndexes.get(query.id) ?? 0;
      const ratio = after > 0 ? `${(before / after).toFixed(1)}x` : "—";
      console.log(`${query.id.padEnd(38)}${(before.toFixed(3) + " ms").padStart(14)}${(after.toFixed(3) + " ms").padStart(15)}${ratio.padStart(9)}`);
    }
  } finally {
    db.close();
  }
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); } catch { /* Windows 短时占用 */ }
}

if (failures.length) {
  console.error(`\ndb-query-plan: ${failures.length}/${checked} 条热查询仍在全表扫描`);
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(`\ndb-query-plan: ${checked} 条热查询 0 处基表全表扫描`);
