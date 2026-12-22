import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ReplyChart, ReplyChartMulti, ReplyChartSingle } from "@shared/chat-reply-content";
import { ChatReplyChart } from "./ChatReplyContent";
import "./ChatReplyContent.css";

export interface MarkdownTableCell {
  raw: string;
  align?: "left" | "center" | "right";
  content: ReactNode;
}

export interface MarkdownTableRow {
  cells: MarkdownTableCell[];
}

export interface ChatMarkdownTableProps {
  title?: string;
  headers: MarkdownTableCell[];
  rows: MarkdownTableRow[];
  loading?: boolean;
}

const NUMERIC_UNITS = new Set([
  "%", "ms", "s", "KB", "MB", "GB", "kg", "g", "m", "km",
  "件", "次", "元", "万", "亿", "天", "小时", "分", "秒", "条", "人",
]);

/** 解析数值单元格：支持货币前缀、千分位逗号与常见单位后缀；混合文本返回 null。 */
export function parseNumericCell(raw: string): { value: number; unit?: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || /^[—–-]$/.test(trimmed) || /^(?:n\/?a|null|nan)$/i.test(trimmed)) return null;
  let text = trimmed.replace(/^[¥$￥]\s*/, "").replace(/,/g, "");
  if (/^\(.*\)$/.test(text)) text = `-${text.slice(1, -1)}`;
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*([^\d\s].*)?$/.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const suffix = (match[2] ?? "").trim();
  if (suffix && !NUMERIC_UNITS.has(suffix)) return null;
  return suffix ? { value, unit: suffix } : { value };
}

/** 带引号逗号、引号内换行与转义引号的 CSV/TSV 解析；忽略空行。 */
export function parseCsvRows(text: string, delimiter = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let cursor = 0;
  const pushRow = (): void => {
    row.push(cell);
    cell = "";
    if (row.length > 1 || row.some(value => value.trim() !== "")) rows.push(row);
    row = [];
  };
  while (cursor < text.length) {
    const char = text[cursor]!;
    if (inQuotes) {
      if (char === '"') {
        if (text[cursor + 1] === '"') {
          cell += '"';
          cursor += 2;
          continue;
        }
        inQuotes = false;
        cursor += 1;
        continue;
      }
      cell += char;
      cursor += 1;
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      cursor += 1;
      continue;
    }
    if (char === delimiter) {
      row.push(cell);
      cell = "";
      cursor += 1;
      continue;
    }
    if (char === "\r" || char === "\n") {
      if (char === "\r" && text[cursor + 1] === "\n") cursor += 1;
      cursor += 1;
      pushRow();
      continue;
    }
    cell += char;
    cursor += 1;
  }
  if (cell.length > 0 || row.length > 0) pushRow();
  return rows;
}

interface NumericColumnInfo {
  unit?: string;
}

export function detectNumericColumns(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
): (NumericColumnInfo | null)[] {
  const isMissing = (raw: string): boolean => {
    const text = raw.trim();
    return !text || /^[—–-]$/.test(text) || /^(?:n\/?a|null|nan)$/i.test(text);
  };
  return headers.map((_, column) => {
    const nonEmpty = rows.map(row => (row[column] ?? "").trim()).filter(value => !isMissing(value));
    if (!nonEmpty.length) return null;
    const parsed = nonEmpty.map(parseNumericCell).filter((entry): entry is { value: number; unit?: string } => Boolean(entry));
    if (parsed.length / nonEmpty.length < 0.8) return null;
    const units = new Set(parsed.map(entry => entry.unit).filter((unit): unit is string => Boolean(unit)));
    if (units.size > 1) return null;
    const unit = units.size === 1 ? [...units][0] : undefined;
    return unit ? { unit } : {};
  });
}

