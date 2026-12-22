import { useMemo, useState } from 'react'
import type { ReplyActions, ReplyChart, ReplyCompare, ReplyMetrics, ReplyTable } from '../../../../src/shared/chat-reply-content'
import { useRemoteStore } from '../store/remoteStore'

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 })
const axisFormat = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 4, notation: 'compact' })

function hashText(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

export function replyBlockId(language: string, code: string, messageId?: string): string {
  const taskId = useRemoteStore.getState().activeTaskId ?? ''
  return `${taskId}:${messageId ?? ''}:${language}:${hashText(code)}`
}

// ---------- mybuddy-actions ----------
const ACTION_SELECTION_PREFIX = 'mybuddy.remote.reply-actions.v1:'
const actionSelections = new Map<string, string>()

function readActionSelection(blockId: string): string | null {
  const cached = actionSelections.get(blockId)
  if (cached !== undefined) return cached
  try {
    const stored = window.localStorage.getItem(ACTION_SELECTION_PREFIX + blockId)
    if (stored !== null) {
      actionSelections.set(blockId, stored)
      return stored
    }
  } catch { /* localStorage unavailable */ }
  return null
}

function saveActionSelection(blockId: string, index: string): void {
  actionSelections.set(blockId, index)
  try {
    window.localStorage.setItem(ACTION_SELECTION_PREFIX + blockId, index)
  } catch { /* localStorage unavailable */ }
}

export function RemoteReplyActions({ data, blockId }: { data: ReplyActions; blockId: string }) {
  const [pending, setPending] = useState<number | null>(null)
  const [sent, setSent] = useState<string | null>(() => readActionSelection(blockId))
  const [error, setError] = useState('')
  const sending = useRemoteStore(state => state.sending)

  const run = async (item: ReplyActions['items'][number], index: number): Promise<void> => {
    if (pending !== null || sent !== null || sending) return
    setPending(index)
    setError('')
    try {
      await useRemoteStore.getState().send(item.prompt)
      const choice = String(index)
      saveActionSelection(blockId, choice)
      setSent(choice)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPending(null)
    }
  }

  return (
    <div className="remote-reply-actions">
      {data.title && <div className="remote-reply-actions-title">{data.title}</div>}
      <div className="remote-reply-actions-row">
        {data.items.map((item, index) => {
          const tone = item.tone ?? 'default'
          const isSent = sent === String(index)
          return (
            <button
              key={index}
              type="button"
              className={`remote-reply-action is-${tone}${isSent ? ' is-sent' : ''}`}
              disabled={pending !== null || sent !== null || sending}
              aria-busy={pending === index}
              aria-pressed={isSent}
              onClick={() => void run(item, index)}
            >
              {pending === index ? '发送中…' : isSent ? `已发送 · ${item.label}` : item.label}
            </button>
          )
        })}
      </div>
      {error && <div className="remote-reply-error" role="alert">{error}</div>}
    </div>
  )
}

// ---------- mybuddy-table ----------
export function RemoteReplyTable({ data }: { data: ReplyTable }) {
  const [sort, setSort] = useState<{ column: number; descending: boolean }>()
  const collator = useMemo(() => new Intl.Collator(undefined, { numeric: true }), [])
  const rows = useMemo(() => {
    const next = data.rows.map((cells, index) => ({ cells, index }))
    if (!sort) return next
    next.sort((left, right) => {
      const a = left.cells[sort.column]
      const b = right.cells[sort.column]
      if (a === null || b === null) return Number(a === null) - Number(b === null)
      const order = typeof a === 'number' && typeof b === 'number' ? a - b : collator.compare(String(a), String(b))
      return sort.descending ? -order : order
    })
    return next
  }, [data.rows, sort, collator])

  return (
    <div className="remote-reply-surface remote-reply-table">
      <div className="remote-reply-title">{data.title}</div>
      <div className="remote-reply-table-scroll" tabIndex={0}>
        <table>
          <thead>
            <tr>
              {data.columns.map((column, index) => {
                const direction = sort?.column === index ? sort.descending ? 'descending' : 'ascending' : undefined
                return (
                  <th key={index} scope="col" aria-sort={direction} className={column.type === 'number' ? 'is-numeric' : undefined}>
                    <button type="button" onClick={() => setSort({ column: index, descending: direction === 'ascending' })}>
                      {column.label}{column.type === 'number' && column.unit ? ` (${column.unit})` : ''}
                      <span aria-hidden="true">{direction === 'ascending' ? '↑' : direction === 'descending' ? '↓' : '↕'}</span>
                    </button>
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map(row => (
              <tr key={row.index}>
                {row.cells.map((cell, index) => (
                  <td key={index} className={data.columns[index].type === 'number' ? 'is-numeric' : undefined}>
                    {typeof cell === 'number' ? numberFormat.format(cell) : cell ?? '—'}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ---------- mybuddy-chart ----------
interface ChartSeries { name: string; values: (number | null)[] }

function normalizeChart(data: ReplyChart): { labels: string[]; series: ChartSeries[] } {
  if ('series' in data) return { labels: data.labels, series: data.series }
  return {
    labels: data.points.map(point => point.label),
    series: [{ name: data.title, values: data.points.map(point => point.value) }],
  }
}

const SERIES_COLORS = ['var(--accent)', '#4f8f86', '#b08a3e', '#7d8794']

export function RemoteReplyChart({ data }: { data: ReplyChart }) {
  const [hidden, setHidden] = useState<Set<number>>(() => new Set())
  const { labels, series } = normalizeChart(data)
  const visible = series.map((_, index) => index).filter(index => !hidden.has(index))
  const multi = series.length > 1
  const values = visible.flatMap(index => series[index].values.filter((value): value is number => value !== null))
  let min = values.length ? Math.min(...values) : 0
  let max = values.length ? Math.max(...values) : 1
  const bars = data.type === 'bar'
  if (bars || min === max) { min = Math.min(min, 0); max = Math.max(max, 0) }
  if (max === min) max = min + 1
  const width = 360
  const height = 190
  const left = 44
  const right = width - 12
  const top = 14
  const bottom = height - 34
  const step = (right - left) / Math.max(1, labels.length)
  const x = (index: number) => left + step * (index + 0.5)
  const y = (value: number) => bottom - (bottom - top) * ((value - min) / (max - min))
  const zero = bars ? y(0) : bottom
  const labelEvery = Math.max(1, Math.ceil(labels.length / 6))
  const visibleCount = Math.max(1, visible.length)
  const groupWidth = Math.min(step * 0.72, visibleCount * 20)
  const barWidth = Math.max(2, groupWidth / visibleCount)
  const ticks = [min, (min + max) / 2, max]

  const toggle = (index: number): void => {
    setHidden(previous => {
      const next = new Set(previous)
      if (next.has(index)) next.delete(index)
      else {
        if (series.length - next.size <= 1) return previous
        next.add(index)
      }
      return next
    })
  }

  return (
    <div className="remote-reply-surface remote-reply-chart">
      <div className="remote-reply-chart-head">
        <div className="remote-reply-title">{data.title} <span>({data.unit})</span></div>
        {multi && (
          <div className="remote-reply-chart-legend">
            {series.map((entry, index) => (
              <button key={index} type="button" className={`remote-reply-legend-item${hidden.has(index) ? ' is-hidden' : ''}`}
                aria-pressed={!hidden.has(index)} onClick={() => toggle(index)}>
                <i style={{ background: SERIES_COLORS[index % SERIES_COLORS.length] }} />
                {entry.name}
              </button>
            ))}
          </div>
        )}
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${data.title} 图表`}>
        {ticks.map((tick, index) => (
          <g key={index}>
            <line x1={left} x2={right} y1={y(tick)} y2={y(tick)} className="remote-reply-chart-grid" />
            <text x={left - 6} y={y(tick) + 3} textAnchor="end" className="remote-reply-chart-axis">{axisFormat.format(tick)}</text>
          </g>
        ))}
        {labels.map((label, index) => (index % labelEvery === 0 ? (
          <text key={index} x={x(index)} y={height - 12} textAnchor="middle" className="remote-reply-chart-axis">
            {label.length > 6 ? `${label.slice(0, 5)}…` : label}
          </text>
        ) : null))}
        {bars
          ? visible.flatMap((seriesIndex, slot) => series[seriesIndex].values.map((value, index) => {
              if (value === null) return null
              const barX = x(index) - groupWidth / 2 + slot * barWidth
              const barY = Math.min(y(value), zero)
              const barH = Math.max(1, Math.abs(y(value) - zero))
              return <rect key={`${seriesIndex}-${index}`} x={barX} y={barY} width={Math.max(1, barWidth - 2)} height={barH}
                rx={2} fill={SERIES_COLORS[seriesIndex % SERIES_COLORS.length]} />
            }))
          : visible.map(seriesIndex => {
              const points = series[seriesIndex].values.map((value, index) => value === null ? null : `${x(index).toFixed(1)},${y(value).toFixed(1)}`)
              const segments: string[][] = []
              let current: string[] = []
              for (const point of points) {
                if (point === null) { if (current.length) segments.push(current); current = [] }
                else current.push(point)
              }
              if (current.length) segments.push(current)
              return (
                <g key={seriesIndex}>
                  {segments.map((segment, index) => (
                    <polyline key={index} points={segment.join(' ')} fill="none"
                      stroke={SERIES_COLORS[seriesIndex % SERIES_COLORS.length]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                  ))}
                  {points.map((point, index) => point ? (
                    <circle key={index} cx={x(index)} cy={y(series[seriesIndex].values[index]!)} r={2.6}
                      fill={SERIES_COLORS[seriesIndex % SERIES_COLORS.length]} />
                  ) : null)}
                </g>
              )
            })}
      </svg>
    </div>
  )
}

// ---------- mybuddy-metrics ----------
const METRIC_STATUS_LABEL: Record<string, string> = { ok: '正常', warn: '注意', bad: '异常', neutral: '' }

export function RemoteReplyMetrics({ data }: { data: ReplyMetrics }) {
  return (
    <div className="remote-reply-surface remote-reply-metrics">
      {data.title && <div className="remote-reply-title">{data.title}</div>}
      <div className="remote-reply-metrics-grid">
        {data.items.map((item, index) => (
          <div key={index} className="remote-reply-metric">
            <div className="remote-reply-metric-label">
              {item.status && <i className={`remote-reply-status is-${item.status}`} aria-hidden />}
              {item.label}
            </div>
            <div className="remote-reply-metric-value">{item.value}</div>
            {item.note && <div className="remote-reply-metric-note">{item.note}</div>}
            {item.status && METRIC_STATUS_LABEL[item.status] && <span className="sr-only">{METRIC_STATUS_LABEL[item.status]}</span>}
          </div>
        ))}
      </div>
    </div>
  )
}

// ---------- mybuddy-compare ----------
export function RemoteReplyCompare({ data }: { data: ReplyCompare }) {
  return (
    <div className="remote-reply-surface remote-reply-compare">
      <div className="remote-reply-title">{data.title}</div>
      <div className="remote-reply-compare-scroll" tabIndex={0}>
        <table>
          <thead>
            <tr>
              <th aria-label="对比项" />
              {data.items.map((item, index) => (
                <th key={index} scope="col" className={item.recommended ? 'is-recommended' : undefined}>
                  <strong>{item.name}</strong>
                  {item.recommended && <em>推荐</em>}
                  {item.tag && <span>{item.tag}</span>}
                  {item.summary && <small>{item.summary}</small>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row, rowIndex) => (
              <tr key={rowIndex} className={row.highlight ? 'is-highlight' : undefined}>
                <th scope="row">{row.label}</th>
                {row.values.map((value, index) => <td key={index}>{value}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
