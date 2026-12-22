import { openDotsTask } from "@/lib/taskNavigation";
import { DOTS_TASK_ID } from "@shared/dots";
/**
 * ChatMarkdown — Chat assistant prose 的统一 Markdown renderer（streaming ↔ settled 同一组件）。
 *
 * 基于 markstream-react（NodeRenderer）：输入模型 = 不断增长的完整 markdown 字符串 +
 * final 标志（与 MyBuddy 现有 text_delta 拼接协议一致，不改 AgentService/IPC）。
 * - streaming（final=false）：增量解析渲染，未闭合构造（表格/代码块/数学）延迟完成；
 * - settled（final=true）：同一组件树稳定为最终形态——不再发生
 *   「streaming 纯文本 div → react-markdown 全量重建」的 renderer 切换。
 *
 * 自定义节点（安全与能力保持）：
 * - link：复用 MdFileLink（产物链接/侧栏浏览器/锚点，行为与旧 renderer 一致）；
 * - image：按当前任务的产物路径加载，保留正文图文位置；HTTPS/data 图片直接显示；
 * - code_block：highlight.js（common 语言集）高亮 + 复制按钮 + 语言标签；
 *   ```md/```markdown 围栏 → Markdown 预览卡（含递归深度防护）；流式（loading）时
 *   不高亮（避免每 delta 全量 hljs）；
 * - Mermaid 小型图示用静态图片显示。其他图示围栏保留源码。
 *
 * 安全边界：htmlPolicy="safe"（白名单标签渲染，其余转义；不执行 raw HTML / script）。
 */