/** 将「首列文本标签 + 1–4 个数值列」的表格转换为既有 ChatReplyChart 数据；不满足条件返回 undefined。 */
export function tableToReplyChart(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  title?: string,
): ReplyChart | undefined {
  const cleanHeaders = headers.map(header => header.trim());
  const cleanRows = rows
    .map(row => row.map(cell => (cell ?? "").trim()))
    .filter(row => row.some(cell => cell !== ""));
  if (cleanHeaders.length < 2 || cleanRows.length < 2 || cleanRows.length > 30) return undefined;
  const numeric = detectNumericColumns(cleanHeaders, cleanRows);
  if (numeric[0] !== null) return undefined;
  const numericColumns = numeric
    .map((info, index) => info && index > 0 ? index : -1)
    .filter(index => index > 0);
  if (numericColumns.length < 1 || numericColumns.length > 4) return undefined;

  const labels = cleanRows.map((row, index) => (row[0] || `第 ${index + 1} 行`).slice(0, 120));
  const unit = (() => {
    const units = new Set(numericColumns
      .map(index => numeric[index]?.unit)
      .filter((value): value is string => Boolean(value)));
    return units.size === 1 ? [...units][0] : "值";
  })();
  const chartTitle = (title?.trim() || "表格数据").slice(0, 120);
  const columnValues = (column: number) => cleanRows.map(row => parseNumericCell(row[column] ?? "")?.value ?? null);

  if (numericColumns.length === 1) {
    const values = columnValues(numericColumns[0]!);
    if (values.filter(value => value !== null).length < 2) return undefined;
    const data: ReplyChartSingle = {
      title: chartTitle,
      type: "bar",
      unit: unit.slice(0, 32),
      points: labels.map((label, index) => ({ label, value: values[index] ?? null })),
    };
    return data;
  }

  const series = numericColumns.map((column, index) => ({
    name: (cleanHeaders[column] || `系列 ${index + 1}`).slice(0, 40),
    values: columnValues(column),
  }));
  if (series.some(entry => !entry.values.some(value => value !== null))) return undefined;
  const data: ReplyChartMulti = {
    title: chartTitle,
    type: "bar",
    unit: unit.slice(0, 32),
    labels,
    series,
  };
  return data;
}

const collator = new Intl.Collator(undefined, { numeric: true });

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function markdownCell(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
}

function toCsv(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  return [headers, ...rows].map(row => row.map(value => csvCell(value ?? "")).join(",")).join("\n");
}

function toMarkdown(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (values: readonly string[]) => `| ${values.map(value => markdownCell(value ?? "")).join(" | ")} |`;
  return [line(headers), line(headers.map(() => "---")), ...rows.map(line)].join("\n");
}

