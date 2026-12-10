import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import FileActionBar from "../src/renderer/src/components/artifact/FileActionBar";
import { registerOfficeSession } from "../src/renderer/src/lib/officeUseSessions";
import type { Artifact } from "../src/renderer/src/types";

/**
 * 顶栏「下载」回归：Office / CAD 产物的内容不进渲染进程（artifact.content 为空），
 * 按钮不能因此永久置灰，点击要走另存副本通道——有编辑会话时优先导出会话内容。
 */
const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
const document = window.document;
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  MouseEvent: window.MouseEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});

interface Calls {
  actions: Array<[string, string]>;
  officeCopies: unknown[];
  cadCopies: unknown[];
}

function stubApi(): Calls {
  const calls: Calls = { actions: [], officeCopies: [], cadCopies: [] };
  (window as unknown as { api: unknown }).api = {
    officeUse: {
      action: async (id: string, action: string) => { calls.actions.push([id, action]); return "已另存至 /tmp/copy"; },
      copy: async (request: unknown) => { calls.officeCopies.push(request); return "/tmp/copy"; },
    },
    cadCraft: {
      copy: async (source: unknown) => { calls.cadCopies.push(source); return "/tmp/plan.dxf"; },
    },
  };
  return calls;
}

async function render(artifact: Partial<Artifact>, taskId?: string): Promise<{ button: HTMLButtonElement; calls: Calls }> {
  const calls = stubApi();
  // 每个用例一个新容器：同一个容器重复 createRoot 会触发 React 警告并掩盖卸载问题。
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    // Office / CAD 产物在渲染进程里 content 为空串（字节不进内存），这里按真实形态构造。
    root.render(<FileActionBar artifact={{ content: "", ...artifact } as Artifact} taskId={taskId} />);
  });
  const button = host.querySelector('button[title="下载"]') as HTMLButtonElement | null;
  assert.ok(button, "顶栏必须有下载按钮");
  return { button, calls };
}

const flush = (): Promise<void> => act(async () => { await Promise.resolve(); });

async function run(): Promise<void> {
  // 1) Office 产物：没有 content 也要可点；没有会话时退回主进程按磁盘另存副本。
  {
    const { button, calls } = await render({ id: "office-1", name: "复核纪要.docx", kind: "docx" }, "task-a");
    assert.equal(button.disabled, false, "Office 产物没有 content 也不能禁用下载");
    await act(async () => { button.click(); });
    await flush();
    assert.equal(calls.actions.length, 0);
    assert.deepEqual(calls.officeCopies, [{ source: { type: "artifact", id: "office-1", taskId: "task-a" }, name: "复核纪要.docx" }]);
  }

  // 2) Office 产物且编辑会话已打开：导出会话里的最新内容，而不是走磁盘副本。
  {
    registerOfficeSession("office-2", "session-2");
    const { button, calls } = await render({ id: "office-2", name: "预算.xlsx", kind: "xlsx" }, "task-a");
    await act(async () => { button.click(); });
    await flush();
    assert.deepEqual(calls.actions, [["session-2", "export"]]);
    assert.equal(calls.officeCopies.length, 0);
  }

  // 3) CAD 产物：走 CADCraft 的另存副本通道。
  {
    const { button, calls } = await render({ id: "cad-1", name: "总装图.dxf", kind: "cad", path: "/tmp/总装图.dxf" }, "task-b");
    assert.equal(button.disabled, false, "CAD 产物没有 content 也不能禁用下载");
    await act(async () => { button.click(); });
    await flush();
    assert.deepEqual(calls.cadCopies, [{ type: "artifact", id: "cad-1", taskId: "task-b" }]);
  }

  // 4) 普通文本产物没有 content 时保持禁用（没有可另存的内容来源）。
  {
    const { button } = await render({ id: "text-1", name: "说明.md", kind: "markdown" });
    assert.equal(button.disabled, true);
  }

  console.log("FileActionBar download routing tests passed");
}

void run();
