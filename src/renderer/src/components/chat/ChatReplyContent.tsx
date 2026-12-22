import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type {
  ReplyActions,
  ReplyChart,
  ReplyCitation,
  ReplyCompare,
  ReplyMetrics,
  ReplyTable,
} from "@shared/chat-reply-content";
import { useAppStore } from "@/store/appStore";
import { sendCardPrompt } from "@/lib/sendCardPrompt";
import "./ChatReplyContent.css";

const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 21 });
const collator = new Intl.Collator(undefined, { numeric: true });

export function ChatReplyTable({ data }: { data: ReplyTable }) {
  const [sort, setSort] = useState<{ column: number; descending: boolean }>();
  const rows = data.rows.map((cells, index) => ({ cells, index }));
  if (sort) rows.sort((a, b) => {
    const left = a.cells[sort.column];
    const right = b.cells[sort.column];
    if (left === null || right === null) return Number(left === null) - Number(right === null);
    const order = typeof left === "number" && typeof right === "number" ? left - right : collator.compare(String(left), String(right));
    return sort.descending ? -order : order;
  });
  return (
    <div className="chat-reply-surface chat-reply-table" tabIndex={0} role="region" aria-label={data.title}>
      <table>
        <caption>{data.title}</caption>
        <thead><tr>{data.columns.map((column, index) => {
          const direction = sort?.column === index ? sort.descending ? "descending" : "ascending" : undefined;
          return <th key={index} scope="col" aria-sort={direction}>
            <button type="button" onClick={() => setSort({ column: index, descending: direction === "ascending" })}>
              {column.label}{column.type === "number" && column.unit ? ` (${column.unit})` : ""}
              <span aria-hidden="true">{direction === "ascending" ? "↑" : direction === "descending" ? "↓" : "↕"}</span>
            </button>
          </th>;
        })}</tr></thead>
        <tbody>{rows.map(row => <tr key={row.index}>{row.cells.map((cell, index) => (
          <td key={index} className={data.columns[index].type === "number" ? "chat-reply-number" : undefined}>
            {typeof cell === "number" ? format.format(cell) : cell ?? "—"}
          </td>
        ))}</tr>)}</tbody>
      </table>
    </div>
  );
}

const axisFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4, notation: "compact" });

interface NormalizedChartSeries {
  name: string;
  values: (number | null)[];
}

function normalizeChart(data: ReplyChart): { labels: string[]; series: NormalizedChartSeries[] } {
  if ("series" in data) return { labels: data.labels, series: data.series };
  return {
    labels: data.points.map(point => point.label),
    series: [{ name: data.title, values: data.points.map(point => point.value) }],
  };
}

const seriesColor = (index: number) => `var(--chart-series-${index + 1})`;

