import "./DotsResidentCard.css";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  DotsBriefingCardData,
  DotsExpiryLedgerCardData,
  DotsFocusStatsCardData,
  DotsGitHubCardData,
  DotsResidentCard as DotsResidentCardData,
  DotsRssCardData,
  DotsTaskDispatchCardData,
  DotsTodoCardData,
  DotsWeatherCardData,
  DotsWeatherCondition,
  DotsWorkspaceHygieneCardData,
} from "@shared/dots-resident-card";

interface Props {
  card: DotsResidentCardData;
  /** 外部注入的「发一条对话指令」实现；保留兼容，卡片底部动作已移除。 */
  onSendPrompt?: (text: string) => void;
}

const DEFAULT_WEATHER_AXIS = ["现在", "+6h", "+12h", "+18h", "+24h"];

/** 天气卡背景：晴天光晕、阴天飘云、雨天/雷雨斜线、雪天慢速雪点，都是 Canvas 2D 轻量绘制。 */
function WeatherCanvasBg({ condition }: { condition: DotsWeatherCondition }): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let rafId = 0;
    let width = 0;
    let height = 0;
    let disposed = false;

    const resize = (): void => {
      const parent = canvas.parentElement;
      if (!parent) return;
      width = Math.max(1, parent.clientWidth);
      height = Math.max(1, parent.clientHeight);
      canvas.width = width;
      canvas.height = height;
    };
    resize();

    const count = condition === "storm" ? 42 : condition === "rain" ? 30 : condition === "snow" ? 26 : 6;
    const particles = Array.from({ length: count }, (_, idx) => ({
      x: Math.random() * width,
      y: Math.random() * height,
      speed:
        condition === "rain" || condition === "storm"
          ? 2.8 + Math.random() * 2.4
          : condition === "snow"
            ? 0.45 + Math.random() * 0.7
            : 0.25 + (idx % 3) * 0.12,
      size: condition === "sunny" ? 18 + Math.random() * 24 : condition === "snow" ? 1.5 + Math.random() * 2 : 10,
      phase: Math.random() * Math.PI * 2,
    }));

    const draw = (time: number): void => {
      if (disposed) return;
      ctx.clearRect(0, 0, width, height);

      if (condition === "sunny") {
        const grad = ctx.createRadialGradient(
          width * 0.85,
          height * 0.18,
          8,
          width * 0.85,
          height * 0.18,
          Math.min(width, 220),
        );
        const pulse = 0.26 + Math.sin(time * 0.0012) * 0.05;
        grad.addColorStop(0, `rgba(238, 162, 128, ${pulse})`);
        grad.addColorStop(1, "rgba(238, 162, 128, 0)");
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, width, height);
      } else if (condition === "cloudy") {
        ctx.fillStyle = "rgba(239, 232, 225, 0.12)";
        for (const p of particles) {
          p.x += p.speed * 0.6;
          if (p.x > width + 60) p.x = -60;
          ctx.beginPath();
          ctx.ellipse(p.x, height * (0.15 + 0.5 * ((p.phase % 1) || 0.3)), p.size * 2.4, p.size * 0.85, 0, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (condition === "rain" || condition === "storm") {
        if (condition === "storm" && Math.sin(time * 0.004) > 0.985) {
          ctx.fillStyle = "rgba(239, 232, 225, 0.14)";
          ctx.fillRect(0, 0, width, height);
        }
        ctx.strokeStyle = condition === "storm" ? "rgba(239, 232, 225, 0.52)" : "rgba(238, 162, 128, 0.45)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (const p of particles) {
          p.y += p.speed;
          p.x -= p.speed * 0.28;
          if (p.y > height + 12) {
            p.y = -12;
            p.x = Math.random() * (width + 40);
          }
          ctx.moveTo(p.x, p.y);
          ctx.lineTo(p.x - 4, p.y + p.size);
        }
        ctx.stroke();
      } else if (condition === "snow") {
        ctx.fillStyle = "rgba(239, 232, 225, 0.65)";
        for (const p of particles) {
          p.y += p.speed;
          p.x += Math.sin(time * 0.001 + p.phase) * 0.35;
          if (p.y > height + 6) {
            p.y = -6;
            p.x = Math.random() * width;
          }
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      rafId = window.requestAnimationFrame(draw);
    };

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : null;
    if (ro && canvas.parentElement) ro.observe(canvas.parentElement);
    rafId = window.requestAnimationFrame(draw);

    return () => {
      disposed = true;
      window.cancelAnimationFrame(rafId);
      ro?.disconnect();
    };
  }, [condition]);

  return <canvas ref={canvasRef} className="drc-canvas-bg" aria-hidden="true" />;
}