export function ChatMarkdownTable({ title, headers, rows, loading = false }: ChatMarkdownTableProps): React.JSX.Element {
  const [sort, setSort] = useState<{ column: number; descending: boolean } | null>(null);
  const [filter, setFilter] = useState("");
  const [diffOnly, setDiffOnly] = useState(false);
  const [chartView, setChartView] = useState(false);
  const [copied, setCopied] = useState<"csv" | "md" | null>(null);
  const copyTimer = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current);
  }, []);

  const headerRaws = useMemo(() => headers.map(header => header.raw.trim()), [headers]);
  const rowRaws = useMemo(() => rows.map(row => row.cells.map(cell => cell.raw.trim())), [rows]);
  const numeric = useMemo(() => detectNumericColumns(headerRaws, rowRaws), [headerRaws, rowRaws]);
  const chart = useMemo(() => tableToReplyChart(headerRaws, rowRaws, title), [headerRaws, rowRaws, title]);
  const canDiff = headers.length >= 2 && headers.length <= 4;
  const canFilter = rows.length >= 8;

  const visibleRows = useMemo(() => {
    let indexed = rows.map((row, index) => ({ row, index, raw: rowRaws[index] ?? [] }));
    if (canFilter && filter.trim()) {
      const needle = filter.trim().toLowerCase();
      indexed = indexed.filter(item => item.raw.some(value => value.toLowerCase().includes(needle)));
    }
    if (canDiff && diffOnly) {
      indexed = indexed.filter(item => new Set(item.raw.map(value => value.trim())).size > 1);
    }
    if (sort) {
      indexed = [...indexed].sort((left, right) => {
        const leftRaw = left.raw[sort.column] ?? "";
        const rightRaw = right.raw[sort.column] ?? "";
        const numericColumn = Boolean(numeric[sort.column]);
        const leftValue = numericColumn ? parseNumericCell(leftRaw)?.value : undefined;
        const rightValue = numericColumn ? parseNumericCell(rightRaw)?.value : undefined;
        let order: number;
        if (numericColumn) {
          if (leftValue === undefined && rightValue === undefined) order = 0;
          else if (leftValue === undefined) order = 1;
          else if (rightValue === undefined) order = -1;
          else order = leftValue - rightValue;
        } else {
          order = collator.compare(leftRaw, rightRaw);
        }
        return (sort.descending ? -order : order) || left.index - right.index;
      });
    }
    return indexed;
  }, [rows, rowRaws, numeric, sort, canFilter, filter, canDiff, diffOnly]);

  if (loading) {
    return <div className="chat-md-table-wrap is-loading">
      <div className="chat-md-table-scroll">
        <table className="chat-md-table">
          <thead><tr>{headers.map((header, index) => <th key={index} scope="col">{header.raw || "—"}</th>)}</tr></thead>
          <tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.cells.map((cell, cellIndex) => <td key={cellIndex}>{cell.content}</td>)}</tr>)}</tbody>
        </table>
      </div>
    </div>;
  }

  const toggleSort = (column: number): void => {
    setSort(previous => previous?.column === column
      ? { column, descending: !previous.descending }
      : { column, descending: false });
  };

  const copy = (kind: "csv" | "md"): void => {
    const text = kind === "csv" ? toCsv(headerRaws, rowRaws) : toMarkdown(headerRaws, rowRaws);
    void navigator.clipboard.writeText(text).catch(() => undefined);
    setCopied(kind);
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(null), 1500);
  };

  return <div className="chat-md-table-wrap">
    <div className="chat-md-table-toolbar">
      <span className="chat-md-table-title">{title?.trim() || "表格"}</span>
      <div className="chat-md-table-actions">
        {canFilter && <input
          className="chat-md-table-filter"
          type="search"
          aria-label="筛选表格行"
          placeholder="筛选行…"
          value={filter}
          onChange={event => setFilter(event.target.value)}
        />}
        {canDiff && <button type="button" className="chat-reading-button" aria-pressed={diffOnly} onClick={() => setDiffOnly(value => !value)}>仅看差异</button>}
        {chart && <button type="button" className="chat-reading-button" aria-pressed={chartView} onClick={() => setChartView(value => !value)}>{chartView ? "表格" : "图表"}</button>}
        <button type="button" className="chat-reading-button" onClick={() => copy("csv")}>{copied === "csv" ? "已复制 CSV" : "复制 CSV"}</button>
        <button type="button" className="chat-reading-button" onClick={() => copy("md")}>{copied === "md" ? "已复制 Markdown" : "复制 Markdown"}</button>
      </div>
    </div>
    {chartView && chart
      ? <div className="chat-md-table-chart"><ChatReplyChart data={chart} /></div>
      : <div className="chat-md-table-scroll" tabIndex={0} role="region" aria-label={title?.trim() || "表格"}>
        <table className="chat-md-table">
          <thead><tr>{headers.map((header, column) => {
            const direction = sort?.column === column ? (sort.descending ? "descending" : "ascending") : undefined;
            return <th key={column} scope="col" aria-sort={direction} className={numeric[column] ? "is-numeric" : undefined}>
              <button type="button" onClick={() => toggleSort(column)}>
                {header.raw || "—"}
                <span aria-hidden="true">{direction === "ascending" ? "↑" : direction === "descending" ? "↓" : "↕"}</span>
              </button>
            </th>;
          })}</tr></thead>
          <tbody>
            {visibleRows.length === 0
              ? <tr><td className="chat-md-table-empty" colSpan={Math.max(1, headers.length)}>没有匹配的行</td></tr>
              : visibleRows.map(item => <tr key={item.index}>{item.row.cells.map((cell, column) => (
                <td key={column} data-align={cell.align} className={numeric[column] ? "chat-md-table-num" : undefined}>
                  {cell.content}
                </td>
              ))}</tr>)}
          </tbody>
        </table>
      </div>}
  </div>;
}