export function ChatReplyChart({ data }: { data: ReplyChart }) {
  const [selected, setSelected] = useState<number>();
  const [hidden, setHidden] = useState<Set<number>>(() => new Set());
  const [viewportWidth, setViewportWidth] = useState(0);
  const viewport = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const measure = () => setViewportWidth(element.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const { labels, series } = normalizeChart(data);
  const visibleIndices = series.map((_, index) => index).filter(index => !hidden.has(index));
  const multi = series.length > 1;
  const visibleValues = visibleIndices.flatMap(index =>
    series[index].values.filter((value): value is number => value !== null));
  let min = visibleValues.length ? Math.min(...visibleValues) : 0;
  let max = visibleValues.length ? Math.max(...visibleValues) : 1;
  const bars = data.type === "bar";
  if (bars || min === max) {
    min = Math.min(min, 0);
    max = Math.max(max, 0);
  }
  if (max === min) max = min + 1;
  const width = Math.max(viewportWidth, 360, 90 + labels.length * 46);
  const left = 66, right = width - 14, top = 14, bottom = 148;
  const step = (right - left) / labels.length;
  const x = (index: number) => left + step * (index + 0.5);
  const y = (value: number) => bottom - (bottom - top) * ((value - min) / (max - min));
  const zero = bars ? y(0) : bottom;
  const labelEvery = Math.max(1, Math.ceil(labels.length / 8));
  const labelLength = Math.max(4, Math.floor(step / 8));
  const visibleCount = Math.max(1, visibleIndices.length);
  const groupWidth = Math.min(step * 0.7, visibleCount * 22);
  const barWidth = Math.max(2, groupWidth / visibleCount);

  const toggleSeries = (index: number): void => {
    setHidden(prev => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else {
        if (series.length - next.size <= 1) return prev;
        next.add(index);
      }
      return next;
    });
  };

  const summaryFor = (index: number): string => {
    const label = labels[index] ?? "";
    if (!multi) {
      const value = series[0]?.values[index];
      return `${label} · ${value === null || value === undefined ? "缺失" : `${format.format(value)} ${data.unit}`}`;
    }
    const parts = visibleIndices.map(seriesIndex => {
      const value = series[seriesIndex].values[index];
      return `${series[seriesIndex].name} ${value === null || value === undefined ? "缺失" : `${format.format(value)} ${data.unit}`}`;
    });
    if (visibleIndices.length === 2) {
      const leftValue = series[visibleIndices[0]].values[index];
      const rightValue = series[visibleIndices[1]].values[index];
      if (leftValue !== null && leftValue !== undefined && rightValue !== null && rightValue !== undefined) {
        parts.push(`差值 ${format.format(rightValue - leftValue)} ${data.unit}`);
      }
    }
    return `${label} · ${parts.join(" · ")}`;
  };

  const linePath = (values: (number | null)[]): string => values.map((value, index) =>
    value === null ? "" : `${index === 0 || values[index - 1] === null ? "M" : "L"}${x(index)},${y(value)}`).join(" ");

  return (
    <figure className="chat-reply-surface chat-reply-chart" aria-labelledby={titleId}>
      <figcaption id={titleId} className="chat-reply-chart-head">
        <span className="chat-reply-chart-title">{data.title} <span>({data.unit})</span></span>
        {multi && <span className="chat-reply-chart-legend" role="group" aria-label="图例">
          {series.map((entry, index) => {
            const isHidden = hidden.has(index);
            return <button
              key={index}
              type="button"
              className={`chat-reply-legend-item${isHidden ? " is-hidden" : ""}`}
              aria-pressed={!isHidden}
              onClick={() => toggleSeries(index)}
            >
              <span className="chat-reply-legend-dot" style={{ background: seriesColor(index) }} aria-hidden="true" />
              {entry.name}
            </button>;
          })}
        </span>}
      </figcaption>
      <div className="chat-reply-chart-scroll" ref={viewport} tabIndex={0} role="region" aria-label={`${data.title}绘图区`}>
        <svg viewBox={`0 0 ${width} 180`} style={{ minWidth: width }} role="group" aria-label={bars ? "柱状图" : "折线图"}>
          {[0, .25, .5, .75, 1].map(fraction => {
            const value = min + (max - min) * fraction;
            return <g key={fraction} className="chat-reply-axis">
              <line x1={left} x2={right} y1={y(value)} y2={y(value)} />
              <text x={left - 8} y={y(value)} textAnchor="end" dominantBaseline="middle">{axisFormat.format(value)}</text>
            </g>;
          })}
          {bars
            ? <line className="chat-reply-zero" x1={left} x2={right} y1={zero} y2={zero} />
            : visibleIndices.map(seriesIndex => <path
              key={seriesIndex}
              className="chat-reply-series"
              style={{ stroke: seriesColor(seriesIndex) }}
              d={linePath(series[seriesIndex].values)}
            />)}
          {labels.map((label, index) => {
            const details = summaryFor(index);
            return <g key={index}>
              {(index % labelEvery === 0 || index === labels.length - 1) && <text className="chat-reply-axis" x={x(index)} y={168} textAnchor="middle">
                {label.length > labelLength ? `${label.slice(0, labelLength - 1)}…` : label}
              </text>}
              <g className={`chat-reply-point${selected === index ? " is-selected" : ""}`} tabIndex={0} role="button" aria-label={details}
                onMouseEnter={() => setSelected(index)} onFocus={() => setSelected(index)} onClick={() => setSelected(index)}
                onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setSelected(index); } }}>
                <title>{details}</title>
                <rect className="chat-reply-hit" x={left + step * index} y={top - 6} width={step} height={bottom - top + 12} />
                {visibleIndices.map((seriesIndex, order) => {
                  const value = series[seriesIndex].values[index];
                  if (value === null) return null;
                  const color = multi ? seriesColor(seriesIndex) : undefined;
                  if (bars) {
                    const barX = left + step * index + (step - groupWidth) / 2 + order * barWidth;
                    return value === 0
                      ? <line key={seriesIndex} className="chat-reply-zero" style={color ? { stroke: color } : undefined}
                        x1={barX + 1} x2={barX + barWidth - 1} y1={zero} y2={zero} />
                      : <rect key={seriesIndex} x={barX + 1} y={Math.min(y(value), zero)}
                        width={Math.max(1, barWidth - 2)} height={Math.abs(y(value) - zero)}
                        style={color ? { fill: color } : undefined} />;
                  }
                  return <circle key={seriesIndex} cx={x(index)} cy={y(value)} r={4} style={color ? { fill: color } : undefined} />;
                })}
              </g>
            </g>;
          })}
        </svg>
      </div>
      <div className="chat-reply-point-value" aria-live="polite">
        {selected !== undefined && labels[selected] !== undefined ? summaryFor(selected) : "查看数据点"}
      </div>
    </figure>
  );
}

const REPLY_ACTION_SELECTION_PREFIX = "mybuddy.reply-actions.v1:";
const replyActionSelections = new Map<string, string>();

function readReplyActionSelection(blockId: string): string | null {
  const cached = replyActionSelections.get(blockId);
  if (cached !== undefined) return cached;
  try {
    const stored = window.localStorage.getItem(REPLY_ACTION_SELECTION_PREFIX + blockId);
    if (stored !== null) {
      replyActionSelections.set(blockId, stored);
      return stored;
    }
  } catch { /* localStorage unavailable */ }
  return null;
}