function WeatherCard({ data }: { data: DotsWeatherCardData }): React.JSX.Element {
  const chart = useMemo(() => {
    const pts = data.hourlyTempsC.length >= 2 ? data.hourlyTempsC : [data.tempC, data.tempC];
    const min = Math.min(...pts) - 1;
    const max = Math.max(...pts) + 1;
    const span = Math.max(1, max - min);
    const w = 320;
    const h = 54;
    const coords = pts.map((v, i) => ({
      x: (i / (pts.length - 1)) * w,
      y: h - 6 - ((v - min) / span) * (h - 14),
    }));
    const line = coords.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const area = `${line} L${w},${h} L0,${h} Z`;
    return { line, area, min: Math.round(Math.min(...pts)), max: Math.round(Math.max(...pts)) };
  }, [data.hourlyTempsC, data.tempC]);

  const labels = data.hourlyLabels?.length ? data.hourlyLabels : DEFAULT_WEATHER_AXIS;

  return (
    <div className="drc-card" data-resident-kind="weather">
      <WeatherCanvasBg condition={data.condition} />
      <div className="drc-header">
        <div className="drc-title-group">
          <span className="drc-dot" />
          <span className="drc-title">天气 · {data.city}</span>
        </div>
        <span className="drc-meta">{data.updatedAt}</span>
      </div>

      <div className="drc-weather-main">
        <div>
          <div className="drc-temp">{Math.round(data.tempC)}°C</div>
          <div className="drc-temp-sub">
            {data.conditionLabel} · 体感 {Math.round(data.feelsLikeC)}°C
          </div>
        </div>
        <div className="drc-metrics">
          {data.humidityPct > 0 && <span>湿度 {Math.round(data.humidityPct)}%</span>}
          <span>风力 {Math.round(data.windKmh)} km/h</span>
        </div>
      </div>

      {data.alerts.length > 0 && (
        <div className="drc-alerts">
          {data.alerts.map((alert, idx) => (
            <span
              key={`${alert.kind}-${idx}`}
              className={`drc-pill ${alert.kind === "wind_gust" || alert.kind === "high_temp" ? "bad" : "warn"}`}
            >
              {alert.label}
              {alert.thresholdLabel ? `（${alert.thresholdLabel}）` : ""}
            </span>
          ))}
        </div>
      )}

      <div className="drc-chart-wrap">
        <svg className="drc-chart-svg" viewBox="0 0 320 54" preserveAspectRatio="none" aria-label="24 小时温度曲线">
          <path d={chart.area} fill="rgba(238, 162, 128, 0.16)" />
          <path d={chart.line} fill="none" stroke="var(--drc-accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <div className="drc-chart-labels">
          {labels.map((label) => (
            <span key={label}>{label}</span>
          ))}
          <span>
            {chart.min}°~{chart.max}°
          </span>
        </div>
      </div>

      {data.suggestion && <div className="drc-temp-sub">{data.suggestion}</div>}
    </div>
  );
}

