/**
 * 实机探针：验证 DuckDB→SQLite 迁移遗漏的三处 SQL 在真实 Core 上可执行。
 *
 * 背景：`count(DISTINCT (a,b))` 是 DuckDB 的行值去重，SQLite 直接报
 * "row value misused"。而 `RuntimeAuditReader` 把读失败静默 resolve(undefined)，
 * 于是界面只显示一句「Core 路径经验存储不可用」，真错误被吞掉。
 *
 * 用法（app 在跑）：
 *   pnpm test:core-sql
 * 无 Core 的机器上用 MYBUDDY_CORE_SQL_PROBE_SKIP=1 跳过。
 *
 * 两条断言层次：
 *  1. 三条调用都必须成功返回（读失败现在会 reject，并带上真实 SQL 错误）；
 *  2. 返回结构必须是期望形状，避免"读到了但其实是空壳"。
 */
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { RuntimeAuditReader, locateRuntimeAudit, type NativePersistenceReply } from "../src/main/platform/runtime-audit";

if (process.env.MYBUDDY_CORE_SQL_PROBE_SKIP === "1") {
  console.log("core-sql-probe: skipped (MYBUDDY_CORE_SQL_PROBE_SKIP=1)");
  process.exit(0);
}

const executable = locateRuntimeAudit(process.cwd());
if (!executable) throw new Error("需要真实的 Rust worker 二进制");
const dataDirectory = join(homedir(), ".mybuddy");
// 复用 app 正在跑的那个 Core（受监督），不要另起一个 worker 抢同一个库：
// 独立 worker 会在 Core 持有写租约时读不到库，表现为「Rust reader unavailable」。
const reader = new RuntimeAuditReader(executable, join(dataDirectory, "app.db"), {
  coreDataDirectory: dataDirectory,
});

let passed = 0;
const ok = (check: () => void, label: string): void => {
  try { check(); } catch (error) { throw new Error(`断言失败：${label}`, { cause: error }); }
  passed += 1;
  console.log(`  ✓ ${label}`);
};

const replyData = <T>(reply: NativePersistenceReply<T> | undefined, label: string): T => {
  if (!reply) throw new Error(`${label}：Core 没有回执`);
  if (reply.status !== "ok") throw new Error(`${label}：Core 返回 ${reply.status}（真实错误应已随回执带回）`);
  return reply.data;
};

// 1) path hints：read_hints.rs 的 list 查询（count(DISTINCT json_array(...)) FILTER ...）
const hints = replyData(await reader.readPathHints<unknown[]>({ kind: "list" }), "路径经验列表");
ok(() => { if (!Array.isArray(hints)) throw new Error(`期望数组，拿到 ${JSON.stringify(hints)?.slice(0, 120)}`); },
  `路径经验列表可读（${Array.isArray(hints) ? hints.length : "非数组"} 条）`);

// 2) improvement 复盘报告：improvement_review.rs 的 groups() HAVING 去重
const report = replyData(
  await reader.readImprovementReview<Record<string, unknown>>({ kind: "report" }),
  "改进复盘报告",
);
ok(() => { if (!report || typeof report !== "object") throw new Error(`期望对象，拿到 ${String(report).slice(0, 120)}`); },
  "改进复盘报告可生成（groups() 的 HAVING 去重已跑通）");

// 3) 「立即复盘」候选：同一段 HAVING 在 CTE 里再写一次
const candidates = replyData(
  await reader.readImprovementReview<unknown[]>({
    kind: "assessmentCandidates", week: `probe-${randomUUID().slice(0, 8)}`,
  }),
  "复盘候选",
);
ok(() => { if (!Array.isArray(candidates)) throw new Error(`期望数组，拿到 ${JSON.stringify(candidates)?.slice(0, 120)}`); },
  `复盘候选可读取（${Array.isArray(candidates) ? candidates.length : "非数组"} 条）`);

console.log(`core-sql-probe: passed=${passed}`);
await reader.close().catch(() => undefined);
process.exit(0);