import { createContext, Fragment, lazy, memo, Suspense, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import MarkdownRender, { BlockquoteNode, ListNode, MathBlockNode, setCustomComponents } from "markstream-react";
import type { NodeComponentProps } from "markstream-react";
import "markstream-react/index.css";
import { useAppStore } from "@/store/appStore";
import { MdFileLink } from "@/components/common/MdFileLink";
import { LocalFileChip } from "@/components/common/FileBadge";
import { IconCheck, IconCopy } from "@/components/common/icons";
import SvgFencePreview, { isSvgFenceLanguage, normalizeStandaloneSvgBlocks } from "@/components/common/SvgFencePreview";
import { looksLikeLocalFilePath } from "@/lib/localFilePath";
import {
  parseReplyBlock,
  REPLY_ACTIONS_FENCE,
  REPLY_CHART_FENCE,
  REPLY_COMPARE_FENCE,
  REPLY_METRICS_FENCE,
  REPLY_TABLE_FENCE,
} from "@shared/chat-reply-content";
import { splitMarkdownStreamBlocks } from "@shared/markdown-blocks";
import { replyCitationExcerpt, resolveReplyCitation } from "@shared/chat-reply-sources";
import {
  ChatReplyActions,
  ChatReplyChart,
  ChatReplyCitation,
  ChatReplyCompare,
  ChatReplyMetrics,
  ChatReplyTable,
} from "./ChatReplyContent";
const ChatReadingDialog = lazy(() => import("./ChatReadingDialog"));
const ChatMermaid = lazy(() => import("./ChatMermaid"));
import ChatCalloutFrame from "./ChatCalloutFrame";
import { ChatImage } from "./ChatImage";
import { ChatMarkdownTable, type MarkdownTableCell, type MarkdownTableRow } from "./ChatMarkdownTable";
import {
  ChatMarkdownColoredCode,
  ChatMarkdownCsvBlock,
  ChatMarkdownJsonTree,
  isCsvLanguage,
  isDiffLanguage,
  isLogLanguage,
  jsonTreeAvailable,
} from "./ChatMarkdownCodeExtras";
import { sendCardPrompt } from "@/lib/sendCardPrompt";

type HighlightJs = typeof import("highlight.js/lib/common").default;
let hljs: HighlightJs | undefined;
let hljsLoading: Promise<HighlightJs> | undefined;
function loadHljs(): Promise<HighlightJs> {
  hljsLoading ??= import("highlight.js/lib/common").then((module) => (hljs = module.default));
  return hljsLoading;
}

// ---------- markstream 节点形状（与 stream-markdown-parser 输出对齐） ----------

interface MarkstreamLinkNode {
  type: "link";
  href: string;
  title: string | null;
  text: string;
}

interface MarkstreamCodeBlockNode {
  type: "code_block";
  language: string;
  code: string;
  raw?: string;
  diff?: boolean;
  loading?: boolean;
}

interface MarkstreamInlineCodeNode {
  type: "inline_code";
  code: string;
}


// ---------- 自定义节点 ----------

const TaskFileScopeContext = createContext(true);
type ReplySources = Parameters<typeof resolveReplyCitation>[2];
interface ReplyContentValue {
  sources?: ReplySources;
  streaming: boolean;
  messageId?: string;
  taskId?: string;
}
const ReplyContentContext = createContext<ReplyContentValue | null>(null);

function ChatLinkNode({ node }: NodeComponentProps<MarkstreamLinkNode>): React.JSX.Element | null {
  const resolveTaskFiles = useContext(TaskFileScopeContext);
  const dots = useAppStore(s => s.activeTaskId === DOTS_TASK_ID);
  const [error, setError] = useState("");
  const reply = useContext(ReplyContentContext);
  const excerpt = reply && replyCitationExcerpt(node.text, node.title);
  if (excerpt && reply?.sources) {
    const citation = resolveReplyCitation(node.href, excerpt.quote, reply.sources);
    if (citation) return <ChatReplyCitation citation={citation} />;
    if (excerpt.marked) return null;
  }
  const reference = resolveTaskFiles && dots && /^mybuddy:\/\/(task|space)\/([^/?#]+)$/.exec(node.href);
  if (reference) return <><a href={node.href} className="md-link" onClick={event => {
    event.preventDefault();
    try {
      const id = decodeURIComponent(reference[2]);
      if (reference[1] === "task") void openDotsTask(id).catch(reason => setError(String(reason)));
      else useAppStore.getState().openWorkspaceDetail(id);
    } catch (reason) { setError(String(reason)); }
  }}>{node.text}</a>{error && <span role="alert">{error}</span>}</>;
  const libraryNote = /^mybuddy-library:\/\/local\/([^/?#]+)\/?(?:\?[^#]*)?$/.exec(node.href);
  if (libraryNote) return <><a href={node.href} className="md-link" onClick={event => {
    event.preventDefault();
    try {
      useAppStore.getState().requestLibraryNav({ view: "item", itemId: decodeURIComponent(libraryNote[1]) });
    } catch (reason) { setError(String(reason)); }
  }}>{node.text}</a>{error && <span role="alert">{error}</span>}</>;
  if (/^mybuddy:\/\/mailbox(?:\/[^/?#]*)?$/u.test(node.href)) return <span className="md-link">{node.text}</span>;
  if (!resolveTaskFiles) {
    // Bot history has no ordinary Task scope. Never resolve a basename against
    // whichever unrelated Task happens to remain selected behind Bot mode.
    if (/^https?:\/\//i.test(node.href)) return <a href={node.href} className="md-link" onClick={event => {
      event.preventDefault(); useAppStore.getState().setBrowserUrl(node.href);
    }}>{node.text}</a>;
    if (node.href.startsWith("#")) return <a href={node.href} className="md-link md-anchor">{node.text}</a>;
    return <span title={`文件引用：${node.href}（请从关联事项查看）`}>{node.text}</span>;
  }
  return <MdFileLink href={node.href}>{node.text}</MdFileLink>;
}

export function detectInlineColor(raw: string): string | null {
  const text = raw.trim();
  if (/^#[0-9a-f]{3}$/i.test(text) || /^#[0-9a-f]{6}$/i.test(text)) return text;
  const match = /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})(?:\s*[,\/]\s*(?:0|1|0?\.\d+))?\s*\)$/i.exec(text);
  if (!match) return null;
  if ([match[1], match[2], match[3]].some(value => Number(value) > 255)) return null;
  return text;
}

export function detectStatusBadge(raw: string): "pass" | "fail" | "warn" | "todo" | null {
  const match = /^\[(PASS|FAIL|WARN|TODO)\]$/i.exec(raw.trim());
  return match ? match[1]!.toLowerCase() as "pass" | "fail" | "warn" | "todo" : null;
}

function ChatInlineCodeNode({ node }: NodeComponentProps<MarkstreamInlineCodeNode>): React.JSX.Element {
  const code = node.code ?? "";
  const resolveTaskFiles = useContext(TaskFileScopeContext);
  if (resolveTaskFiles && looksLikeLocalFilePath(code)) return <LocalFileChip path={code.trim()} />;
  const status = detectStatusBadge(code);
  if (status) return <span className={`chat-status-badge is-${status}`}>{code.trim()}</span>;
  const color = detectInlineColor(code);
  if (color) return <span className="chat-inline-color-wrap"><span className="chat-inline-color" style={{ background: color }} aria-hidden="true" /><code className="inline-code">{code}</code></span>;
  return <code className="inline-code">{code}</code>;
}

// ---------- 任务列表（可勾选 + 轻动作条） ----------

type AnyMarkdownNode = Record<string, unknown>;

function nodeText(value: unknown): string {
  if (Array.isArray(value)) return value.map(nodeText).join("");
  if (!value || typeof value !== "object") return "";
  const node = value as AnyMarkdownNode;
  if (node.type === "checkbox_input" || node.type === "checkbox" || node.type === "label_open" || node.type === "label_close") return "";
  if (node.type === "text" && typeof node.content === "string") return node.content;
  if (node.type === "inline_code" && typeof node.code === "string") return node.code;
  if (node.type === "code_block" && typeof node.code === "string") return node.code;
  if (Array.isArray(node.children)) return nodeText(node.children);
  if (Array.isArray(node.items)) return nodeText(node.items);
  return "";
}

function findCheckbox(value: unknown): boolean | undefined {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findCheckbox(entry);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const node = value as AnyMarkdownNode;
  if (node.type === "checkbox_input" || node.type === "checkbox") return Boolean(node.checked);
  if (Array.isArray(node.children)) return findCheckbox(node.children);
  return undefined;
}

interface TaskListContextValue {
  checked: boolean;
  setChecked: (checked: boolean) => void;
}
const TaskListContext = createContext<TaskListContextValue | null>(null);
const taskListState = new Map<string, Record<number, boolean>>();

function saveTaskListState(key: string, state: Record<number, boolean>): void {
  if (taskListState.has(key)) taskListState.delete(key);
  taskListState.set(key, state);
  while (taskListState.size > 256) {
    const oldest = taskListState.keys().next();
    if (oldest.done) break;
    taskListState.delete(oldest.value);
  }
}

interface MarkstreamListNodeData {
  type: "list";
  ordered?: boolean;
  start?: number;
  items?: AnyMarkdownNode[];
  raw?: string;
}

interface TaskListItemInfo {
  item: AnyMarkdownNode;
  checked: boolean;
  checkboxIndex: number;
  label: string;
}

function initialTaskListState(infos: (TaskListItemInfo | null)[], key: string): Record<number, boolean> {
  const cached = taskListState.get(key);
  if (cached) return cached;
  const initial: Record<number, boolean> = {};
  for (const info of infos) if (info) initial[info.checkboxIndex] = info.checked;
  return initial;
}

function ChatListNode(props: NodeComponentProps<MarkstreamListNodeData>): React.JSX.Element {
  const reply = useContext(ReplyContentContext);
  const items = props.node.items ?? [];
  const infos = useMemo(() => {
    let checkboxIndex = 0;
    return items.map(item => {
      const checked = findCheckbox(item.children);
      if (checked === undefined) return null;
      const info: TaskListItemInfo = { item, checked, checkboxIndex, label: nodeText(item).trim() };
      checkboxIndex += 1;
      return info;
    });
  }, [items]);
  const isTask = infos.some(Boolean);
  const fingerprint = props.node.raw ?? items.map(item => typeof item.raw === "string" ? item.raw : nodeText(item)).join("\n");
  const listKey = `${reply?.taskId ?? "anon"}:${reply?.messageId ?? "anon"}:${fingerprint}`;
  const [state, setState] = useState<Record<number, boolean>>(() => isTask ? initialTaskListState(infos, listKey) : {});
  const [copied, setCopied] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (!isTask) return;
    setState(initialTaskListState(infos, listKey));
  }, [isTask, listKey]);
  useEffect(() => () => {
    if (timer.current !== undefined) window.clearTimeout(timer.current);
  }, []);

  if (!isTask) {
    const DefaultListNode = ListNode as unknown as (value: NodeComponentProps<MarkstreamListNodeData>) => React.JSX.Element;
    return <DefaultListNode {...props} />;
  }

  const selected = infos.flatMap(info => info && state[info.checkboxIndex] ? [info.label] : []);
  const total = infos.filter(Boolean).length;
  const toggle = (checkboxIndex: number, checked: boolean): void => {
    setState(previous => {
      const next = { ...previous, [checkboxIndex]: checked };
      saveTaskListState(listKey, next);
      return next;
    });
  };
  const copySelected = (): void => {
    if (!selected.length) return;
    void navigator.clipboard.writeText(selected.join("\n")).catch(() => undefined);
    setCopied(true);
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };
  const sendSelected = async (): Promise<void> => {
    if (!selected.length) return;
    setError("");
    const result = await sendCardPrompt(`按以下已选条目继续：\n${selected.map(label => `- ${label}`).join("\n")}`, {
      sourceKey: `task-list:${listKey}`,
      cooldownMs: 1500,
    });
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    setSent(true);
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setSent(false), 1500);
  };
  const Tag = props.node.ordered ? "ol" : "ul";
  return <div className="chat-task-list-wrap">
    <Tag className={`list-node chat-task-list${props.node.ordered ? " is-ordered" : ""}`} start={props.node.ordered ? props.node.start : undefined}>
      {items.map((item, index) => {
        const info = infos[index];
        const rendered = props.renderNode && props.ctx
          ? props.renderNode(item as never, `${String(props.indexKey ?? "list")}-${index}`, props.ctx)
          : <li>{info?.label ?? nodeText(item).trim()}</li>;
        return <TaskListContext.Provider key={index} value={info
          ? { checked: Boolean(state[info.checkboxIndex]), setChecked: checked => toggle(info.checkboxIndex, checked) }
          : null}>
          {rendered}
        </TaskListContext.Provider>;
      })}
    </Tag>
    {selected.length > 0 && <div className="chat-task-list-actions" role="group" aria-label="已选任务项操作">
      <span>已选 {selected.length}/{total}</span>
      <button type="button" className="chat-reading-button" onClick={copySelected}>{copied ? "已复制" : "复制已选"}</button>
      <button type="button" className="chat-reading-button" onClick={() => void sendSelected()}>{sent ? "已发送" : "按已选继续"}</button>
      {error && <span className="chat-task-list-error" role="alert">{error}</span>}
    </div>}
  </div>;
}

function ChatCheckboxNode({ node }: NodeComponentProps<{ type: "checkbox" | "checkbox_input"; checked?: boolean }>): React.JSX.Element {
  const context = useContext(TaskListContext);
  if (!context) return <span className="checkbox-node"><input type="checkbox" className="checkbox-input" checked={Boolean(node.checked)} disabled readOnly /></span>;
  return <input type="checkbox" className="chat-task-checkbox" checked={context.checked} onChange={event => context.setChecked(event.target.checked)} />;
}

// ---------- GFM 表格与块级公式 ----------

interface MarkstreamTableCellNode {
  type: "table_cell";
  align?: "left" | "center" | "right";
  children?: AnyMarkdownNode[];
}
interface MarkstreamTableRowNode { cells?: MarkstreamTableCellNode[] }
interface MarkstreamTableNodeData {
  type: "table";
  header?: { cells?: MarkstreamTableCellNode[] };
  rows?: MarkstreamTableRowNode[];
  loading?: boolean;
}

function ChatTableNode({ node, renderNode, ctx, indexKey }: NodeComponentProps<MarkstreamTableNodeData>): React.JSX.Element {
  const contentFor = (cell: MarkstreamTableCellNode, keyPrefix: string): ReactNode => {
    const children = cell.children ?? [];
    if (!renderNode || !ctx) return nodeText(children);
    return children.map((child, index) => (
      <Fragment key={`${keyPrefix}-${index}`}>{renderNode(child as never, `${keyPrefix}-${index}`, ctx)}</Fragment>
    ));
  };
  const headerCells = node.header?.cells ?? [];
  const headers: MarkdownTableCell[] = headerCells.map((cell, index) => ({
    raw: nodeText(cell.children).replace(/\s+/g, " ").trim(),
    align: cell.align,
    content: contentFor(cell, `${String(indexKey ?? "table")}-th-${index}`),
  }));
  const rows: MarkdownTableRow[] = (node.rows ?? []).map((row, rowIndex) => ({
    cells: (row.cells ?? []).map((cell, cellIndex) => ({
      raw: nodeText(cell.children).replace(/\s+/g, " ").trim(),
      align: cell.align,
      content: contentFor(cell, `${String(indexKey ?? "table")}-row-${rowIndex}-${cellIndex}`),
    })),
  }));
  return <ChatMarkdownTable headers={headers} rows={rows} loading={Boolean(node.loading)} />;
}

interface MarkstreamMathBlockNodeData {
  type: "math_block";
  content?: string;
  loading?: boolean;
}

function ChatMathBlockNode({ node }: NodeComponentProps<MarkstreamMathBlockNodeData>): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => {
    if (timer.current !== undefined) window.clearTimeout(timer.current);
  }, []);
  const latex = node.content ?? "";
  const copy = (): void => {
    if (!latex.trim()) return;
    void navigator.clipboard.writeText(latex).catch(() => undefined);
    setCopied(true);
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1500);
  };
  return <div className="chat-math-block">
    <button type="button" className="chat-math-copy" title="复制 LaTeX" onClick={copy}>
      {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
      <span>{copied ? "已复制" : "复制 LaTeX"}</span>
    </button>
    <div className="chat-math-scroll" tabIndex={0} role="region" aria-label="数学公式">
      <MathBlockNode node={node as never} />
    </div>
  </div>;
}

