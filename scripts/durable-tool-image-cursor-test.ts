/**
 * 持久化滞回缓存的 `cache.newest` 光标测试。
 *
 * 运行中并发插话（steer）会在「扫描到的最新 id」与「本次 commit 的 id」之间插入一条新条目。
 * 若 commit 后把 cache.newest 直接跳到 stored.id，下轮扫描从 stored.id + 1 开始，那条 steer 输入
 * 会被永久跳过（它的规则/图片裁剪投影再也读不回来）。这里复现该时序并锁死光标不能越过并发条目。
 */
import assert from "node:assert/strict";
import type { Message } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { EntryRecord, HookApi, Storage } from "@earendil-works/pi-durable";
import { projectToolImageWindow, TOOL_IMAGE_PRUNE_KIND, TOOL_IMAGE_OMITTED_PLACEHOLDER } from "../src/main/agent/durable/DurableToolImageWindow";

function imageToolResult(toolCallId: string, bytes: number): Message {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "read",
    content: [
      { type: "text", text: "image" },
      // base64 payload size is what the window measures.
      { type: "image", mimeType: "image/png", data: "A".repeat(bytes) },
    ],
    isError: false,
    timestamp: 1,
  };
}

async function main(): Promise<void> {
  const entries: EntryRecord[] = [];
  let nextId = 100;
  const scanned: Array<number | undefined> = [];
  // 先给一条已存在的历史条目，让首轮扫描把 cache.newest 推进到 100（真实会话里必然如此）。
  entries.push({ id: nextId, kind: "mybuddy.user", conversationId: "conv-cursor", data: {} } as unknown as EntryRecord);

  const api = {
    conversationId: "conv-cursor",
    entries: async (query: { minEntryId?: number }) => {
      scanned.push(query.minEntryId);
      const items = entries.filter((entry) => query.minEntryId === undefined || entry.id >= query.minEntryId);
      return { items, next: undefined };
    },
  } as unknown as HookApi;

  let injectSteerOnCommit = true;
  let injectedSteerId: number | undefined;
  const commit = (async (fn: (tx: { appendEntry: (conversationId: string, entry: { kind: string; data: unknown }) => EntryRecord }) => EntryRecord) => {
    if (injectSteerOnCommit) {
      injectSteerOnCommit = false;
      // 并发插话抢在本次 commit 之前落盘：id 比扫描游标大，但比本次 commit 的 id 小。
      injectedSteerId = ++nextId;
      entries.push({ id: injectedSteerId, kind: "mybuddy.user", conversationId: "conv-cursor", data: {} } as unknown as EntryRecord);
    }
    const stored = fn({ appendEntry: (_conversationId, entry) => ({ id: ++nextId, ...entry }) as unknown as EntryRecord });
    entries.push(stored);
    return stored;
  }) as never;

  const storage = {} as Storage;
  const images = [1, 2, 3, 4, 5, 6, 7, 8].map((index) => imageToolResult(`call-${index}`, 1024));

  const first = await projectToolImageWindow(storage, api, context, images, commit, { highCount: 6, highBytes: 1 << 20, keepCount: 2 });
  assert(first, "首次超过高水位应裁剪旧图");
  assert(first.some((message) => message.role === "toolResult"
    && message.content.some((part) => part.type === "text" && part.text === TOOL_IMAGE_OMITTED_PLACEHOLDER)), "应写入省略占位文本");

  const steerEntry = entries.find((entry) => entry.id === injectedSteerId);
  const pruneEntry = entries.find((entry) => entry.kind === TOOL_IMAGE_PRUNE_KIND);
  assert(steerEntry && pruneEntry, "并发 steer 与裁剪条目都应落盘");
  assert(steerEntry.id < pruneEntry.id, `时序前提：steer(${steerEntry.id}) 必须早于本次 commit(${pruneEntry.id})`);

  // 第二轮扫描必须重新覆盖并发 steer 条目，不能被 commit 的 id 越过。
  scanned.length = 0;
  await projectToolImageWindow(storage, api, context, [], commit, { highCount: 6, highBytes: 1 << 20, keepCount: 2 });
  const minEntryId = scanned[0];
  const covered = entries.filter((entry) => minEntryId === undefined || entry.id >= minEntryId).map((entry) => entry.id);
  assert(covered.includes(steerEntry.id), `下轮扫描必须覆盖并发 steer（minEntryId=${minEntryId} steer=${steerEntry.id}）`);
  assert(entries.filter((entry) => entry.kind === TOOL_IMAGE_PRUNE_KIND).length === 1, "第二轮不应重复裁剪落盘");
  console.log("PASS tool-image prune cursor: concurrent steer entry stays inside the next scan window");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
