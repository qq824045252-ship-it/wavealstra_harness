/**
 * Dots 交付卡片分组 / 任务色标 / 笔记回执解析回归。
 */
import type { DotsAssistantReply } from "../src/shared/dots";
import type { ChatMessage, MessageBlock } from "../src/renderer/src/types";
import {
  dotsTaskAccentIndex,
  groupDotsDeliveries,
  resolveDotsTaskSpace,
} from "../src/renderer/src/lib/dotsDeliveryGrouping";
import { extractDotsNoteReceipts } from "../src/renderer/src/lib/dotsNoteReceipt";

let passed = 0;
let failed = 0;
function check(label: string, condition: boolean): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${label}`);
  }
}

function delivery(partial: Partial<DotsAssistantReply> & Pick<DotsAssistantReply, "operationId" | "kind">): DotsAssistantReply {
  const { operationId, kind, taskId, sourceMessageId, title, text, artifacts, ...rest } = partial;
  return {
    deliveryKey: `${operationId}:${kind}:${title ?? "t"}`,
    operationId,
    kind,
    taskId: taskId ?? `task-${operationId}`,
    sourceMessageId: sourceMessageId ?? "source-1",
    title: title ?? "任务",
    text: text ?? "正文",
    artifacts: artifacts ?? [],
    ...rest,
  };
}

function message(id: string, dotsDelivery: DotsAssistantReply, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role: "assistant", createdAt: 1, blocks: [], dotsDelivery, ...extra };
}

const visibleIds = (messages: ChatMessage[]): string[] => {
  const { hiddenMessageIds } = groupDotsDeliveries(messages);
  return messages.filter(item => !hiddenMessageIds.has(item.id)).map(item => item.id);
};

console.log("== 1) 多任务穿插归并 ==");
{
  const messages = [
    message("a1", delivery({ operationId: "opA", kind: "progress", title: "A", sourceMessageId: "u1" })),
    message("b1", delivery({ operationId: "opB", kind: "progress", title: "B", sourceMessageId: "u1" })),
    message("a2", delivery({ operationId: "opA", kind: "progress", title: "A", sourceMessageId: "u1", presentation: "report" })),
    message("c1", delivery({ operationId: "opC", kind: "progress", title: "C", sourceMessageId: "u1" })),
  ];
  const grouping = groupDotsDeliveries(messages);
  check("时间流只保留 B1、A2、C1", visibleIds(messages).join(",") === "b1,a2,c1");
  check("A1 被吸收进 A2 的过程记录", grouping.historyByMessageId.get("a2")?.map(item => item.id).join(",") === "a1");
  check("同 sourceMessageId 的 opB/opC 不混入 A", !grouping.historyByMessageId.has("b1")
    && !grouping.historyByMessageId.has("c1") && grouping.hiddenMessageIds.size === 1);
}

console.log("== 2) 同 sourceMessageId 多任务隔离 ==");
{
  const messages = [
    message("a1", delivery({ operationId: "opA", kind: "progress", sourceMessageId: "same" })),
    message("b1", delivery({ operationId: "opB", kind: "progress", sourceMessageId: "same" })),
    message("a2", delivery({ operationId: "opA", kind: "progress", sourceMessageId: "same" })),
    message("b2", delivery({ operationId: "opB", kind: "progress", sourceMessageId: "same" })),
  ];
  const grouping = groupDotsDeliveries(messages);
  check("两个任务各自只保留最新进展", visibleIds(messages).join(",") === "a2,b2");
  check("各自过程记录互不混合", grouping.historyByMessageId.get("a2")?.map(item => item.id).join(",") === "a1"
    && grouping.historyByMessageId.get("b2")?.map(item => item.id).join(",") === "b1");
}

console.log("== 3) 总结吸收与兜底 ==");
{
  const messages: ChatMessage[] = [
    message("a1", delivery({ operationId: "opA", kind: "progress" })),
    message("a2", delivery({ operationId: "opA", kind: "progress", presentation: "report" })),
    message("done", delivery({ operationId: "opA", kind: "conclusion" })),
    message("q1", delivery({ operationId: "opQ", kind: "question" })),
    message("with-file", delivery({ operationId: "opA", kind: "progress", artifacts: [{ id: "f1", name: "a.md" }] })),
    message("with-interaction", delivery({ operationId: "opA", kind: "progress" }), {
      interactions: [{ id: "i1", status: "pending" } as never],
    }),
    message("with-todo", delivery({ operationId: "opA", kind: "progress" }), { dotsTodo: { id: "todo-1" } as never }),
    { id: "legacy", role: "assistant", createdAt: 1, blocks: [], dotsDelivery: delivery({ operationId: "", sourceMessageId: "legacy-source", kind: "progress" }) },
    { id: "plain", role: "assistant", createdAt: 1, blocks: [] },
  ];
  const grouping = groupDotsDeliveries(messages);
  check("conclusion 吸收此前全部可折叠 progress", grouping.hiddenMessageIds.has("a1")
    && grouping.hiddenMessageIds.has("a2") && !grouping.hiddenMessageIds.has("done")
    && grouping.historyByMessageId.get("done")?.map(item => item.id).join(",") === "a1,a2");
  check("question 永不隐藏", !grouping.hiddenMessageIds.has("q1"));
  check("带产物 / 交互 / 待办的 progress 永不隐藏", !grouping.hiddenMessageIds.has("with-file")
    && !grouping.hiddenMessageIds.has("with-interaction") && !grouping.hiddenMessageIds.has("with-todo"));
  check("缺 operationId 退回 sourceMessageId，不误删无 delivery 消息", !grouping.hiddenMessageIds.has("legacy")
    && !grouping.hiddenMessageIds.has("plain"));
}

console.log("== 4) 色标稳定与空间反查 ==");
{
  const first = dotsTaskAccentIndex("op-123");
  check("相同 operationId 哈希一致", first === dotsTaskAccentIndex("op-123"));
  const values = new Set(Array.from({ length: 50 }, (_, index) => dotsTaskAccentIndex(`op-${index}`)));
  check("色标落在 0..5", [...values].every(value => Number.isInteger(value) && value >= 0 && value <= 5)
    && values.size >= 4);
  check("优先从 activity 反查空间名", resolveDotsTaskSpace("op-1", "task-1",
    [{ id: "op-1", taskId: "task-1", space: "客户 A" }], [], []) === "客户 A");
  check("回退到任务所属空间", resolveDotsTaskSpace("op-missing", "task-2",
    [], [{ id: "task-2", spaceId: "space-2" }], [{ id: "space-2", name: "运营" }]) === "运营");
  check("都查不到时返回 undefined", resolveDotsTaskSpace("op-x", "task-x", [], [], []) === undefined);
}

console.log("== 5) 笔记回执解析 ==");
{
  const tool = (output: string, status: "success" | "error" = "success"): MessageBlock => ({
    type: "tool",
    toolCall: { id: `call-${output.length}`, tool: "dots_note", summary: "", status, output },
  });
  const blocks: MessageBlock[] = [
    tool("已写入「我的笔记」：\n周报\nmybuddy-library://local/n1/\nid=n1\n120 字符"),
    tool("已追加到笔记「周报」（+12 字符）：\nmybuddy-library://local/n1/"),
    tool("「我的笔记」共 2 条：\n- 周报 · id=n1\n  mybuddy-library://local/n1/\n- 灵感 · id=n2\n  mybuddy-library://local/n2/"),
    tool("# 灵感\nmybuddy-library://local/n2/\n\n正文"),
  ];
  const receipts = extractDotsNoteReceipts(blocks);
  check("create / append / list / read 均可解析", receipts.some(item => item.id === "n1" && item.title === "周报")
    && receipts.some(item => item.id === "n2" && item.title === "灵感"));
  check("同 id 读写去重且写操作优先", receipts.filter(item => item.id === "n1").length === 1
    && receipts.find(item => item.id === "n1")?.action === "append"
    && receipts.find(item => item.id === "n1")?.charsDelta === 12);
  check("写操作覆盖后续读操作", (() => {
    const parsed = extractDotsNoteReceipts([
      tool("已写入「我的笔记」：\n新笔记\nmybuddy-library://local/n3/\nid=n3\n10 字符"),
      tool("# 新笔记\nmybuddy-library://local/n3/\n\n正文"),
    ]);
    return parsed.length === 1 && parsed[0]?.action === "create";
  })());
  check("失败调用 / 无输出 / 非法 uri 静默忽略", extractDotsNoteReceipts([
    tool("已写入「我的笔记」：\n失败\nmybuddy-library://local/n4/", "error"),
    { type: "tool", toolCall: { id: "empty", tool: "dots_note", summary: "", status: "success" } },
    tool("已写入「我的笔记」：\n非法\nnot-a-uri"),
  ]).length === 0);
}

console.log(`\ndots-delivery-grouping: ${passed}/${passed + failed} checks PASS`);
if (failed > 0) process.exit(1);