function saveReplyActionSelection(blockId: string, index: string): void {
  replyActionSelections.set(blockId, index);
  try {
    window.localStorage.setItem(REPLY_ACTION_SELECTION_PREFIX + blockId, index);
  } catch { /* localStorage unavailable */ }
}

export function ChatReplyActions({ data, blockId }: { data: ReplyActions; blockId: string }) {
  const [pending, setPending] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(() => readReplyActionSelection(blockId));
  const [error, setError] = useState("");
  useEffect(() => {
    setSent(readReplyActionSelection(blockId));
  }, [blockId]);

  const run = async (item: ReplyActions["items"][number], index: number): Promise<void> => {
    if (pending || sent !== null) return;
    setPending(item.label);
    setError("");
    const result = await sendCardPrompt(item.prompt, {
      sourceKey: `reply-actions:${blockId}`,
      cooldownMs: 1500,
    });
    setPending(null);
    if (result.ok) {
      const choice = String(index);
      saveReplyActionSelection(blockId, choice);
      setSent(choice);
      return;
    }
    setError(result.reason);
  };

  return (
    <div className="chat-reply-actions">
      {data.title && <div className="chat-reply-actions-title">{data.title}</div>}
      <div className="chat-reply-actions-row">
        {data.items.map((item, index) => {
          const tone = item.tone ?? "default";
          const isSent = sent === String(index);
          return <button
            key={index}
            type="button"
            className={`chat-reply-action is-${tone}${isSent ? " is-sent" : ""}`}
            disabled={pending !== null || sent !== null}
            aria-busy={pending === item.label}
            aria-pressed={isSent}
            onClick={() => void run(item, index)}
          >
            {isSent ? `已发送 · ${item.label}` : item.label}
          </button>;
        })}
      </div>
      {error && <div className="chat-reply-actions-error" role="alert">{error}</div>}
    </div>
  );
}

export function ChatReplyMetrics({ data }: { data: ReplyMetrics }) {
  return (
    <section className="chat-reply-surface chat-reply-metrics" aria-label={data.title ?? "状态指标"}>
      {data.title && <div className="chat-reply-metrics-title">{data.title}</div>}
      <div className="chat-reply-metrics-grid">
        {data.items.map((item, index) => (
          <div key={index} className="chat-reply-metric">
            <span className="chat-reply-metric-label">
              {item.status && <span className={`chat-reply-status-dot is-${item.status}`} aria-hidden="true" />}
              {item.label}
            </span>
            <strong className="chat-reply-metric-value">{item.value}</strong>
            {item.note && <span className="chat-reply-metric-note">{item.note}</span>}
          </div>
        ))}
      </div>
    </section>
  );
}

export function ChatReplyCompare({ data }: { data: ReplyCompare }) {
  const columns = `minmax(96px, 0.8fr) repeat(${data.items.length}, minmax(150px, 1fr))`;
  const minWidth = 96 + data.items.length * 150;
  return (
    <section className="chat-reply-surface chat-reply-compare" aria-label={data.title}>
      <div className="chat-reply-compare-scroll" tabIndex={0} role="region" aria-label={data.title}>
        <div className="chat-reply-compare-grid" style={{ gridTemplateColumns: columns, minWidth }}>
          <div className="chat-reply-compare-corner">{data.title}</div>
          {data.items.map((item, index) => (
            <div key={index} className={`chat-reply-compare-head${item.recommended ? " is-recommended" : ""}`}>
              <div className="chat-reply-compare-name">
                <span>{item.name}</span>
                {item.tag && <span className="chat-reply-compare-tag">{item.tag}</span>}
                {item.recommended && <span className="chat-reply-compare-recommended">推荐</span>}
              </div>
              {item.summary && <p className="chat-reply-compare-summary">{item.summary}</p>}
            </div>
          ))}
          {data.rows.map((row, rowIndex) => (
            <Fragment key={rowIndex}>
              <div className={`chat-reply-compare-label${row.highlight ? " is-highlight" : ""}`}>{row.label}</div>
              {row.values.map((value, index) => (
                <div
                  key={index}
                  className={`chat-reply-compare-cell${row.highlight ? " is-highlight" : ""}${data.items[index].recommended ? " is-recommended" : ""}`}
                >
                  {value}
                </div>
              ))}
            </Fragment>
          ))}
        </div>
      </div>
    </section>
  );
}

const sourceLabels = { page: "已读原文", snippet: "仅搜索摘要", provided: "用户提供的摘录" };

export function ChatReplyCitation({ citation }: { citation: ReplyCitation }) {
  const id = useId();
  return <span className="chat-reply-citation">
    <button type="button" className="chat-reply-citation-chip" popoverTarget={id} aria-label={`来源：${citation.title}`}>
      {new URL(citation.url).hostname}
    </button>
    <span className="chat-reply-citation-popup" id={id} popover="auto">
      <strong>{citation.title}</strong>
      <small>{sourceLabels[citation.kind]}</small>
      <span>{citation.excerpt}</span>
      <a className="md-link" href={citation.url} onClick={event => {
        event.preventDefault();
        event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
        useAppStore.getState().setBrowserUrl(citation.url);
      }}>打开出处 ↗</a>
    </span>
  </span>;
}
