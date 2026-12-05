/**
 * Wave 1-A：收件箱跳转三条路径、侧边栏动态置顶派生、7 天切分。
 */
import { attentionTasks, oldTasks, resolveTodoTarget, ATTENTION_LIMIT } from "../src/renderer/src/lib/wave1Navigation";
import { DOTS_TASK_ID } from "../src/shared/dots";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

check("有 messageId → 回 Dots 并带消息锚点",
  JSON.stringify(resolveTodoTarget({ messageId: "m-9", taskId: "task-1" })) === JSON.stringify({ kind: "message", messageId: "m-9" }));
check("普通任务 → 直接切任务",
  JSON.stringify(resolveTodoTarget({ taskId: "task-1" })) === JSON.stringify({ kind: "task", taskId: "task-1" }));
check("只有 Dots 自身 taskId → 视为缺失",
  resolveTodoTarget({ taskId: DOTS_TASK_ID }).kind === "missing");
check("两个 id 都没有 → 视为缺失", resolveTodoTarget({}).kind === "missing");

const now = Date.parse("2026-12-05T12:00:00Z");
const day = 86_400_000;
const task = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, title: id, updatedAt: now, archived: false, status: "completed", ...overrides } as never);
const tasks = [
  task("running"),
  task("pending"),
  task("idle"),
  task("active-running"),
  task("archived-running", { archived: true }),
];
const isRunning = (value: { id: string }) => value.id.includes("running");
const pending = (value: { id: string }) => value.id === "pending" ? "approve" : null;
const attention = attentionTasks(tasks, "active-running", isRunning, pending);
check("置顶只含正在跑与等你确认", attention.map(item => item.id).sort().join(",") === "pending,running");
check("活跃任务不重复出现在置顶", !attention.some(item => item.id === "active-running"));
check("已归档任务不置顶", !attention.some(item => item.id === "archived-running"));
check("置顶有上限", attentionTasks(
  Array.from({ length: 9 }, (_, index) => task(`running-${index}`)), null, isRunning, pending).length === ATTENTION_LIMIT);
check("全空时返回空集合（调用方不渲染整块）", attentionTasks([task("idle")], null, isRunning, pending).length === 0);

const mixed = [
  task("fresh", { updatedAt: now - 2 * day }),
  task("old", { updatedAt: now - 9 * day }),
  task("edge", { updatedAt: now - 7 * day + 60_000 }),
  task("active-old", { updatedAt: now - 20 * day }),
  task("archived-old", { updatedAt: now - 30 * day, archived: true }),
];
const old = oldTasks(mixed, "active-old", now);
check("只收超过 7 天的任务", old.map(item => item.id).join(",") === "old");
check("边界内（6 天 23 小时）不收", !old.some(item => item.id === "edge"));
check("活跃任务始终留在主列表", !old.some(item => item.id === "active-old"));
check("已归档不进折叠组", !old.some(item => item.id === "archived-old"));
check("没有旧任务时返回空（0px 占位）", oldTasks([task("fresh")], null, now).length === 0);

console.log(`\nwave1-navigation: ${passed} checks PASS`);
