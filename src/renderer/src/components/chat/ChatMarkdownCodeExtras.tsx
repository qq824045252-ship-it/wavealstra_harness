import { useEffect, useMemo, useRef, useState } from "react";
import { IconCheck, IconCopy } from "@/components/common/icons";
import { ChatMarkdownTable, parseCsvRows } from "./ChatMarkdownTable";
import "./ChatReplyContent.css";

export type DiffLineKind = "add" | "delete" | "hunk" | "meta" | "context";
export type LogLineKind = "error" | "warn" | "command" | "context";

const CSV_LANGS = new Set(["csv", "tsv"]);
const DIFF_LANGS = new Set(["diff", "patch"]);
const LOG_LANGS = new Set(["bash", "sh", "shell", "zsh", "console", "log"]);

export const isCsvLanguage = (lang: string): boolean => CSV_LANGS.has(lang);
export const isDiffLanguage = (lang: string): boolean => DIFF_LANGS.has(lang);
export const isLogLanguage = (lang: string): boolean => LOG_LANGS.has(lang);

/** 逐行区分 diff/patch 的行类型；@@ hunk 与文件头优先于 +/- 前缀。 */
export function classifyDiffLine(line: string): DiffLineKind {
  if (/^@@/.test(line) || /^@@ /.test(line)) return "hunk";
  if (/^(?:diff --git |index |--- |\+\+\+ |new file|deleted file|similarity index|rename )/.test(line)) return "meta";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "delete";
  return "context";
}

/** bash/console/log 轻量行分类：错误、警告、命令行与普通输出。 */
export function classifyLogLine(line: string): LogLineKind {
  if (/\b(?:(?:type)?error|exception|traceback|fatal|failed|failure)\b|\berr!/i.test(line) || /^\[(?:error|err)\]/i.test(line)) return "error";
  if (/\bwarn(?:ing)?\b/i.test(line) || /^\[warn(?:ing)?\]/i.test(line)) return "warn";
  if (/^\s*(?:\$|>|#)\s+/.test(line) || /^[\w.-]+@[\w.-]+:[^$#]*[$#]\s/.test(line)) return "command";
  return "context";
}

export function jsonTreeAvailable(code: string, lang: string, streaming = false): boolean {
  if (streaming || lang !== "json" || code.length > 200_000) return false;
  if (code.split("\n").length <= 20) return false;
  try {
    JSON.parse(code);
    return true;
  } catch {
    return false;
  }
}

/** csv/tsv 围栏：表格 / 源码切换（复用 Markdown 预览卡的顶栏样式）。 */
export function ChatMarkdownCsvBlock({ code, lang }: { code: string; lang: string }): React.JSX.Element {
  const [mode, setMode] = useState<"table" | "source">("table");
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    if (timer.current !== undefined) window.clearTimeout(timer.current);
  }, []);
  const rows = useMemo(() => parseCsvRows(code, lang === "tsv" ? "\t" : ","), [code, lang]);
  const canTable = rows.length >= 1 && rows.some(row => row.length > 0);
  const width = Math.max(1, ...rows.map(row => row.length));
  const headers = (rows[0] ?? []).concat(Array.from({ length: Math.max(0, width - (rows[0]?.length ?? 0)) }, () => ""))
    .map(raw => ({ raw, content: raw }));
  const body = rows.slice(1).map(row => ({
    cells: Array.from({ length: width }, (_, index) => ({ raw: row[index] ?? "", content: row[index] ?? "" })),
  }));
  const copy = (): void => {
    void navigator.clipboard.writeText(code).catch(() => undefined);
    setCopied(true);
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };
  const view = canTable ? mode : "source";
  return <div className="md-fence-card chat-csv-card">
    <div className="md-fence-toolbar">
      <span className="md-fence-label">{lang.toUpperCase()}</span>
      <div className="md-fence-actions">
        {canTable && <>
          <button type="button" className={`md-fence-btn ${view === "table" ? "active" : ""}`} onClick={() => setMode("table")}>表格</button>
          <button type="button" className={`md-fence-btn ${view === "source" ? "active" : ""}`} onClick={() => setMode("source")}>源码</button>
        </>}
        <button type="button" className="md-fence-btn" title="复制源码" onClick={copy}>
          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
          {copied ? "已复制" : "复制"}
        </button>
      </div>
    </div>
    {view === "table"
      ? <div className="chat-csv-table"><ChatMarkdownTable headers={headers} rows={body} /></div>
      : <pre className="md-fence-source">{code}</pre>}
  </div>;
}

