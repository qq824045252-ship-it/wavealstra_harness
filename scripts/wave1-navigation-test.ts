/**
 * 收件箱跳转的三条路径（Wave 1-A 保留部分）。
 */
import { resolveTodoJumpTarget } from "../src/renderer/src/lib/wave1Navigation";
import { DOTS_TASK_ID } from "../src/shared/dots";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

check("有 messageId → 回 Dots 并带消息锚点",
  JSON.stringify(resolveTodoJumpTarget({ messageId: "m-9", taskId: "task-1" }))
  === JSON.stringify({ kind: "message", messageId: "m-9" }));
check("普通任务 → 直接切任务",
  JSON.stringify(resolveTodoJumpTarget({ taskId: "task-1" })) === JSON.stringify({ kind: "task", taskId: "task-1" }));
check("只有 Dots 自身 taskId → 视为缺失", resolveTodoJumpTarget({ taskId: DOTS_TASK_ID }).kind === "missing");
check("两个 id 都没有 → 视为缺失", resolveTodoJumpTarget({}).kind === "missing");
check("messageId 优先于 taskId", resolveTodoJumpTarget({ messageId: "m-1", taskId: "task-2" }).kind === "message");

console.log(`\nwave1-navigation: ${passed} checks PASS`);
