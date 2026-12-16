import { useId, useState } from "react";
import { fileNameFromPath } from "@/lib/localFilePath";
import SavedFileActions from "@/components/pages/SavedFileActions";
import SavedFilePreview from "./SavedFilePreview";
import { previewManifestFor, type SavedFile } from "./savedFileIdentity";
import { IconFileCode, IconFileText, IconFileSpreadsheet, IconFileGeneric } from "@/components/common/icons";
import "./SavedFileCards.css";

function filePresentation(name: string) {
  if (/\.html?$/i.test(name)) return { Icon: IconFileCode, label: "HTML 网页" };
  if (/\.(md|txt|pdf|docx?)$/i.test(name)) return { Icon: IconFileText, label: /\.md$/i.test(name) ? "Markdown 文档" : "文档" };
  if (/\.(csv|tsv|xlsx?)$/i.test(name)) return { Icon: IconFileSpreadsheet, label: "表格与数据" };
  return { Icon: IconFileGeneric, label: "文件" };
}

function fileHeading(file: SavedFile): React.JSX.Element {
  const { Icon, label } = filePresentation(file.name);
  return <div className="bot-file-heading">
    <span className="bot-file-type-icon"><Icon size={22} /></span>
    <span className="bot-file-labels">
      <strong title={file.name}>{file.name}</strong>
      <small>{label}{file.artifact ? ` · ${formatSize(file.artifact.sizeBytes)}` : ""}</small>
    </span>
  </div>;
}

function reportFile(file: SavedFile): boolean {
  return /\.(?:pdf|docx?|xlsx?|csv|tsv|json|jsonl|xml|ya?ml|pptx?|md|txt|html?|png|jpe?g|webp|svg)$/i.test(file.name);
}

/** Saved deliverables share ordinary viewers without moving the conversation. */
export function SavedFileCards({ files, primaryRefs, compact = false, compactTitle = "本次交付" }: {
  files: SavedFile[]; primaryRefs?: string[]; compact?: boolean; compactTitle?: string;
}): React.JSX.Element | null {
  const previewId = useId();
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<{ identity: string; target: string }>();
  const identity = (file: SavedFile): string => JSON.stringify([file.ref, file.openPath, file.name,
    file.artifact?.digest, previewManifestFor(file)]);
  if (!files.length) return null;
  const reports = files.filter(reportFile);
  const others = files.filter(file => !reportFile(file));
  const openable = (file: SavedFile) => Boolean(file.artifact || file.openPath);
  const ordered = primaryRefs === undefined ? (reports.length ? reports : files).filter(openable)
    : [...new Set(primaryRefs)].flatMap(ref => files.filter(file => file.ref === ref && openable(file)));
  const primary = compact ? ordered.slice(0, 3) : [];
  const remaining = compact ? files.filter(file => !primary.includes(file)) : [];
  const open = (file: SavedFile) => {
    const target = file.openPath ?? file.ref;
    if (!target) { setNotice("此引用没有已登记的可打开文件"); return; }
    setSelected(current => current?.identity === identity(file) ? undefined : { identity: identity(file), target });
    setNotice("");
  };
  const list = (items: SavedFile[]) => <ul className="bot-result-files">{items.map(file =>
    <li key={identity(file)}>
      {fileHeading(file)}
      {!(file.artifact || file.openPath) && <small>未登记可打开文件</small>}
      {(file.artifact || file.openPath) && <SavedFileActions
        name={file.name} previewId={previewId} previewExpanded={selected?.identity === identity(file)}
        key={JSON.stringify([file.openPath ?? file.ref, file.name])}
        request={{ snapshotPath: file.openPath ?? file.ref, name: file.name, manifestPath: previewManifestFor(file) }}
        onPreview={() => open(file)} />}
      <details>
        <summary>路径与版本</summary>
        <p>{file.ref}</p>
        {file.artifact && <>
          <p>SHA-256：{file.artifact.digest}</p>
          <button type="button" onClick={() => {
            const target = file.openPath ?? file.ref;
            if (target) void window.api?.showItemInFolder?.(target);
          }}>定位文件</button>
        </>}
      </details>
      {selected && identity(file) === selected.identity &&
        <SavedFilePreview cardControlled id={previewId} key={selected.identity} file={file}
          target={selected.target} onClose={() => setSelected(undefined)} />}
    </li>)}</ul>;
  return <section className="bot-result-attachments" aria-label="成果附件">
    {compact ? <>
      {!!primary.length && <><h4>{compactTitle}</h4>{list(primary)}</>}
      {!!remaining.length && <details className="bot-result-other-files"><summary>其他文件与引用 · {remaining.length}</summary>{list(remaining)}</details>}
    </> : <>
      <h4>{reports.length ? "报告与数据" : "成果附件"} · {reports.length || files.length}</h4>
      {list(reports.length ? reports : files)}
      {reports.length > 0 && others.length > 0 && <details className="bot-result-other-files"><summary>其他文件与脚本 · {others.length}</summary>{list(others)}</details>}
    </>}
    {notice && <p role="alert">{notice}</p>}
  </section>;
}

export function savedFilesFromPaths(refs: readonly string[]): SavedFile[] {
  return [...new Set(refs)].map(ref => ({ ref, name: fileNameFromPath(ref) }));
}

function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
