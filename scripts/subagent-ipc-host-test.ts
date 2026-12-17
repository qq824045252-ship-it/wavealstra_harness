/**
 * 主进程 subagent IPC 宿主：扩展未加载时 stub 必须返回空值，
 * 加载后委托 backend；二次 register 不得再次 handle。
 */
import {
  getSubagentIpcBackend,
  handleSubagentActive,
  handleSubagentCancel,
  handleSubagentSteer,
  handleSubagentSteerReceipts,
  handleSubagentTranscript,
  registerSubagentIpcHost,
  resetSubagentIpcHostForTests,
  setSubagentIpcBackend,
  SUBAGENT_IPC_HOST_KEY,
} from "../src/main/agent/subagent-ipc-host";

let passed = 0;
let failed = 0;
function assert(cond: boolean, label: string): void {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${label}`);
  }
}

async function main(): Promise<void> {
  resetSubagentIpcHostForTests();

  console.log("== stub：无 backend ==");
  assert(Array.isArray(handleSubagentActive("task-1")) && (handleSubagentActive("task-1") as unknown[]).length === 0, "active → []");
  const tr = handleSubagentTranscript("x") as { record: null; ended: boolean; entries: unknown[] };
  assert(tr.record === null && tr.ended === true && Array.isArray(tr.entries), "transcript → ended");
  const steer = (await handleSubagentSteer("x", "go")) as { ok: boolean; message: string };
  assert(steer.ok === false && steer.message.includes("尚未就绪"), "steer → 未就绪");
  const cancel = (await handleSubagentCancel("x")) as { ok: boolean };
  assert(cancel.ok === false, "cancel → 未就绪");

  console.log("== register 幂等 + 全局槽 ==");
  const handles: string[] = [];
  const ipcMain = {
    handle(channel: string, _listener?: (...args: unknown[]) => unknown): void {
      handles.push(channel);
    },
  };
  registerSubagentIpcHost(ipcMain);
  registerSubagentIpcHost(ipcMain);
  assert(handles.length === 5, `handle 恰好 5 次（${handles.join(",")}）`);
  assert(
    handles.includes("subagent:active") &&
      handles.includes("subagent:transcript") &&
      handles.includes("subagent:steer") &&
      handles.includes("subagent:steer-receipts") &&
      handles.includes("subagent:cancel"),
    "五通道齐全",
  );
  const slot = (globalThis as Record<string, unknown>)[SUBAGENT_IPC_HOST_KEY] as {
    setBackend: typeof setSubagentIpcBackend;
    getBackend: typeof getSubagentIpcBackend;
  };
  assert(typeof slot?.setBackend === "function", "globalThis 宿主槽已挂");

  console.log("== backend 接管 ==");
  let lastScope: string | null = null;
  let lastTranscriptScope: string | undefined;
  let lastCancelScope: string | undefined;
  slot.setBackend({
    active: (taskId: string) => {
      lastScope = taskId;
      // 模拟真实 backend：只回本任务实例（跨任务并集就是 UI 上的“子代理乱串”）
      return taskId === "task-1"
        ? [{ subagentId: "sa-1", displayName: "皮卡丘" }]
        : [{ subagentId: "sa-other-task", displayName: "超梦" }];
    },
    transcript: (id: string, taskId?: string) => {
      lastTranscriptScope = taskId;
      return { record: { subagentId: id, displayName: "皮卡丘" }, entries: [1], ended: false };
    },
    steer: async (_id, _instruction, scope, requestId) => ({ ok: scope === "task-1" && requestId === "request-1" }),
    steerReceipts: async (scope, id) => scope === "task-1" && id === "sa-1" ? [{ submissionId: 1 }] : [],
    cancel: async (_id: string, taskId?: string) => {
      lastCancelScope = taskId;
      return { ok: true, message: "cancelled" };
    },
  });
  const active = handleSubagentActive("task-1") as Array<{ subagentId: string; displayName?: string }>;
  assert(active[0]?.subagentId === "sa-1", "active 委托 backend");
  assert(active[0]?.displayName === "皮卡丘", "active DTO 透传 displayName");
  assert(lastScope === "task-1", `active 透传 taskId 作用域（${String(lastScope)}）`);
  assert(
    (handleSubagentActive("  task-1  ") as Array<{ subagentId: string }>)[0]?.subagentId === "sa-1",
    "作用域两侧空白被裁剪",
  );
  lastScope = null;
  assert((handleSubagentActive() as unknown[]).length === 0, "无 taskId → 空表（不返回全局并集）");
  assert((handleSubagentActive("   ") as unknown[]).length === 0, "空白 taskId → 空表");
  assert((handleSubagentActive(42 as unknown) as unknown[]).length === 0, "非字符串 taskId → 空表");
  assert(lastScope === null, "无作用域时不得委托 backend");
  const live = handleSubagentTranscript("sa-1") as {
    ended: boolean;
    entries: unknown[];
    record?: { displayName?: string } | null;
  };
  assert(live.ended === false && live.entries.length === 1, "transcript 委托 backend");
  assert(live.record?.displayName === "皮卡丘", "transcript DTO 透传 displayName");
  assert(lastTranscriptScope === undefined, "旧单参数 transcript 调用保持向后兼容");
  handleSubagentTranscript("sa-1", "  task-1  ");
  assert(lastTranscriptScope === "task-1", "transcript 必须透传裁剪后的 taskId 作用域");
  handleSubagentTranscript("sa-1", "   ");
  assert(lastTranscriptScope === "", "空白 taskId 归一为空作用域并交由 backend 拒绝");
  const steered = (await handleSubagentSteer("sa-1", "x", "task-1", "request-1")) as { ok: boolean };
  assert(steered.ok === true, "steer 透传任务和请求 ID");
  const scoped = await handleSubagentSteerReceipts("task-1", "sa-1") as unknown[];
  assert(scoped.length === 1, "按父任务和子代理读取回执");
  const unscoped = await handleSubagentSteerReceipts(undefined, "sa-1") as unknown[];
  assert(unscoped.length === 0, "拒绝无任务作用域的回执查询");
  const cancelled = (await handleSubagentCancel("sa-1")) as { ok: boolean };
  assert(cancelled.ok === true, "cancel 委托 backend");
  assert(lastCancelScope === undefined, "旧单参数 cancel 调用保持向后兼容");
  await handleSubagentCancel("sa-1", "task-1");
  assert(lastCancelScope === "task-1", "cancel 必须透传 taskId 作用域");

  slot.setBackend(null);
  assert((handleSubagentActive("task-1") as unknown[]).length === 0, "卸 backend 后回到 stub");

  console.log("== 旧扩展二次 handle 被吸收 ==");
  let secondHandleThrew = false;
  try {
    ipcMain.handle("subagent:active", () => [{ subagentId: "legacy-1" }]);
  } catch {
    secondHandleThrew = true;
  }
  assert(!secondHandleThrew, "旧扩展 handle 不抛 second handler");
  const adopted = handleSubagentActive("task-1") as Array<{ subagentId: string }>;
  assert(adopted[0]?.subagentId === "legacy-1", "吸收的旧 handler 生效");

  console.log("== reset 后复用同一 mock 必须仍真实注册 ==");
  resetSubagentIpcHostForTests();
  const reusedChannels: string[] = [];
  const reused = {
    handle(channel: string, _listener?: (...args: unknown[]) => unknown): void {
      reusedChannels.push(channel);
    },
  };
  registerSubagentIpcHost(reused);
  const firstRound = reusedChannels.length;
  resetSubagentIpcHostForTests();
  registerSubagentIpcHost(reused);
  assert(
    firstRound === 5 && reusedChannels.length === 10,
    `reset 后复用同一 mock 仍注册 5 次（first=${firstRound} total=${reusedChannels.length}）`,
  );

  resetSubagentIpcHostForTests();
  console.log(`\n结果: passed=${passed} failed=${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

void main();
