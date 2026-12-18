/**
 * 资料检索自检条：按钮把 target 交给主进程，回执展开成逐项明细，并标注「全程只读」。
 *
 * 只渲染组件，window.api 用替身注入，不启动应用。
 */
import { parseHTML } from "linkedom";
import React, { act } from "react";
import MaterialRetrievalTestBar from "../src/renderer/src/components/settings/MaterialRetrievalTestBar";
import type { MaterialRetrievalTestResult, MaterialRetrievalTestTarget } from "../src/shared/materialRetrieval";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
const nodeWindow = window as unknown as Record<string, unknown>;
if (typeof nodeWindow.requestAnimationFrame !== "function") {
  Object.assign(window, { requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0), cancelAnimationFrame: (id: number) => clearTimeout(id) });
}

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const requested: MaterialRetrievalTestTarget[] = [];
const result: MaterialRetrievalTestResult = {
  target: "embedding",
  ok: false,
  durationMs: 42,
  summary: "本地向量化不可用",
  details: [
    { label: "模型状态", ok: false, detail: "not_installed" },
    { label: "探针推理", ok: false, detail: "未执行" },
  ],
};
(Object.assign(window, {
  api: { materialRetrieval: { test: async (target: MaterialRetrievalTestTarget) => { requested.push(target); return { ...result, target }; } } },
}) as unknown as { api: unknown });

const { createRoot } = await import("react-dom/client");
const container = (window.document as unknown as Document).getElementById("root") as HTMLElement;
const reactRoot = createRoot(container);
const doc = window.document as unknown as Document;

act(() => {
  reactRoot.render(React.createElement(MaterialRetrievalTestBar, { target: "embedding", label: "BGE-M3 向量化" }));
});

const run = doc.querySelector(".resident-test button") as HTMLElement | null;
check("渲染出测试按钮并带能力名", Boolean(run) && (run!.textContent ?? "").includes("测试「BGE-M3 向量化」"));
check("容器标出 target，便于设置页定位", doc.querySelector(".resident-test")?.getAttribute("data-material-retrieval-target") === "embedding");

// 回执是异步的：用 async act 包住点击，等状态落地后再断言（避免 React 的 act 警告）。
await act(async () => { run?.dispatchEvent(new window.Event("click", { bubbles: true })); });

check("按钮把 target 交给主进程", requested.length === 1 && requested[0] === "embedding");
const badge = doc.querySelector(".resident-test-badge");
check("失败回执给出状态徽章与耗时", Boolean(badge) && (badge!.textContent ?? "").includes("失败") && (badge!.textContent ?? "").includes("42ms"));
check("失败时自动展开明细", Boolean(doc.querySelector(".resident-test-panel")));
const items = [...doc.querySelectorAll(".resident-test-panel li")];
check("逐项明细按 ok 标注", items.length === 2 && items[0]!.getAttribute("data-ok") === "false" && items[1]!.getAttribute("data-ok") === "false");
check("明细写只读承诺", (doc.querySelector(".resident-test-panel p")?.textContent ?? "").includes("全程只读"));

const collapse = [...doc.querySelectorAll(".resident-test-actions button")].at(-1) as HTMLElement | null;
act(() => { collapse?.dispatchEvent(new window.Event("click", { bubbles: true })); });
check("「收起详情」能折叠明细", !doc.querySelector(".resident-test-panel"));

console.log(`\nmaterial-retrieval-test-bar-dom: ${passed} checks PASS`);
