import assert from "node:assert/strict";
import {
  buildTrayTaskSections,
  trayTaskLabel,
  truncateMenuText,
} from "../src/main/TrayTaskSections";

const spaces = [
  { id: "space-snap", name: "snap" },
  { id: "space-water", name: "微量水" },
];
const task = (id: string, title: string, spaceId: string | null, updatedAt: number) => ({
  id,
  title,
  spaceId,
  updatedAt,
});

const sections = buildTrayTaskSections({
  tasks: [
    task("t1", "正在执行的会话", "space-snap", 300),
    task("t2", "上一条会话\n带换行", "space-water", 200),
    task("t3", "没有空间的会话", null, 100),
  ],
  spaces,
  runningTaskIds: ["t1"],
});
assert.deepEqual(sections.running, [{ taskId: "t1", label: "正在执行的会话 - snap" }]);
assert.deepEqual(sections.recent, [
  { taskId: "t2", label: "上一条会话 带换行 - 微量水" },
  { taskId: "t3", label: "没有空间的会话" },
]);

// 运行中的会话不能同时出现在最近任务里（同一个会话只占一行）
const duplicate = buildTrayTaskSections({
  tasks: [task("t1", "重复会话", null, 1)],
  spaces: [],
  runningTaskIds: ["t1"],
});
assert.equal(duplicate.running.length, 1);
assert.equal(duplicate.recent.length, 0);

// updatedAt 重新排序：调用方传入乱序也按最近更新在前
const sorted = buildTrayTaskSections({
  tasks: [task("old", "旧会话", null, 10), task("new", "新会话", null, 20)],
  spaces: [],
  runningTaskIds: [],
});
assert.deepEqual(sorted.recent.map((item) => item.taskId), ["new", "old"]);

// 空标题 / 纯空白标题有兜底文案
assert.equal(trayTaskLabel("   ", undefined), "未命名任务");
assert.equal(trayTaskLabel(undefined, "snap"), "未命名任务 - snap");

// 超长标题压到单行上限，整条 label 不超过 52 个字符
const longTitle = "很长的会话标题".repeat(20);
const longLabel = trayTaskLabel(longTitle, "space");
assert.ok(Array.from(longLabel).length <= 52, longLabel);
assert.ok(longLabel.includes("…"), longLabel);
assert.ok(longLabel.endsWith(" - space"), longLabel);

// 代理对按码点截断，不产生半个字符
const emojiTitle = "😀".repeat(80);
const emojiLabel = trayTaskLabel(emojiTitle);
assert.ok(Array.from(emojiLabel).length <= 36, emojiLabel);
assert.ok(emojiLabel.endsWith("…"));
assert.equal(truncateMenuText("😀😀😀", 3), "😀😀😀");

// 条数上限：运行中 3 条、最近 5 条
const manyTasks = Array.from({ length: 10 }, (_, index) =>
  task(`m${index}`, `会话 ${index}`, null, 1000 - index),
);
const limited = buildTrayTaskSections({ tasks: manyTasks, spaces: [], runningTaskIds: ["m0", "m1", "m2", "m3"] });
assert.equal(limited.running.length, 3);
assert.equal(limited.recent.length, 5);
assert.deepEqual(limited.running.map((item) => item.taskId), ["m0", "m1", "m2"]);
assert.deepEqual(limited.recent.map((item) => item.taskId), ["m4", "m5", "m6", "m7", "m8"]);

const customLimits = buildTrayTaskSections({
  tasks: manyTasks,
  spaces: [],
  runningTaskIds: ["m0", "m1"],
  runningLimit: 1,
  recentLimit: 2,
});
assert.deepEqual(customLimits.running.map((item) => item.taskId), ["m0"]);
assert.deepEqual(customLimits.recent.map((item) => item.taskId), ["m2", "m3"]);

// 未匹配到空间名时退化为纯标题
const orphanSpace = buildTrayTaskSections({
  tasks: [task("t9", "空间已删除", "space-missing", 1)],
  spaces,
  runningTaskIds: [],
});
assert.deepEqual(orphanSpace.recent, [{ taskId: "t9", label: "空间已删除" }]);

// 已归档任务、已归档空间里的任务都不进菜单（与侧栏可见性一致）
const archived = buildTrayTaskSections({
  tasks: [
    { id: "a1", title: "已归档会话", spaceId: null, updatedAt: 30, archived: true },
    { id: "a2", title: "归档空间里的会话", spaceId: "space-archived", updatedAt: 20 },
    { id: "a3", title: "正常会话", spaceId: null, updatedAt: 10 },
  ],
  spaces: [
    { id: "space-snap", name: "snap", effectiveArchived: false },
    { id: "space-archived", name: "旧空间", effectiveArchived: true },
  ],
  runningTaskIds: ["a2"],
});
assert.deepEqual(archived.running, []);
assert.deepEqual(archived.recent, [{ taskId: "a3", label: "正常会话" }]);

console.log("tray-task-sections: ok");
