/**
 * 记忆设置页恢复验收：MemoryTab 必须重新提供「全部记忆 / 公共记忆 / 设置」子页，
 * 并且在默认子页加载 app.db 里的记录（含 global 作用域的全局记忆），让用户能看到哪些记住、哪些没有。
 */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";

async function main(): Promise<void> {
  const { window, document } = parseHTML("<html><body></body></html>");
  Object.assign(globalThis, {
    window,
    document,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  });

  const records = [
    {
      id: "mem_global_genui", kind: "constraint", title: "优先用 GenUI 呈现回复", content: "凡是可看板化…",
      status: "active", importance: 3, confidence: 1, explicit: true, sourceType: "manual",
      contentHash: "h1", createdAt: 1, updatedAt: 2, recallCount: 0, metadata: { publicShared: true },
      scopes: [{ memoryId: "mem_global_genui", scopeType: "global", binding: "owned", createdAt: 1 }],
      evidence: [], relations: [],
    },
  ];
  const stats = { total: 1, active: 1, recalled: 0, byKind: { constraint: 1 }, byScope: { global: 1 }, candidates: {}, l0Turns: 0, pendingTurns: 0, failedTurns: 0, scenarios: 0, coreProfiles: 0, skillCandidates: 0, readySkillCandidates: 0, skillExposures: 0, skillInvocations: 0, skillNegativeFeedback: 0, skillRevisionCandidates: 0, readySkillRevisionCandidates: 0 };
  const api = {
    agent: {
      getAppSettings: async () => ({ memoryEnabled: true, automaticSemanticRecall: true }),
      updateAppSettings: async () => ({}),
    },
    memory: {
      list: async () => records,
      stats: async () => stats,
      candidates: async () => [],
      history: async () => [],
      turns: async () => [],
      turnTasks: async () => [],
    },
    db: { onMemoryChanged: () => () => {} },
  };
  Object.assign(window, { api });

  const { createRoot } = await import("react-dom/client");
  const { default: MemoryTab } = await import("../src/renderer/src/components/settings/MemoryTab");

  const mount = document.createElement("div");
  document.body.appendChild(mount);
  const root = createRoot(mount);
  await act(async () => { root.render(createElement(MemoryTab)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  const subnav = mount.querySelector('[role="tablist"][aria-label="记忆子页"]');
  assert(subnav, "应渲染记忆子页签栏");
  const tabs = [...subnav!.querySelectorAll('[role="tab"]')].map((node) => node.textContent?.trim());
  assert.deepEqual(tabs, ["全部记忆", "公共记忆", "设置"], `子页签应为 全部记忆/公共记忆/设置，实际=${JSON.stringify(tabs)}`);
  assert(mount.textContent?.includes("优先用 GenUI 呈现回复"), "默认子页应加载并展示全局记忆记录");
  assert(mount.textContent?.includes("全局"), "列表行应标注作用域为全局");

  const publicTab = [...subnav!.querySelectorAll('[role="tab"]')].find((node) => node.textContent?.includes("公共记忆"));
  assert(publicTab, "应存在公共记忆子页");
  await act(async () => {
    publicTab!.dispatchEvent(new window.Event("click", { bubbles: true }) as never);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert(mount.textContent?.includes("全局的记忆"), "公共记忆子页应固定过滤器为 global 作用域");
  assert(mount.textContent?.includes("优先用 GenUI 呈现回复"), "公共记忆子页应展示 global 记忆");

  const settingsTab = [...subnav!.querySelectorAll('[role="tab"]')].find((node) => node.textContent?.includes("设置"));
  await act(async () => {
    settingsTab!.dispatchEvent(new window.Event("click", { bubbles: true }) as never);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  assert(mount.textContent?.includes("使用记忆"), "设置子页应保留使用记忆开关");
  assert(mount.textContent?.includes("对话自动语义回忆"), "设置子页应保留语义回忆开关");
  assert(mount.textContent?.includes("管理记忆"), "设置子页应提供「管理记忆」入口");

  await act(async () => { root.unmount(); });
  console.log("memory-tab-restore: all checks PASS");
}

void main();