const MD_FENCE_LANGS = new Set(["markdown", "md", "gfm"]);

/** ```md 围栏 → Markdown 文档预览卡（预览/源码切换 + 复制）；深度防护防递归。 */
function ChatMdFenceCard({ code, depth }: { code: string; depth: number }): React.JSX.Element {
  const resolveTaskFiles = useContext(TaskFileScopeContext);
  const reply = useContext(ReplyContentContext);
  const [mode, setMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="md-fence-card">
      <div className="md-fence-toolbar">
        <span className="md-fence-label">Markdown 文档</span>
        <div className="md-fence-actions">
          <button type="button" className={`md-fence-btn ${mode === "preview" ? "active" : ""}`} onClick={() => setMode("preview")}>
            预览
          </button>
          <button type="button" className={`md-fence-btn ${mode === "source" ? "active" : ""}`} onClick={() => setMode("source")}>
            源码
          </button>
          <button type="button" className="md-fence-btn" title="复制 Markdown 源码" onClick={copy}>
            {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
            {copied ? "已复制" : "复制"}
          </button>
        </div>
      </div>
      {mode === "preview" ? (
        <div className="md-fence-preview">
          {depth >= 1 ? (
            <pre className="md-fence-source">{code}</pre>
          ) : (
            <ChatMarkdown
              text={code}
              streaming={false}
              variant="document"
              fenceDepth={depth + 1} resolveTaskFiles={resolveTaskFiles}
              messageId={reply?.messageId} taskId={reply?.taskId}
            />
          )}
        </div>
      ) : (
        <pre className="md-fence-source">{code}</pre>
      )}
    </div>
  );
}

function replyBlockId(language: string, code: string): string {
  let hash = 2166136261;
  for (let index = 0; index < code.length; index += 1) {
    hash ^= code.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${language}:${(hash >>> 0).toString(36)}`;
}

function ChatCodeBlockNode(props: NodeComponentProps<MarkstreamCodeBlockNode>): React.JSX.Element | null {
  const reply = useContext(ReplyContentContext);
  const language = props.node.language?.trim();
  if (reply && language && (
    language === REPLY_TABLE_FENCE ||
    language === REPLY_CHART_FENCE ||
    language === REPLY_ACTIONS_FENCE ||
    language === REPLY_METRICS_FENCE ||
    language === REPLY_COMPARE_FENCE
  )) {
    if (props.node.loading && reply.streaming) return null;
    const block = parseReplyBlock(language, props.node.code ?? "");
    if (!block) return null;
    if (block.kind === "table") return <ChatReplyTable data={block.data} />;
    if (block.kind === "chart") return <ChatReplyChart data={block.data} />;
    if (block.kind === "actions") return <ChatReplyActions data={block.data}
      blockId={`${reply?.taskId ?? ""}:${reply?.messageId ?? ""}:${String(props.indexKey ?? "")}:${replyBlockId(language, props.node.code ?? "")}`} />;
    if (block.kind === "metrics") return <ChatReplyMetrics data={block.data} />;
    return <ChatReplyCompare data={block.data} />;
  }
  if (language === "mermaid") return <Suspense fallback={<pre className="md-fence-source">{props.node.code}</pre>}>
    <ChatMermaid code={props.node.code ?? ""} loading={props.node.loading} />
  </Suspense>;
  return <ChatOrdinaryCodeBlockNode {...props} />;
}

function ChatOrdinaryCodeBlockNode({ node }: NodeComponentProps<MarkstreamCodeBlockNode>): React.JSX.Element {
  const fenceDepth = useContext(FenceDepthContext);
  const isStreaming = node.loading === true;
  const parsedLang = (node.language ?? "").toLowerCase().trim();
  const diffNode = node.diff === true;
  const lang = diffNode ? "diff" : parsedLang;
  const sourceCode = diffNode && typeof node.raw === "string" ? node.raw.replace(/\r?\n$/, "") : node.code;
  const isMdFence = MD_FENCE_LANGS.has(lang);
  const isSvgFence = isSvgFenceLanguage(lang);
  const isCsv = isCsvLanguage(lang);
  const isDiff = isDiffLanguage(lang);
  const isLog = isLogLanguage(lang);
  const isJsonTree = jsonTreeAvailable(sourceCode, lang, isStreaming);

  // hooks 必须无条件先跑完。流式 ```` → ````md 时同一实例会换分支；
  // 提前 return 再 useState 会触发 "Rendered more/fewer hooks" → 整树卸掉灰屏。
  const [highlighted, setHighlighted] = useState<string | null>(null);
  // 流式和长代码不高亮；rAF 仍在主线程，不能把不限长的同步 hljs 工作推迟到下一帧。
  useEffect(() => {
    if (isMdFence || isSvgFence || isCsv || isDiff || isLog || isStreaming || sourceCode.length > 4_000) {
      setHighlighted(null);
      return;
    }
    let cancelled = false;
    const raf = requestAnimationFrame(() => {
      void loadHljs().then((module) => {
        if (cancelled) return;
        try {
          const known = lang && module.getLanguage(lang);
          const out = known ? module.highlight(sourceCode, { language: lang }).value : module.highlightAuto(sourceCode).value;
          setHighlighted(out);
        } catch {
          setHighlighted(null);
        }
      }).catch(() => undefined);
    });
    return () => { cancelled = true; cancelAnimationFrame(raf); };
  }, [sourceCode, lang, isStreaming, isMdFence, isSvgFence, isCsv, isDiff, isLog]);

  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [reading, setReading] = useState(false);
  const [jsonTreeView, setJsonTreeView] = useState(false);
  const copy = (): void => {
    void navigator.clipboard.writeText(sourceCode);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  if (isMdFence) {
    return <ChatMdFenceCard code={sourceCode} depth={fenceDepth} />;
  }
  if (isSvgFence) {
    return <SvgFencePreview code={node.code} />;
  }
  if (!isStreaming && isCsv) {
    return <ChatMarkdownCsvBlock code={sourceCode} lang={lang} />;
  }

  const displayCode = highlighted
    ? <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} />
    : <code>{sourceCode}</code>;
  const longCode = !isStreaming && (sourceCode.length > 500 || sourceCode.split("\n").some(line => line.length > 72));
  const colored = !isStreaming && (isDiff || isLog);
  return (
    <div className={`md-pre${wrapped ? " chat-code-wrap" : ""}`}>
      {lang && <span className="md-pre-lang">{lang}</span>}
      {(longCode || isJsonTree) && <div className="chat-code-actions">
        {isJsonTree && <button type="button" className="chat-reading-button" onClick={() => setJsonTreeView(value => !value)} aria-pressed={jsonTreeView}>{jsonTreeView ? "源码" : "树视图"}</button>}
        {longCode && <>
          <button type="button" className="chat-reading-button" onClick={() => setWrapped(value => !value)} aria-pressed={wrapped}>换行</button>
          <button type="button" className="chat-reading-button" onClick={() => setReading(true)}>查看完整代码</button>
        </>}
      </div>}
      <button className="md-pre-copy" title="复制代码" onClick={copy} type="button">
        {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
      </button>
      {colored
        ? <ChatMarkdownColoredCode code={sourceCode} lang={lang} />
        : jsonTreeView && isJsonTree
          ? <ChatMarkdownJsonTree code={sourceCode} />
          : <pre className={highlighted ? "hljs" : undefined}>{displayCode}</pre>}
      {reading && <Suspense fallback={null}><ChatReadingDialog title={lang ? `${lang} 代码` : "完整代码"} onClose={() => setReading(false)}
        actions={<><button type="button" className="chat-reading-button" onClick={() => setWrapped(value => !value)} aria-pressed={wrapped}>换行</button>
          <button type="button" className="chat-reading-button" onClick={copy}>{copied ? "已复制" : "复制代码"}</button></>}>
        <pre className={wrapped ? "chat-code-wrap" : undefined}>{displayCode}</pre>
      </ChatReadingDialog></Suspense>}
    </div>
  );
}

/** Keep the source readable for diagram languages with no chat renderer. */
function ChatDiagramFallbackNode({
  node,
  label,
}: NodeComponentProps<Record<string, unknown>> & { label: string }): React.JSX.Element {
  const code = typeof node.code === "string" ? node.code : "";
  return (
    <div className="md-pre">
      <span className="md-pre-lang">{label}</span>
      <pre>
        <code>{code}</code>
      </pre>
    </div>
  );
}

const alertLabels = { NOTE: "说明", TIP: "提示", IMPORTANT: "重要", WARNING: "注意", CAUTION: "警告" } as const;

function ChatQuoteNode(props: Parameters<typeof BlockquoteNode>[0]) {
  const [paragraph, ...remaining] = props.node.children ?? [];
  const nodes = paragraph?.type === "paragraph" && Array.isArray(paragraph.children) ? paragraph.children : [];
  const [first, ...rest] = nodes;
  const text = first?.type === "text" && typeof first.content === "string" ? first.content : "";
  const alert = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\n|$)/.exec(text);
  if (!alert) return <BlockquoteNode {...props} />;
  const kind = alert[1] as keyof typeof alertLabels;
  const content = text.slice(alert[0].length);
  const children = [...(content ? [{ ...first, content, raw: content }] : []), ...rest];
  const body = [...(children.length ? [{ ...paragraph, children }] : []), ...remaining];
  if (!body.length) return <BlockquoteNode {...props} />;
  return <ChatCalloutFrame title={alertLabels[kind]} variant={kind === "NOTE" || kind === "TIP" ? "info" : "warning"}>
    <div className="chat-alert-body"><BlockquoteNode {...props} node={{ ...props.node, children: body }} /></div>
  </ChatCalloutFrame>;
}

// ---------- 主组件 ----------

/**
 * ```md 围栏预览卡递归深度（模块级 context，避免 streamingComponents 闭包组件每次渲染新建引用）。
 */
const FenceDepthContext = createContext(0);

/**
 * markstream 0.0.55 的内建 code_block 只从 customId 对应的组件表取覆盖项，
 * streamingComponents 仅处理 parser-backed 自定义标签。用独立 customId 注册，
 * 避免影响右侧文档预览等其他 Markdown renderer。
 */
export const CHAT_MARKSTREAM_CUSTOM_ID = "mybuddy-chat";
const CHAT_CUSTOM_COMPONENTS = {
  link: ChatLinkNode,
  image: ({ node }: NodeComponentProps<{ type: "image"; src: string; alt?: string; title?: string | null; loading?: boolean }>) => (
    <ChatImage source={node.src} alt={node.alt} title={node.title ?? undefined} loading={node.loading} />
  ),
  inline_code: ChatInlineCodeNode,
  blockquote: ChatQuoteNode,
  code_block: ChatCodeBlockNode,
  table: ChatTableNode,
  list: ChatListNode,
  checkbox_input: ChatCheckboxNode,
  checkbox: ChatCheckboxNode,
  math_block: ChatMathBlockNode,
  d2: (props: NodeComponentProps<Record<string, unknown>>) => <ChatDiagramFallbackNode {...props} label="d2" />,
  infographic: (props: NodeComponentProps<Record<string, unknown>>) => (
    <ChatDiagramFallbackNode {...props} label="infographic" />
  ),
} as const;
setCustomComponents(CHAT_MARKSTREAM_CUSTOM_ID, CHAT_CUSTOM_COMPONENTS);

/**
 * 行内数学兼容：markstream parser 认 `\\(...\\)`（字面双反斜杠）但不认
 * 模型惯用的 `$...$`（remark-math 语义）。把围栏外的成对 `$...$`（同行、内容
 * 无 `$`、非 `$$`）转为 `\\(...\\)`——与现有 remark-math 启发式一致；
 * 代码围栏内不处理（原样保留）。未闭合 `$` 保持原文（流式中先按文本显示）。
 */
export function convertDollarMath(source: string): string {
  if (!source.includes("$")) return source;
  const parts: string[] = [];
  let cursor = 0;
  let proseStart = 0;
  let fenceStart = -1;
  let fence: { char: "`" | "~"; length: number } | null = null;

  while (cursor < source.length) {
    const newline = source.indexOf("\n", cursor);
    const lineEnd = newline === -1 ? source.length : newline + 1;
    const line = source.slice(cursor, newline === -1 ? source.length : newline).replace(/\r$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);

    if (!fence && marker) {
      parts.push(convertInlineDollarOutsideCode(source.slice(proseStart, cursor)));
      fence = {
        char: marker[1]![0] as "`" | "~",
        length: marker[1]!.length,
      };
      fenceStart = cursor;
    } else if (fence && marker) {
      const run = marker[1]!;
      const closesFence =
        run[0] === fence.char && run.length >= fence.length && marker[2]!.trim().length === 0;
      if (closesFence) {
        parts.push(source.slice(fenceStart, lineEnd));
        fence = null;
        fenceStart = -1;
        proseStart = lineEnd;
      }
    }

    cursor = lineEnd;
  }

  if (fence && fenceStart >= 0) parts.push(source.slice(fenceStart));
  else parts.push(convertInlineDollarOutsideCode(source.slice(proseStart)));
  return parts.join("");
}

/** 只转换普通 Markdown 文本；成对或流式未闭合的反引号 code span 原样保留。 */
function convertInlineDollarOutsideCode(text: string): string {
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const open = text.indexOf("`", cursor);
    if (open === -1) {
      parts.push(convertInlineDollar(text.slice(cursor)));
      break;
    }
    parts.push(convertInlineDollar(text.slice(cursor, open)));
    let openEnd = open + 1;
    while (text[openEnd] === "`") openEnd += 1;
    const runLength = openEnd - open;
    let search = openEnd;
    let closeEnd = -1;
    while (search < text.length) {
      const candidate = text.indexOf("`", search);
      if (candidate === -1) break;
      let candidateEnd = candidate + 1;
      while (text[candidateEnd] === "`") candidateEnd += 1;
      if (candidateEnd - candidate === runLength) {
        closeEnd = candidateEnd;
        break;
      }
      search = candidateEnd;
    }
    if (closeEnd === -1) {
      parts.push(text.slice(open));
      break;
    }
    parts.push(text.slice(open, closeEnd));
    cursor = closeEnd;
  }
  return parts.join("");
}

function convertInlineDollar(text: string): string {
  // 启发式（与 remark-math 对齐但保护价格/普通文本）：
  // - 内容含 TeX 特征（\ ^ _ { } 等）→ 数学；
  // - 或短内容（≤4 字符纯字母数字，如 $x$）→ 数学；
  // - 其余（如 "$5 和 $6"）保持原文，避免破坏价格。
  return text.replace(/(^|[^\\$])\$([^$\n]+?)\$(?!\$)/g, (full, pre: string, inner: string) => {
    const tex = /[\\^_{}]/.test(inner);
    const short = inner.length <= 4 && /^[A-Za-z0-9]+$/.test(inner);
    if (!tex && !short) return full;
    return `${pre}\\(${inner}\\)`;
  });
}

/**
 * Some providers/messages arrive with TeX delimiters over-escaped as two literal backslashes
 * (`\\(...\\)` / `\\[...\\]`). stream-markdown-parser parses the standard one-backslash form
 * (`\(...\)` / `\[...\]`); the over-escaped form is treated as plain Markdown text, leaving
 * commands such as `\text`, `\mu`, `\approx`, `\circ` visible to the user.
 *
 * Collapse only complete over-escaped delimiter pairs and only outside fenced/inline code.
 * Standard delimiters and incomplete streaming pairs are left untouched.
 */
export function normalizeTexMathDelimiters(source: string): string {
  if (!source.includes("\\\\(") && !source.includes("\\\\[")) return source;

  const transform = (text: string): string => text
    .replace(/(?<!\\)\\\\\(([\s\S]*?)(?<!\\)\\\\\)/g, (_full, inner: string) => `\\(${inner}\\)`)
    .replace(/(?<!\\)\\\\\[([\s\S]*?)(?<!\\)\\\\\]/g, (_full, inner: string) => `\\[${inner}\\]`);

  const transformOutsideInlineCode = (text: string): string => {
    const parts: string[] = [];
    let cursor = 0;
    while (cursor < text.length) {
      const open = text.indexOf("`", cursor);
      if (open === -1) {
        parts.push(transform(text.slice(cursor)));
        break;
      }
      parts.push(transform(text.slice(cursor, open)));
      let openEnd = open + 1;
      while (text[openEnd] === "`") openEnd += 1;
      const runLength = openEnd - open;
      let search = openEnd;
      let closeEnd = -1;
      while (search < text.length) {
        const candidate = text.indexOf("`", search);
        if (candidate === -1) break;
        let candidateEnd = candidate + 1;
        while (text[candidateEnd] === "`") candidateEnd += 1;
        if (candidateEnd - candidate === runLength) {
          closeEnd = candidateEnd;
          break;
        }
        search = candidateEnd;
      }
      if (closeEnd === -1) {
        parts.push(text.slice(open));
        break;
      }
      parts.push(text.slice(open, closeEnd));
      cursor = closeEnd;
    }
    return parts.join("");
  };

  const parts: string[] = [];
  let cursor = 0;
  let proseStart = 0;
  let fenceStart = -1;
  let fence: { char: "`" | "~"; length: number } | null = null;
  while (cursor < source.length) {
    const newline = source.indexOf("\n", cursor);
    const lineEnd = newline === -1 ? source.length : newline + 1;
    const line = source.slice(cursor, newline === -1 ? source.length : newline).replace(/\r$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!fence && marker) {
      parts.push(transformOutsideInlineCode(source.slice(proseStart, cursor)));
      fence = { char: marker[1]![0] as "`" | "~", length: marker[1]!.length };
      fenceStart = cursor;
    } else if (fence && marker) {
      const run = marker[1]!;
      const closesFence = run[0] === fence.char && run.length >= fence.length && marker[2]!.trim().length === 0;
      if (closesFence) {
        parts.push(source.slice(fenceStart, lineEnd));
        fence = null;
        fenceStart = -1;
        proseStart = lineEnd;
      }
    }
    cursor = lineEnd;
  }
  if (fence && fenceStart >= 0) parts.push(source.slice(fenceStart));
  else parts.push(transformOutsideInlineCode(source.slice(proseStart)));
  return parts.join("");
}

export interface ChatMarkdownProps {
  text: string;
  streaming: boolean;
  variant?: "chat" | "document";
  /** ```md 围栏预览卡递归深度防护（内部预览渲染使用） */
  fenceDepth?: number;
  /** False for Bot conversations, which must not borrow the selected ordinary Task. */
  resolveTaskFiles?: boolean;
  replySources?: ReplySources;
  messageId?: string;
  taskId?: string;
}

const MarkdownSurface = memo(function MarkdownSurface({ content, final, isDark }: {
  content: string; final: boolean; isDark: boolean;
}) {
  return <MarkdownRender
    content={content}
    final={final}
    htmlPolicy="safe"
    renderCodeBlocksAsPre
    batchRendering={false}
    typewriter={false}
    fade={false}
    deferNodesUntilVisible={false}
    maxLiveNodes={0}
    viewportPriority={false}
    smoothStreaming={false}
    isDark={isDark}
    customId={CHAT_MARKSTREAM_CUSTOM_ID}
  />;
}, (prev, next) => prev.content === next.content && prev.final === next.final && prev.isDark === next.isDark);

function ChatMarkdown({
  text,
  streaming,
  variant = "chat",
  fenceDepth = 0,
  resolveTaskFiles = true,
  replySources,
  messageId,
  taskId,
}: ChatMarkdownProps): React.JSX.Element {
  const theme = useAppStore((s) => s.theme);
  const content = useMemo(
    () => normalizeStandaloneSvgBlocks(convertDollarMath(normalizeTexMathDelimiters(text))),
    [text],
  );
  // markstream includes `final` in the render-context identity. Flipping final=false -> true at
  // assistant_end therefore invalidates every rendered Markdown node at once, which is visible as
  // a one-frame flash on long replies. A renderer that has participated in a live stream keeps
  // streaming parse mode for the rest of that mounted lifetime. Settled/history mounts still start
  // with final=true, so reopening or remounting a completed message gets normal final parsing.
  const everStreamedRef = useRef(streaming);
  if (streaming) everStreamedRef.current = true;
  const markstreamFinal = !streaming && !everStreamedRef.current;
  // Once a live stream crosses the split threshold, keep the split block structure for the
  // rest of this mounted lifetime so assistant_end does not collapse N MarkdownSurface
  // wrappers back into 1 and jump the scroll height.
  const everSplitRef = useRef(false);
  if (streaming && content.length > 2_000) everSplitRef.current = true;
  const useSplitBlocks = (streaming || everSplitRef.current) && content.length > 2_000;
  const parts = useMemo(
    () => useSplitBlocks ? splitMarkdownStreamBlocks(content) : [content],
    [content, useSplitBlocks],
  );
  const replyContext = useMemo(
    () => ({ sources: replySources, streaming, messageId, taskId }),
    [replySources, streaming, messageId, taskId],
  );

  return (
    <div className={`md ${variant === "document" ? "md-doc" : "md-chat"}`}>
      <ReplyContentContext.Provider value={replyContext}>
      <TaskFileScopeContext.Provider value={resolveTaskFiles}><FenceDepthContext.Provider value={fenceDepth}>
        {parts.map((part, index) => <MarkdownSurface key={index} content={part}
          final={markstreamFinal} isDark={theme === "dark"} />)}
      </FenceDepthContext.Provider></TaskFileScopeContext.Provider>
      </ReplyContentContext.Provider>
    </div>
  );
}

export default memo(ChatMarkdown);
