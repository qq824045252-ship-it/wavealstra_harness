import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import FileActionBar from "../src/renderer/src/components/artifact/FileActionBar";
import type { Artifact } from "../src/renderer/src/types";

/**
 * 顶栏「下载」回归：Office / Draw.io / CAD 不再有内置编辑器或另存副本通道，
 * 没有内存内容的二进制产物禁用下载，但保留系统打开与文件夹定位入口；
 * 普通文本产物拥有内容时仍可下载。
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

async function render(artifact: Partial<Artifact>): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<FileActionBar artifact={{ content: "", ...artifact } as Artifact} />);
  });
  return host;
}

async function run(): Promise<void> {
  for (const artifact of [
    { id: "office-1", name: "复核纪要.docx", kind: "docx", path: "/tmp/复核纪要.docx" },
    { id: "drawio-1", name: "流程图.drawio", kind: "drawio", path: "/tmp/流程图.drawio" },
    { id: "cad-1", name: "总装图.dxf", kind: "cad", path: "/tmp/总装图.dxf" },
  ] as Partial<Artifact>[]) {
    const host = await render(artifact);
    const download = host.querySelector('button[title="下载"]') as HTMLButtonElement | null;
    assert.ok(download, `${artifact.kind}: 顶栏仍有下载按钮`);
    assert.equal(download.disabled, true, `${artifact.kind}: 无内存内容时禁用下载`);
    const open = host.querySelector('button[title^="用系统默认应用打开"]') as HTMLButtonElement | null;
    assert.ok(open && !open.disabled, `${artifact.kind}: 保留本地打开入口`);
    assert.ok(host.querySelector('button[title="更多"]'), `${artifact.kind}: 保留更多菜单入口`);
  }

  {
    const host = await render({ id: "text-1", name: "说明.md", kind: "markdown", content: "# 内容" });
    const download = host.querySelector('button[title="下载"]') as HTMLButtonElement | null;
    assert.ok(download && !download.disabled, "有内存内容的文本产物保留下载");
  }

  console.log("FileActionBar converged download/open routing tests passed");
}

void run();
