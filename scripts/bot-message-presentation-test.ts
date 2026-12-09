import assert from "node:assert/strict";
import { botMessagePresentation, hasUnreadDotsReply } from "../src/renderer/src/lib/botMessagePresentation";
import { DOTS_NO_CHANGE } from "../src/shared/dots";
import type { ChatMessage } from "../src/renderer/src/types";
import { messageImageArtifacts } from "../src/renderer/src/lib/chatImages";
import type { ArtifactDescriptor } from "../src/shared/artifact-types";
const user = (id: string): ChatMessage => ({ id, role: "user", blocks: [{type:"text",text:id}], createdAt:1 });
const reply = (id: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ id, role:"assistant",blocks:[],createdAt:2, ...extra });
const tool = {id:"call-1",tool:"read",summary:"seed",status:"success" as const,output:"seed result"};
const records = [user("input-1"),
  reply("step-1",{blocks:[{type:"thinking",text:"reasoning"},{type:"tool",toolCall:tool}],finalBlocks:[{type:"text",text:"checking"}],artifactIds:["image-1"],modelName:"first model"}),
  reply("step-2",{blocks:[{type:"tool",toolCall:{...tool,status:"error",output:"latest diagnostic"}}],artifactIds:["image-1","file-2"]}),
  reply("final-1",{finalBlocks:[{type:"text",text:"complete answer"}],modelName:"next model",durationLabel:"26s"}),
  user("input-2"), reply("final-2",{finalBlocks:[{type:"text",text:"separate turn"}]})];
const before = JSON.stringify(records);
const projected = botMessagePresentation(records);
assert.equal(projected.length,4);
assert.equal(projected[1].id,"final-1");
assert.equal(projected[1].presentationKey,"durable-turn-input-1");
assert.deepEqual(projected[1].finalBlocks,records[3].finalBlocks);
assert.deepEqual(projected[1].blocks.map(block=>block.type),["thinking","text","tool"]);
assert.equal(projected[1].blocks[2].type === "tool" && projected[1].blocks[2].toolCall.output,"latest diagnostic");
assert.deepEqual(projected[1].artifactIds,["image-1","file-2"]);
assert.deepEqual(projected[1].sourceMessageIds,["step-1","step-2","final-1"]);
const image = (id: string, messageId: string, taskId = "task"): ArtifactDescriptor => ({id,taskId,kind:"image",createdByMessageId:messageId} as ArtifactDescriptor);
const generatedImages=[image("image-1","step-1"),image("unrelated-turn","final-2"),image("unrelated-task","step-1","other-task")];
assert.deepEqual(messageImageArtifacts(projected[1],generatedImages,"task").map(d=>d.id),["image-1"],"Images from an intermediate native record remain in the merged row without leaking across turns or tasks");
assert.equal(projected[1].durationLabel,"26s");assert.equal(projected[1].modelName,"next model");
assert.equal(JSON.stringify(records),before,"Display grouping cannot mutate native history");
for(const partial of [reply("waiting",{streaming:true}), ...records.slice(1,4)]) {
  const current=botMessagePresentation([records[0],partial]);
  assert.equal(current[1].presentationKey,projected[1].presentationKey,"Waiting, tools, streaming and completion reuse one row identity");
}
assert.equal(botMessagePresentation([]).length,0);
assert.equal(botMessagePresentation([reply("orphan")])[0].presentationKey,"durable-turn-orphan");
const queue = [{ id:"steer-1", mode:"steer" as const, text:"相同内容\n第二行" },
  { id:"follow-1", mode:"followUp" as const, text:"相同内容\n第二行" }];
const queueBefore = JSON.stringify(queue);
const queued = botMessagePresentation(records,queue);
assert.deepEqual(queued.slice(0,projected.length),projected,"Queue previews cannot change the active reply or native history");
assert.deepEqual(queued.slice(-4).map(message=>message.role),["user","assistant","user","assistant"]);
assert.deepEqual(queued.slice(-4).filter(message=>message.role==="user").map(message=>message.blocks),queue.map(input=>[{type:"text",text:input.text}]));
assert.deepEqual(queued.slice(-4).filter(message=>message.role==="assistant").map(message=>message.pendingBehavior),["steer","followUp"]);
assert(queued.slice(-4).filter(message=>message.role==="assistant").every(message=>message.streaming));
assert.equal(new Set(queued.map(message=>message.id)).size,queued.length,"Identical queued texts must retain separate identities");
assert.deepEqual(botMessagePresentation(records,queue).map(message=>message.id),queued.map(message=>message.id),"Queue row identities are stable across snapshots");
assert.equal(JSON.stringify(queue),queueBefore,"The native inbox cannot be mutated by display projection");
assert.equal(JSON.stringify(records),before,"Pending rows cannot be persisted into native history");
const consumed = botMessagePresentation([...records,user("native-delivered"),reply("native-answer")],[]);
assert(!consumed.some(message=>message.pendingBehavior),"A consumed native inbox leaves no pending reply rows");
assert.equal(consumed.length,projected.length+2);
const rejected = { ...user("rejected-1"), createdAt:1, submissionFailed:true, submissionError:"模型已删除" };
const withRejected = botMessagePresentation(records, [], [rejected], true);
assert.deepEqual(withRejected.map(message=>message.id), projected.map(message=>message.id),
  "A rejected local submission belongs to the composer card, never to the newest thread position");
const acceptedLocal = botMessagePresentation(records, [], [{ ...user("accepted-1"), createdAt:1 }]);
assert.equal(acceptedLocal.at(-1)?.id, "accepted-1", "An in-flight local submission still shows as the newest row");
const interaction = { id: "question", taskId: "task", executionId: "tool-execution", assistantMessageId: "step-1", kind: "confirm" as const, title: "Continue?", options: [], status: "resolved" as const, answer: true, version: 2, createdAt: 2 };
const answered = botMessagePresentation([records[0], { ...records[1], interactions: [interaction] }, records[3]]);
assert.deepEqual(answered[1].interactions, [interaction], "A completed turn retains questions asked by earlier tool steps");
const delivery = { ...reply("proactive"), dotsDelivery: {
  deliveryKey: "first-result", operationId: "first-job", taskId: "worker", sourceMessageId: "ask",
  title: "清单", kind: "conclusion" as const, text: "清单已齐。", artifacts: [],
} };
const separate = botMessagePresentation([user("ask"), reply("ack"), delivery, reply("later")]);
assert.deepEqual(separate.map(row => row.id), ["ask", "ack", "proactive", "later"]);
assert.equal(separate[2], delivery);
assert.notEqual(separate[1].presentationKey, separate[3].presentationKey);

const quietCheck = [
  { ...user("quiet-check"), createdAt: 4, inputRequestId: "cron-12345678-1234-1234-1234-123456789abc-input" },
  reply("checking", { createdAt: 5, blocks: [{ type: "tool", toolCall: tool }] }),
  reply("unchanged", { createdAt: 6, finalBlocks: [{ type: "text", text: DOTS_NO_CHANGE }] }),
];
assert.equal(hasUnreadDotsReply(quietCheck, 0), false, "a quiet check with tool activity has no new visible message");
assert.equal(hasUnreadDotsReply([delivery, ...quietCheck], 0), true, "a later quiet check keeps the unread delivery visible");
assert.equal(hasUnreadDotsReply([delivery, ...quietCheck], delivery.createdAt), false, "a viewed delivery stays viewed after a quiet check");

console.log("PASS: Bot reply grouping, stable row identity, and unread Dots replies through quiet checks");
