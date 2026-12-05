import assert from "node:assert/strict";
import {
  clearAllTaskComposerDrafts,
  composerDraftScope,
  emptyTaskComposerDraft,
  loadTaskComposerDraft,
  saveTaskComposerDraft,
} from "../src/renderer/src/lib/taskComposerDraft";
import { minimalTask, prepareTestEnv } from "./test-store-harness";
import { useAppStore } from "../src/renderer/src/store/appStore";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

async function main(): Promise<void> {
  prepareTestEnv();

  clearAllTaskComposerDrafts();
  const scopeA = composerDraftScope("chat", "task-a");
  const scopeB = composerDraftScope("chat", "task-b");
  saveTaskComposerDraft(scopeA, {
    ...emptyTaskComposerDraft(),
    text: "A 未发送内容",
    attachments: [{ name: "a.txt", path: "C:\\tmp\\a.txt" }],
  });
  saveTaskComposerDraft(scopeB, {
    ...emptyTaskComposerDraft(),
    text: "B 未发送内容",
  });
  assert.equal(loadTaskComposerDraft(scopeA).text, "A 未发送内容");
  assert.equal(loadTaskComposerDraft(scopeA).attachments[0]?.name, "a.txt");
  assert.equal(loadTaskComposerDraft(scopeB).text, "B 未发送内容");

  const historyResolvers = new Map<string, (value: unknown) => void>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = (globalThis as any).window.api;
  api.agent.loadTaskHistory = (taskId: string) =>
    new Promise((resolve) => historyResolvers.set(taskId, resolve));
  api.agent.getContextUsage = async () => undefined;
  api.conversationRuntime = {
    snapshot: async () => ({ todos: [], interactions: [], activeGoal: null }),
  };
  api.artifactDomain = {
    snapshot: async ({ taskId }: { taskId: string }) => ({
      taskId,
      artifacts: [
        {
          id: `artifact-${taskId}`,
          taskId,
          title: `${taskId}.txt`,
          kind: "code",
          version: 1,
          createdAt: 1,
          updatedAt: 1,
          source: { type: "managed-content" },
        },
      ],
      revision: 1,
      state: "ready",
    }),
  };

  useAppStore.setState({
    tasks: [
      { ...minimalTask("task-a"), sessionFile: "a.jsonl" },
      { ...minimalTask("task-b"), sessionFile: "b.jsonl" },
    ],
    activeTaskId: null,
    artifactProjection: {
      artifactsByTask: {},
      artifactRevisions: {},
      artifactLoadState: {},
    },
    artifactTabs: [],
    activeArtifactId: null,
  });

  useAppStore.getState().setActiveTask("task-a");
  useAppStore.getState().setActiveTask("task-b");
  await tick();
  assert.deepEqual(useAppStore.getState().artifactTabs, ["artifact-task-b"]);

  historyResolvers.get("task-a")?.({
    sessionFile: "a.jsonl",
    messages: [{ id: "a-user", role: "user", text: "A 历史", createdAt: 1 }],
  });
  await tick();
  assert.equal(
    useAppStore.getState().tasks.find((task) => task.id === "task-a")?.messages[0]?.id,
    "a-user",
    "切到 B 后，A 已返回的历史仍应按 taskId 写回 A",
  );
  assert.equal(useAppStore.getState().activeTaskId, "task-b");
  assert.deepEqual(
    useAppStore.getState().artifactTabs,
    ["artifact-task-b"],
    "A 的异步恢复不得覆盖 B 的文件页签",
  );

  historyResolvers.get("task-b")?.({
    sessionFile: "b.jsonl",
    messages: [{ id: "b-user", role: "user", text: "B 历史", createdAt: 2 }],
  });
  await tick();
  useAppStore.getState().setActiveTask("task-a");
  assert.equal(useAppStore.getState().tasks.find((task) => task.id === "task-a")?.messages.length, 1);
  assert.deepEqual(useAppStore.getState().artifactTabs, ["artifact-task-a"]);

  await expectTranscriptLru();

  console.log("task-switch-state-test: all assertions passed");
}

/**
 * PR6：跨任务连续切换时的正文 LRU。
 * 上限语义 =「同时最多 5 个任务带正文（活跃任务占一个名额）」；
 * 活跃 / Dots / 运行中 / 等待用户确认的任务永不淘汰；被淘汰任务切回时走本地历史重读。
 */
async function expectTranscriptLru(): Promise<void> {
  const seeded = Array.from({ length: 9 }, (_value, index) => `lru-${index}`);
  useAppStore.setState((state) => ({
    tasks: [
      ...state.tasks.filter((task) => !task.id.startsWith("lru-")),
      ...seeded.map((id) => ({ ...minimalTask(id), sessionFile: `${id}.jsonl` })),
      {
        ...minimalTask("lru-running"),
        status: "in_progress",
        messages: [{ id: "running-user", role: "user", text: "运行中", createdAt: 200 }],
      },
      {
        ...minimalTask("lru-confirm"),
        messages: [{
          id: "confirm-user",
          role: "user",
          text: "待确认",
          createdAt: 201,
          interactions: [{
            id: "int-1", taskId: "lru-confirm", executionId: "exec", assistantMessageId: "confirm-user",
            kind: "confirm", title: "确认？", options: [], status: "pending", version: 1, createdAt: 201,
          }],
        }],
      },
    ],
  }));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = (globalThis as any).window.api;
  const resolvers = new Map<string, (value: unknown) => void>();
  api.agent.loadTaskHistory = (taskId: string) =>
    new Promise((resolve) => resolvers.set(taskId, resolve));

  for (const id of seeded) {
    useAppStore.getState().setActiveTask(id);
    await tick();
    resolvers.get(id)?.({ sessionFile: `${id}.jsonl`,
      messages: [{ id: `${id}-user`, role: "user", text: `${id} 历史`, createdAt: 1 }] });
    await tick();
  }

  const resident = (): string[] =>
    useAppStore.getState().tasks.filter((task) => task.messages.length > 0).map((task) => task.id).sort();
  const state = useAppStore.getState();
  assert.equal(state.activeTaskId, "lru-8");
  assert.deepEqual(resident(), ["lru-4", "lru-5", "lru-6", "lru-7", "lru-8", "lru-confirm", "lru-running"],
    "常驻正文应封顶在最近 5 个任务（活跃占一个名额），其余只保留运行中/待确认任务");
  assert.equal(state.tasks.find((task) => task.id === "lru-0")?.durable, undefined,
    "淘汰的任务同时释放 durable 快照");

  // 切回被淘汰任务：先空正文，历史读回后恢复，且不依赖之前在内存里的副本。
  useAppStore.getState().setActiveTask("lru-0");
  await tick();
  assert.equal(useAppStore.getState().tasks.find((task) => task.id === "lru-0")?.messages.length, 0,
    "重读返回前保持空正文，不渲染陈旧副本");
  resolvers.get("lru-0")?.({ sessionFile: "lru-0.jsonl",
    messages: [{ id: "lru-0-user", role: "user", text: "lru-0 历史", createdAt: 1 }] });
  await tick();
  assert.equal(useAppStore.getState().tasks.find((task) => task.id === "lru-0")?.messages.length, 1,
    "被淘汰任务重新切入时从本地历史读回正文");
  assert(resident().includes("lru-running"), "运行中任务的正文不得淘汰");
  assert(resident().includes("lru-confirm"), "等待用户确认的任务正文不得淘汰");
}

void main();
