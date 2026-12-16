/** Headless UI test: 设置页压缩触发阈值预设与保存流程。 */
import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, { window, document, IS_REACT_ACT_ENVIRONMENT: true });
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }),
});

const settings = {
  compactionTriggerRatio: 0.8,
  compactionTriggerTokens: 200_000,
  theme: "dark",
};
let saved: Record<string, unknown> | undefined;
let rejectSave = false;
let finishSave: (() => void) | undefined;
let delaySave = false;
Object.assign(window as unknown as { api: unknown }, {
  api: {
    agent: {
      getAppSettings: async () => ({ ...settings }),
      updateAppSettings: async (partial: Record<string, unknown>) => {
        if (rejectSave) throw new Error("模拟保存失败");
        if (delaySave) await new Promise<void>(resolve => { finishSave = resolve; });
        saved = partial;
        Object.assign(settings, partial);
        return { ...settings };
      },
      getCompactionStatus: async (taskId: string) => ({ taskId, status: "skipped", reason: "manual", engine: "native", message: "没有可整理的历史" }),
    },
  },
});

async function main(): Promise<void> {
const { useAppStore } = await import("../src/renderer/src/store/appStore");
const { default: CompactionSettingsControl } = await import("../src/renderer/src/components/settings/CompactionSettingsControl");
const { createRoot } = await import("react-dom/client");

useAppStore.setState({ activeTaskId: "task-ui-test" });
const root = createRoot(document.getElementById("root")!);
const flush = async (): Promise<void> => { await act(async () => { await Promise.resolve(); }); };
const buttonByText = (text: string): HTMLButtonElement => {
  const found = [...document.querySelectorAll("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent)?.includes(text)) as HTMLButtonElement | undefined;
  assert(found, `找不到按钮：${text}（现有：${[...document.querySelectorAll("button")].map(button => button.textContent).join(" / ")}）`);
  return found;
};

await act(async () => { root.render(<CompactionSettingsControl />); });
await flush();

const text = (): string => document.getElementById("root")?.textContent ?? "";
assert(text().includes("压缩触发阈值"), `应显示压缩触发阈值：${text().slice(0, 400)}`);
assert(!text().includes("billion-context") && !text().includes("acp-kernel"), "已移除的引擎文案不得出现");

await act(async () => { buttonByText("50%").click(); buttonByText("64K").click(); });
await flush();
await act(async () => { buttonByText("保存压缩设置").click(); });
await flush();
assert(saved, "保存必须调用 updateAppSettings");
assert.equal(saved!.compactionTriggerRatio, 0.5, "保存必须保留阈值比例");
assert.equal(saved!.compactionTriggerTokens, 64_000, "保存必须保留绝对阈值");
assert(!("compactionEngine" in saved!), "UI 不应再写入已移除的引擎设置");
console.log("PASS compaction settings UI: threshold presets persist via updateAppSettings");

assert(buttonByText("保存压缩设置").disabled, "已同步设置不应允许重复保存");
await act(async () => { buttonByText("50%").click(); buttonByText("64K").click(); });
await flush();
assert.equal(document.querySelector('input[type="range"]')?.getAttribute("value"), "50");
assert.equal(document.querySelector('input[type="number"]')?.getAttribute("value"), "64");
await act(async () => { buttonByText("启用绝对压缩阈值").click(); });
await flush();
assert.equal(buttonByText("启用绝对压缩阈值").getAttribute("aria-pressed"), "false");
assert((document.querySelector('input[type="number"]') as HTMLInputElement).disabled, "关闭绝对阈值后输入应禁用");
assert(buttonByText("64K").disabled, "关闭绝对阈值后预设应禁用");
await act(async () => { buttonByText("保存压缩设置").click(); });
await flush();
assert.equal(saved!.compactionTriggerRatio, 0.5);
assert.equal(saved!.compactionTriggerTokens, null);
await act(async () => { buttonByText("启用绝对压缩阈值").click(); });
await flush();
assert.equal(document.querySelector('input[type="number"]')?.getAttribute("value"), "64", "重新启用应保留输入值");
rejectSave = true;
await act(async () => { buttonByText("保存压缩设置").click(); });
await flush();
assert(document.querySelector('[role="alert"]')?.textContent?.includes("模拟保存失败"));
assert(!buttonByText("保存压缩设置").disabled, "保存失败可以重试");
rejectSave = false; delaySave = true;
await act(async () => { buttonByText("保存压缩设置").click(); });
await flush();
assert(document.querySelector("fieldset")?.hasAttribute("disabled"), "保存期间所有策略控件禁用，不能丢失后续更改");
assert(buttonByText("保存中…").disabled, "保存期间禁止重复提交");
await act(async () => { finishSave!(); });
await flush();
assert.equal(saved!.compactionTriggerTokens, 64_000);
assert(buttonByText("保存压缩设置").disabled);
assert(document.querySelector('[role="status"]')?.textContent?.includes("已保存"));
console.log("PASS compaction settings UI: presets, absolute toggle, save failure/retry and pending-save lock");

await act(async () => { root.unmount(); });
console.log("compaction settings UI test passed");

// 手动控件：skipped 与按钮文案（GUI e2e 之外的 headless 复核）。
const { default: ManualCompactionControl } = await import("../src/renderer/src/components/chat/ManualCompactionControl");
useAppStore.setState({ activeTaskId: "task-ui-test", compactionByTask: { "task-ui-test": { taskId: "task-ui-test", status: "skipped", reason: "manual", message: "没有可整理的历史" } } });
const manualRoot = createRoot(document.getElementById("root")!);
await act(async () => { manualRoot.render(<ManualCompactionControl taskId="task-ui-test" executing={false} contextWindow={128_000} />); });
await flush();
const manualText = (): string => document.getElementById("root")?.textContent ?? "";
assert(manualText().includes("没有可整理的历史"), `skipped 必须显示没有可整理的历史：${manualText()}`);
assert(buttonByText("立即整理上下文"), "按钮文案必须是立即整理上下文");
assert(!manualText().includes("已压缩：— → —"), "skipped 不得伪报已压缩结果");
await act(async () => { manualRoot.unmount(); });
console.log("PASS manual compaction UI: skipped state and renamed labels");
}

void main().catch(error => { console.error(error); process.exit(1); });