/** diff/patch 与 bash/log 的轻量行着色视图。 */
export function ChatMarkdownColoredCode({ code, lang }: { code: string; lang: string }): React.JSX.Element {
  const lines = code.split("\n");
  const diff = isDiffLanguage(lang);
  return <pre className="chat-code-colored"><code>{lines.map((line, index) => {
    const kind = diff ? classifyDiffLine(line) : classifyLogLine(line);
    return <span key={index} className={`chat-code-line is-${kind}`}>{line}{index < lines.length - 1 ? "\n" : ""}</span>;
  })}</code></pre>;
}

function JsonValue({ value }: { value: unknown }): React.JSX.Element {
  if (value === null) return <span className="chat-json-value is-null">null</span>;
  if (typeof value === "string") return <span className="chat-json-value is-string">{JSON.stringify(value)}</span>;
  if (typeof value === "number") return <span className="chat-json-value is-number">{String(value)}</span>;
  if (typeof value === "boolean") return <span className="chat-json-value is-boolean">{String(value)}</span>;
  return <span className="chat-json-value">{String(value)}</span>;
}

function JsonBranch({ name, value, depth }: { name?: string; value: unknown; depth: number }): React.JSX.Element {
  const [open, setOpen] = useState(depth < 2);
  const composite = typeof value === "object" && value !== null;
  if (!composite) {
    return <div className="chat-json-leaf">
      {name !== undefined && <><span className="chat-json-key">{JSON.stringify(name)}</span><span className="chat-json-punct">: </span></>}
      <JsonValue value={value} />
    </div>;
  }
  const isArray = Array.isArray(value);
  const entries: [string, unknown][] = isArray
    ? (value as unknown[]).map((item, index) => [String(index), item])
    : Object.entries(value as Record<string, unknown>);
  const shown = entries.slice(0, 100);
  const extra = entries.length - shown.length;
  const openToken = isArray ? "[" : "{";
  const closeToken = isArray ? "]" : "}";
  return <div className="chat-json-branch">
    <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        {name !== undefined && <><span className="chat-json-key">{JSON.stringify(name)}</span><span className="chat-json-punct">: </span></>}
        <span className="chat-json-punct">{openToken}</span>
        <span className="chat-json-count">{entries.length}{isArray ? " 项" : " 键"}</span>
        <span className="chat-json-punct">{closeToken}</span>
      </summary>
      {open && <div className="chat-json-children">
        {shown.map(([key, child]) => isArray
          ? <JsonBranch key={key} value={child} depth={depth + 1} />
          : <JsonBranch key={key} name={key} value={child} depth={depth + 1} />)}
        {extra > 0 && <div className="chat-json-more">… 还有 {extra} 项</div>}
      </div>}
    </details>
  </div>;
}

/** >20 行合法 JSON 的折叠树视图（默认折叠到第 2 层，超大数组只渲染前 100 项）。 */
export function ChatMarkdownJsonTree({ code }: { code: string }): React.JSX.Element {
  const parsed = useMemo<{ ok: true; value: unknown } | { ok: false }>(() => {
    try {
      return { ok: true, value: JSON.parse(code) };
    } catch {
      return { ok: false };
    }
  }, [code]);
  if (!parsed.ok) return <pre><code>{code}</code></pre>;
  return <div className="chat-json-tree" role="tree" aria-label="JSON 折叠树"><JsonBranch value={parsed.value} depth={0} /></div>;
}

