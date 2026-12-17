import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import FileActionBar from "../src/renderer/src/components/artifact/FileActionBar";
import { ArtifactChip } from "../src/renderer/src/components/common/FileBadge";
import type { Artifact } from "../src/renderer/src/types";

/**
 * 顶栏与消息文件芯片回归：Office / Draw.io / CAD 不再有内置编辑器或另存副本通道，
 * 系统打开按 artifact id 走主进程（当前文件→迁移位置→保存版本），芯片主体也不再把
 * Office 文件送进侧栏；普通文本产物拥有内容时仍可下载。
 */
const { window } = parseHTML('<html><body></body></html>');
const document = window.document;
const systemOpenCalls: Array<{ id: string }> = [];
Object.assign(window, {
  api: {
    artifact: {
      openSystem: async (req: { id: string }) => {
        systemOpenCalls.push(req);
        return { ok: true };
      },
    },
    openFolder: async () => undefined,
  },
});
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  MouseEvent: window.MouseEvent,
  IS_REACT_ACT_ENVIRONMENT: true,
});

async function renderNode(node: React.ReactNode): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  return host;
}

async function render(artifact: Partial<Artifact>): Promise<HTMLDivElement> {
  return renderNode(<FileActionBar artifact={{ content: "", ...artifact } as Artifact} />);
}

async function click(button: Element | null): Promise<void> {
  assert.ok(button, "按钮应存在");
  await act(async () => {
    (button as HTMLElement).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function run(): Promise<void> {
  for (const artifact of [
    { id: "office-1", name: "复核纪要.docx", kind: "docx", path: "/tmp/复核纪要.docx" },
    { id: "drawio-1", name: "流程图.drawio", kind: "drawio", path: "/tmp/流程图.drawio" },
    { id: "cad-1", name: "总装图.dxf", kind: "cad", path: "/tmp/总装图.dxf" },
  ] as Partial<Artifact>[]) {
    systemOpenCalls.length = 0;
    const host = await render(artifact);
    const download = host.querySelector('button[title="下载"]') as HTMLButtonElement | null;
    assert.ok(download, `${artifact.kind}: 顶栏仍有下载按钮`);
    assert.equal(download.disabled, true, `${artifact.kind}: 无内存内容时禁用下载`);
    const open = host.querySelector('button[title^="用系统默认应用打开"]') as HTMLButtonElement | null;
    assert.ok(open && !open.disabled, `${artifact.kind}: 保留本地打开入口`);
    await click(open);
    assert.deepEqual(systemOpenCalls, [{ id: artifact.id }], `${artifact.kind}: 本地打开按 artifact id 走主进程解析`);
    assert.ok(host.querySelector('button[title="更多"]'), `${artifact.kind}: 保留更多菜单入口`);
  }

  {
    // 路径已过期（文件被移动）时仍保留入口；主进程负责解析迁移位置/保存版本。
    systemOpenCalls.length = 0;
    const host = await render({ id: "office-moved", name: "移动后的表.xlsx", kind: "xlsx", path: "/tmp/missing.xlsx" });
    const open = host.querySelector('button[title^="用系统默认应用打开"]') as HTMLButtonElement | null;
    assert.ok(open && !open.disabled, "路径过期的 Office 产物仍可尝试系统打开");
    await click(open);
    assert.deepEqual(systemOpenCalls, [{ id: "office-moved" }], "系统打开以 artifact id 为准而不是旧路径");
  }

  {
    systemOpenCalls.length = 0;
    let previewCalls = 0;
    let systemCalls = 0;
    const host = await renderNode(
      <ArtifactChip
        artifact={{ id: "office-chip", name: "计算书.xlsx", kind: "xlsx", content: "", path: "/tmp/missing.xlsx" } as Artifact}
        onPreview={() => { previewCalls += 1; }}
        onSystemOpen={() => { systemCalls += 1; }}
      />,
    );
    const main = host.querySelector(".artifact-chip-main");
    assert.ok(main, "Office 芯片主体按钮应存在");
    await click(main);
    assert.equal(previewCalls, 0, "Office 芯片主体不应跳转侧栏预览");
    assert.equal(systemCalls, 1, "有保存版本 callback 时主体点击直接交给系统打开");

    systemOpenCalls.length = 0;
    const regularHost = await renderNode(
      <ArtifactChip
        artifact={{ id: "office-regular", name: "计算书.xlsx", kind: "xlsx", content: "", path: "/tmp/missing.xlsx" } as Artifact}
      />,
    );
    await click(regularHost.querySelector(".artifact-chip-main"));
    assert.deepEqual(systemOpenCalls, [{ id: "office-regular" }], "普通消息 Office 芯片主体直接按 id 系统打开");

    // PDF 同样直接交给系统默认阅读器，不再进入侧栏预览。
    systemOpenCalls.length = 0;
    let pdfPreviewCalls = 0;
    const pdfHost = await renderNode(
      <ArtifactChip
        artifact={{ id: "pdf-chip", name: "校样.pdf", kind: "pdf", content: "", path: "/tmp/校样.pdf" } as Artifact}
        onPreview={() => { pdfPreviewCalls += 1; }}
      />,
    );
    await click(pdfHost.querySelector(".artifact-chip-main"));
    assert.equal(pdfPreviewCalls, 0, "PDF 芯片主体不进入侧栏预览");
    assert.deepEqual(systemOpenCalls, [{ id: "pdf-chip" }], "PDF 芯片主体直接走系统默认应用");
  }

  {
    const host = await render({ id: "text-1", name: "说明.md", kind: "markdown", content: "# 内容" });
    const download = host.querySelector('button[title="下载"]') as HTMLButtonElement | null;
    assert.ok(download && !download.disabled, "有内存内容的文本产物保留下载");
  }

  console.log("FileActionBar converged download/open routing tests passed");
}

void run();
