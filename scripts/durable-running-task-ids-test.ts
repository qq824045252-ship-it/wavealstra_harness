import assert from "node:assert/strict";
import { collectRunningTaskIds } from "../src/main/agent/durable/RunningTaskIds";

assert.deepEqual(collectRunningTaskIds({ live: [], opening: [], admissions: [] }), []);

// 只有运行中的快照、正在打开的运行时、仍有未中止准入的任务算「正在运行」
assert.deepEqual(
  collectRunningTaskIds({
    live: [
      { taskId: "busy", running: true },
      { taskId: "idle", running: false },
      { taskId: "queued", running: true },
    ],
    opening: ["opening"],
    admissions: [
      { taskId: "admitting", running: true },
      { taskId: "aborted", running: false },
    ],
  }),
  ["busy", "queued", "opening", "admitting"],
);

// 同一任务同时满足多个来源时只出现一次
assert.deepEqual(
  collectRunningTaskIds({
    live: [{ taskId: "same", running: true }],
    opening: ["same"],
    admissions: [{ taskId: "same", running: true }],
  }),
  ["same"],
);

// 空 id 不进入菜单
assert.deepEqual(
  collectRunningTaskIds({
    live: [{ taskId: "", running: true }],
    opening: [""],
    admissions: [{ taskId: "", running: true }],
  }),
  [],
);

console.log("durable-running-task-ids: ok");
