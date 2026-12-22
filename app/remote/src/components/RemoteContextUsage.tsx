import { useEffect, useRef, useState } from 'react'
import type { RemoteContextUsage as RemoteContextUsageData } from '@mybuddy/shared'

const RING_SIZE = 16
const RING_STROKE = 2.2
const RING_R = (RING_SIZE - RING_STROKE) / 2
const RING_C = 2 * Math.PI * RING_R

function formatTokenCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 === 0 ? 0 : 1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(value % 1_000 === 0 ? 0 : 1)}K`
  return String(Math.round(value))
}

/** 与桌面 ContextUsageControl 同款：圆环 + 百分比 + 缓存命中率，点开看明细。 */
export function RemoteContextUsage({ usage, busy = false }: {
  usage?: RemoteContextUsageData | null
  busy?: boolean
}) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent) => {
      if (!anchorRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', close)
    return () => document.removeEventListener('pointerdown', close)
  }, [open])

  const windowTokens = usage?.contextWindow || 128_000
  const used = usage?.usedTokens ?? null
  const unknown = used == null
  const pct = unknown ? 0 : Math.min(100, Math.round((used / windowTokens) * 1000) / 10)
  const dashOffset = RING_C * (1 - pct / 100)
  const ringColor = pct >= 90 ? 'var(--status-danger)' : pct >= 70 ? '#f5a623' : 'var(--accent)'
  const cacheRate = usage?.cacheHitRate ?? null
  const cachePct = cacheRate == null ? null : Math.round(cacheRate * 1000) / 10
  const cacheColor = cachePct == null ? 'var(--fg-muted)' : cachePct >= 60 ? '#34c759' : '#f5a623'
  const usedLabel = unknown ? '—' : `${usage?.estimated ? '约 ' : ''}${formatTokenCount(used)}`
  const winLabel = formatTokenCount(windowTokens)
  const summary = unknown ? `上下文窗口 ${winLabel}` : `${pct}% · ${usedLabel} / ${winLabel} 上下文已使用`

  return (
    <div className="remote-context-usage" ref={anchorRef}>
      <button
        type="button"
        className={`remote-context-btn ${busy ? 'live' : ''} ${open ? 'open' : ''}`}
        aria-label={`上下文用量：${summary}${cachePct == null ? '' : `，缓存命中率 ${cachePct}%`}`}
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <svg className="remote-context-ring" width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden>
          <circle className="remote-context-ring-track" cx={RING_SIZE / 2} cy={RING_SIZE / 2} r={RING_R} fill="none" strokeWidth={RING_STROKE} />
          <circle
            className="remote-context-ring-fill"
            cx={RING_SIZE / 2}
            cy={RING_SIZE / 2}
            r={RING_R}
            fill="none"
            strokeWidth={RING_STROKE}
            stroke={ringColor}
            strokeLinecap="round"
            strokeDasharray={RING_C}
            strokeDashoffset={unknown ? RING_C : dashOffset}
            transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`}
          />
        </svg>
        <span className="remote-context-pct">{unknown ? '—' : `${pct}%`}</span>
        <span className="remote-context-cache" style={{ color: cacheColor }}>缓存 {cachePct == null ? '—' : `${cachePct}%`}</span>
      </button>
      {open && (
        <div className="remote-context-popup" role="dialog" aria-label="上下文用量">
          <div className="remote-context-popup-head">
            <span>上下文用量</span>
            <button type="button" aria-label="关闭" onClick={() => setOpen(false)}>×</button>
          </div>
          <div className="remote-context-popup-summary">
            <strong>{unknown ? '—' : `${usage?.estimated ? '约 ' : ''}${pct}%`}</strong>
            <span>已使用 {usedLabel} / {winLabel}</span>
          </div>
          <div className="remote-context-popup-cache">
            <span>缓存命中率</span>
            <strong style={{ color: cacheColor }}>{cachePct == null ? '—' : `${cachePct}%`}</strong>
          </div>
          {usage && (usage.inputTokens != null || usage.cacheReadTokens != null || usage.outputTokens != null) && (
            <div className="remote-context-popup-tokens">
              <span><i style={{ background: '#f5a623' }} />输入 {formatTokenCount(usage.inputTokens)}</span>
              <span><i style={{ background: '#34c759' }} />缓存读取 {formatTokenCount(usage.cacheReadTokens)}</span>
              <span><i style={{ background: '#8b5cf6' }} />输出 {formatTokenCount(usage.outputTokens)}</span>
            </div>
          )}
          <div className="remote-context-popup-bar" aria-hidden>
            <span style={{ width: `${unknown ? 0 : pct}%`, background: ringColor }} />
          </div>
        </div>
      )}
    </div>
  )
}