function GitHubCard({ data }: { data: DotsGitHubCardData }): React.JSX.Element {
  return (
    <div className="drc-card" data-resident-kind="github">
      <div className="drc-header">
        <div className="drc-title-group">
          <span className="drc-dot" />
          <span className="drc-title">GitHub · {data.repo}</span>
        </div>
        {data.branch && <span className="drc-meta">{data.branch}</span>}
      </div>

      {data.intro && <div className="drc-temp-sub" style={{ marginBottom: 8 }}>{data.intro}</div>}

      <div className="drc-list">
        {data.items.map((item, idx) => (
          <div key={`${item.title}-${idx}`} className="drc-row">
            <div className="drc-row-left">
              <span className={`drc-status-dot ${item.status}`} />
              <div style={{ minWidth: 0 }}>
                <div className="drc-row-title">{item.title}</div>
                {item.subtitle && <div className="drc-row-sub">{item.subtitle}</div>}
              </div>
            </div>
            {item.url && (
              <a className="drc-link" href={item.url} target="_blank" rel="noreferrer">
                打开
              </a>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function WorkspaceHygieneCard({
  data,
}: {
  data: DotsWorkspaceHygieneCardData;
}): React.JSX.Element {
  return (
    <div className="drc-card" data-resident-kind="workspace_hygiene">
      <div className="drc-header">
        <div className="drc-title-group">
          <span className="drc-dot" />
          <span className="drc-title">工作区卫生 · {data.repoName}</span>
        </div>
        <span className="drc-meta">{data.branch}</span>
      </div>

      <div className="drc-alerts">
        {typeof data.dirtyCount === "number" && <span className="drc-pill warn">未提交 {data.dirtyCount}</span>}
        {typeof data.aheadCount === "number" && <span className="drc-pill">领先 {data.aheadCount}</span>}
        {typeof data.behindCount === "number" && <span className="drc-pill">落后 {data.behindCount}</span>}
      </div>

      <div className="drc-list">
        {data.problems.map((p, idx) => (
          <div key={`${p.label}-${idx}`} className="drc-row">
            <div className="drc-row-left">
              <span className={`drc-status-dot ${p.severity}`} />
              <div style={{ minWidth: 0 }}>
                <div className="drc-row-title">{p.label}</div>
                {p.detail && <div className="drc-row-sub">{p.detail}</div>}
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function RssCard({ data }: { data: DotsRssCardData }): React.JSX.Element {
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const toggle = (index: number): void => {
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  };
  return (
    <div className="drc-card is-rss" data-resident-kind="rss">
      <div className="drc-header">
        <div className="drc-title-group">
          <span className="drc-dot" />
          <span className="drc-title">RSS · {data.totalNew} 条新内容</span>
        </div>
        <span className="drc-meta">订阅摘要</span>
      </div>

      <div className="drc-list">
        {data.entries.map((entry, idx) => {
          const open = expanded.has(idx);
          return (
            <div key={`${entry.url}-${idx}`} className={`drc-row drc-rss-row${open ? " is-expanded" : ""}`}>
              <div className="drc-row-left">
                <div style={{ minWidth: 0 }}>
                  <div className="drc-row-title">{entry.title}</div>
                  <div className="drc-row-sub">
                    {entry.source}
                    {entry.publishedLabel ? ` · ${entry.publishedLabel}` : ""}
                    {entry.summary ? ` — ${entry.summary}` : ""}
                  </div>
                </div>
              </div>
              <div className="drc-row-actions">
                <button type="button" className="drc-link drc-expand-btn" aria-expanded={open} onClick={() => toggle(idx)}>
                  {open ? "收起" : "展开"}
                </button>
                {entry.url && (
                  <a className="drc-link" href={entry.url} target="_blank" rel="noreferrer">
                    阅读
                  </a>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function ExpiryLedgerCard({
  data,
}: {
  data: DotsExpiryLedgerCardData;
}): React.JSX.Element {
  return (
    <div className="drc-card" data-resident-kind="expiry_ledger">
      <div className="drc-header">
        <div className="drc-title-group">
          <span className="drc-dot" />
          <span className="drc-title">到期台账 · {data.items.length} 项待续</span>
        </div>
        <span className="drc-meta">临期提醒</span>
      </div>

      <div className="drc-list">
        {data.items.map((item) => {
          const level = item.daysLeft <= 3 ? "bad" : item.daysLeft <= 14 ? "warn" : "ok";
          return (
            <div key={item.id} className="drc-row">
              <div className="drc-row-left">
                <span className={`drc-status-dot ${level}`} />
                <div style={{ minWidth: 0 }}>
                  <div className="drc-row-title">{item.title}</div>
                  <div className="drc-row-sub">
                    {item.categoryLabel}
                    {item.dueDateLabel ? ` · ${item.dueDateLabel}` : ""}
                    {typeof item.amountCny === "number" ? ` · ¥${item.amountCny}` : ""}
                    {item.cycleLabel ? ` · ${item.cycleLabel}` : ""}
                  </div>
                </div>
              </div>
              <span className={`drc-pill ${level}`}>剩 {item.daysLeft} 天</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function FocusStatsCard({ data }: { data: DotsFocusStatsCardData }): React.JSX.Element {
  const maxMin = Math.max(1, ...data.categories.map((c) => c.minutes));
  const hours = Math.floor(data.totalMinutes / 60);
  const mins = data.totalMinutes % 60;

  return (
    <div className="drc-card" data-resident-kind="focus_stats">
      <div className="drc-header">
        <div className="drc-title-group">
          <span className="drc-dot" />
          <span className="drc-title">专注统计 · {hours > 0 ? `${hours}h ${mins}m` : `${mins}m`}</span>
        </div>
        <span className="drc-meta">{data.dayLabel}</span>
      </div>

      <div className="drc-bar-list">
        {data.categories.slice(0, 5).map((cat) => (
          <div key={cat.category} className="drc-bar-row">
            <span className="drc-row-sub">{cat.label}</span>
            <div className="drc-bar-track">
              <div className="drc-bar-fill" style={{ width: `${Math.max(6, Math.round((cat.minutes / maxMin) * 100))}%` }} />
            </div>
            <span className="drc-bar-val">{cat.minutes}m</span>
          </div>
        ))}
      </div>

      {data.topApps.length > 0 && (
        <div className="drc-alerts">
          {data.topApps.slice(0, 4).map((app) => (
            <span key={app.app} className="drc-pill">
              {app.app} · {app.minutes}m
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function BriefingCard({ data }: { data: DotsBriefingCardData }): React.JSX.Element {
  return (
    <div className="drc-card" data-resident-kind="briefing">
      <div className="drc-header">
        <div className="drc-title-group">
          <span className="drc-dot" />
          <span className="drc-title">{data.title}</span>
        </div>
        <span className="drc-meta">{data.dayLabel}</span>
      </div>

      <div className="drc-brief-body">
        {data.highlights.length > 0 && (
          <ul className="drc-brief-list">
            {data.highlights.map((line, idx) => (
              <li key={idx}>{line}</li>
            ))}
          </ul>
        )}
        {data.sections.map((section) => (
          <div key={section.heading} className="drc-brief-section">
            <div className="drc-brief-heading">{section.heading}</div>
            <ul className="drc-brief-list">
              {section.lines.map((line, idx) => (
                <li key={idx}>{line}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </div>
  );
}

function TodoCard({ data }: { data: DotsTodoCardData }): React.JSX.Element {
  const meta = [
    data.sourceLabel,
    data.mergedCount && data.mergedCount > 1 ? `合 ${data.mergedCount} 条` : "",
    data.dueLabel ? `截止 ${data.dueLabel}` : "",
  ].filter(Boolean).join(" · ");
  return (
    <div className="drc-card is-todo" data-resident-kind="todo" data-source={data.sourceKind}>
      <div className="drc-header">
        <div className="drc-title-group">
          <span className="drc-dot" />
          <span className="drc-title">待办 · 还没看</span>
        </div>
        {meta && <span className="drc-meta">{meta}</span>}
      </div>
      <div className="drc-todo-lead">你还有 1 件自己推送的待办没看：</div>
      <div className="drc-todo-title">{data.title}</div>
      {data.body && <div className="drc-todo-body">{data.body}</div>}
      {data.hint && <div className="drc-todo-hint">{data.hint}</div>}
    </div>
  );
}

function TaskDispatchCard({ data }: { data: DotsTaskDispatchCardData }): React.JSX.Element {
  return (
    <div className="drc-card is-task-dispatch" data-resident-kind="task_dispatch">
      <div className="drc-header">
        <div className="drc-title-group">
          <span className="drc-dot" />
          <span className="drc-title">任务派发 · {data.workspace}</span>
        </div>
        <span className="drc-meta">{data.tracked ? "已加入任务追踪" : "已派发"}</span>
      </div>
      <div className="drc-dispatch-lead">
        任务已派发到「{data.workspace}」空间{data.tracked ? "，并加入了任务追踪" : ""}。
      </div>
      <div className="drc-list">
        <div className="drc-row">
          <div className="drc-row-left">
            <span className="drc-status-dot ok" />
            <div style={{ minWidth: 0 }}>
              <div className="drc-row-title">{data.title}</div>
              {data.path && <div className="drc-row-sub">{data.path}</div>}
            </div>
          </div>
          <span className="drc-pill ok">已派发</span>
        </div>
      </div>
    </div>
  );
}

export function DotsResidentCard({ card }: Props): React.JSX.Element {
  switch (card.kind) {
    case "weather":
      return <WeatherCard data={card} />;
    case "github":
      return <GitHubCard data={card} />;
    case "workspace_hygiene":
      return <WorkspaceHygieneCard data={card} />;
    case "rss":
      return <RssCard data={card} />;
    case "expiry_ledger":
      return <ExpiryLedgerCard data={card} />;
    case "focus_stats":
      return <FocusStatsCard data={card} />;
    case "briefing":
      return <BriefingCard data={card} />;
    case "todo":
      return <TodoCard data={card} />;
    case "task_dispatch":
      return <TaskDispatchCard data={card} />;
  }
}
