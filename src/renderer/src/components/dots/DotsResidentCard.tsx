import "./DotsResidentCard.css";
import { useEffect, useMemo, useRef, useState } from "react";
import type {
  DotsBriefingCardData,
  DotsExpiryLedgerCardData,
  DotsFocusStatsCardData,
  DotsGitHubCardData,
  DotsResidentCard as DotsResidentCardData,
  DotsRssCardData,
  DotsWeatherCardData,
  DotsWeatherCondition,
  DotsWorkspaceHygieneCardData,
} from "@shared/dots-resident-card";
import { sendCardPrompt } from "@/lib/sendCardPrompt";

interface Props {
  card: DotsResidentCardData;
  /** 外部注入的「发一条对话指令」实现；默认直接进当前对话。 */
  onSendPrompt?: (text: string) => void;
}

const DEFAULT_WEATHER_AXIS = ["现在", "+6h", "+12h", "+18h", "+24h"];

function defaultSendPrompt(text: string): void {
  void sendCardPrompt(text, { sourceKey: "dots-resident" });
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 退回下面的同步兜底
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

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

function WeatherCard({ data, send }: { data: DotsWeatherCardData; send: (text: string) => void }): React.JSX.Element {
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

      <div className="drc-actions">
        <button
          type="button"
          className="drc-btn primary"
          onClick={() => send(`查看${data.city}未来 24 小时逐时天气与出行建议`)}
        >
          未来 24h 详情
        </button>
        <button
          type="button"
          className="drc-btn"
          onClick={() =>
            send(`根据${data.city}当前天气（${data.conditionLabel} ${Math.round(data.tempC)}°C）给一条穿衣与通勤建议`)
          }
        >
          出行建议
        </button>
      </div>
    </div>
  );
}

function GitHubCard({ data, send }: { data: DotsGitHubCardData; send: (text: string) => void }): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  const onCopy = async (): Promise<void> => {
    if (!data.recheckCommand) return;
    if (await copyText(data.recheckCommand)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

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

      <div className="drc-actions">
        <button
          type="button"
          className="drc-btn primary"
          onClick={() => send(`帮我排查 ${data.repo} 最近的 GitHub 动态与失败项`)}
        >
          排查失败项
        </button>
        {data.recheckCommand && (
          <button type="button" className="drc-btn" onClick={() => void onCopy()}>
            {copied ? "已复制命令" : "复制复检命令"}
          </button>
        )}
      </div>
    </div>
  );
}

function WorkspaceHygieneCard({
  data,
  send,
}: {
  data: DotsWorkspaceHygieneCardData;
  send: (text: string) => void;
}): React.JSX.Element {
  const [copied, setCopied] = useState(false);
  const onCopy = async (): Promise<void> => {
    if (!data.cleanupCommand) return;
    if (await copyText(data.cleanupCommand)) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }
  };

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

      <div className="drc-actions">
        <button
          type="button"
          className="drc-btn primary"
          onClick={() => send(`帮我整理工作区 ${data.repoName}（分支 ${data.branch}）的卫生问题`)}
        >
          给出清理方案
        </button>
        {data.cleanupCommand && (
          <button type="button" className="drc-btn" onClick={() => void onCopy()}>
            {copied ? "已复制命令" : "复制命令"}
          </button>
        )}
      </div>
    </div>
  );
}

function RssCard({ data, send }: { data: DotsRssCardData; send: (text: string) => void }): React.JSX.Element {
  return (
    <div className="drc-card" data-resident-kind="rss">
      <div className="drc-header">
        <div className="drc-title-group">
          <span className="drc-dot" />
          <span className="drc-title">RSS · {data.totalNew} 条新内容</span>
        </div>
        <span className="drc-meta">订阅摘要</span>
      </div>

      <div className="drc-list">
        {data.entries.slice(0, 6).map((entry, idx) => (
          <div key={`${entry.url}-${idx}`} className="drc-row">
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
            {entry.url && (
              <a className="drc-link" href={entry.url} target="_blank" rel="noreferrer">
                阅读
              </a>
            )}
          </div>
        ))}
      </div>

      <div className="drc-actions">
        <button
          type="button"
          className="drc-btn primary"
          onClick={() => send("把刚才这批 RSS 新内容提炼成 3 条关键结论")}
        >
          提炼重点
        </button>
      </div>
    </div>
  );
}

function ExpiryLedgerCard({
  data,
  send,
}: {
  data: DotsExpiryLedgerCardData;
  send: (text: string) => void;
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

      <div className="drc-actions">
        <button
          type="button"
          className="drc-btn primary"
          onClick={() => send("帮我汇总当前临近到期的台账项并列出续费优先级")}
        >
          续费优先级
        </button>
      </div>
    </div>
  );
}

function FocusStatsCard({ data, send }: { data: DotsFocusStatsCardData; send: (text: string) => void }): React.JSX.Element {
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

      <div className="drc-actions">
        <button
          type="button"
          className="drc-btn"
          onClick={() =>
            send(`基于 ${data.dayLabel} 的专注统计（共 ${data.totalMinutes} 分钟），给我一条明天的时间分配建议`)
          }
        >
          明日节奏建议
        </button>
      </div>
    </div>
  );
}

function BriefingCard({ data, send }: { data: DotsBriefingCardData; send: (text: string) => void }): React.JSX.Element {
  // 卡片要替正文承担「看得全」：默认展开，收起时仍保留 highlights。
  const [expanded, setExpanded] = useState(data.sections.length > 0);
  const [read, setRead] = useState(false);

  return (
    <div className={`drc-card ${read ? "drc-done" : ""}`} data-resident-kind="briefing">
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
        {expanded &&
          data.sections.map((section) => (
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

      <div className="drc-actions">
        {data.sections.length > 0 && (
          <button type="button" className="drc-btn primary" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "收起详情" : "展开全部"}
          </button>
        )}
        <button type="button" className="drc-btn" onClick={() => setRead((v) => !v)}>
          {read ? "取消已读" : "标记已读"}
        </button>
        <button
          type="button"
          className="drc-btn"
          onClick={() =>
            send(`基于今天的${data.period === "morning" ? "早报" : "晚间复盘"}，帮我排一下接下来 3 件最优先的事`)
          }
        >
          排优先级
        </button>
      </div>
    </div>
  );
}

export function DotsResidentCard({ card, onSendPrompt }: Props): React.JSX.Element {
  const send = onSendPrompt ?? defaultSendPrompt;
  switch (card.kind) {
    case "weather":
      return <WeatherCard data={card} send={send} />;
    case "github":
      return <GitHubCard data={card} send={send} />;
    case "workspace_hygiene":
      return <WorkspaceHygieneCard data={card} send={send} />;
    case "rss":
      return <RssCard data={card} send={send} />;
    case "expiry_ledger":
      return <ExpiryLedgerCard data={card} send={send} />;
    case "focus_stats":
      return <FocusStatsCard data={card} send={send} />;
    case "briefing":
      return <BriefingCard data={card} send={send} />;
  }
}
