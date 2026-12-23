import { useCallback, useEffect, useRef, useState } from "react";
import type {
  OfficeCliProgressEvent,
  OfficeCliStatusDto,
  OfficeCliUpdateCheckDto,
} from "@shared/office-cli";

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

interface OfficeCliCardProps {
  /** 共享 busy：运行安装/升级时禁止主设置页同时保存配置。 */
  onBusyChange?: (busy: boolean) => void;
}

/**
 * 「设置 → 工具能力 → 本机工具」里的 OfficeCLI 环境与技能卡片。
 *
 * 展示二进制版本、Skill 来源（内置基线 / 已升级版本）、Headless 浏览器与中文字体状态，
 * 提供一键安装/修复、检查更新、升级到最新版与进度回显。
 */
export function OfficeCliSettingsCard({ onBusyChange }: OfficeCliCardProps): React.JSX.Element {
  const [status, setStatus] = useState<OfficeCliStatusDto | null>(null);
  const [update, setUpdate] = useState<OfficeCliUpdateCheckDto | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<OfficeCliProgressEvent | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      const api = window.api?.officeCli;
      if (!api) throw new Error("OfficeCLI 接口不可用");
      const next = await api.status();
      if (mounted.current) setStatus(next);
    } catch (reason) {
      if (mounted.current) setError(`OfficeCLI 状态读取失败：${errorText(reason)}`);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const api = window.api?.officeCli;
    const off = api?.onProgress?.((event) => {
      if (mounted.current) setProgress(event);
    });
    return () => {
      mounted.current = false;
      off?.();
    };
  }, [refresh]);

  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  const run = async (kind: "install" | "update" | "upgrade"): Promise<void> => {
    const api = window.api?.officeCli;
    if (!api) { setError("OfficeCLI 接口不可用"); return; }
    setBusy(true);
    setMessage(null);
    setError(null);
    setProgress(null);
    try {
      if (kind === "update") {
        const checked = await api.checkUpdate();
        if (!mounted.current) return;
        setUpdate(checked);
        if (checked.error) setError(checked.error);
        else if (!checked.updateAvailable) setMessage(`已是最新版本 ${checked.currentVersion ?? ""}。`);
        else setMessage(`发现新版本 ${checked.latestVersion ?? ""}（当前 ${checked.currentVersion ?? "未安装"}）。`);
        return;
      }
      const result = kind === "install" ? await api.install() : await api.upgrade();
      if (!mounted.current) return;
      if (result.status) setStatus(result.status);
      if (result.update) setUpdate(result.update);
      (result.ok ? setMessage : setError)(result.ok ? result.message : (result.error ?? result.message));
    } catch (reason) {
      if (mounted.current) setError(`OfficeCLI 操作失败：${errorText(reason)}`);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const binary = status?.binary;
  const skill = status?.skill;
  const versionLabel = binary?.valid && binary.version
    ? `v${binary.version}${binary.source === "managed" ? "（MyBuddy 托管）" : "（系统 PATH）"}`
    : binary?.found && binary.problem
      ? `不可用：${binary.problem}`
      : "未安装";
  const skillLabel = skill?.source === "upgraded"
    ? `已升级版本 v${skill.version ?? "?"}`
    : skill?.source === "builtin"
      ? `内置基线 v${skill.version ?? "?"}`
      : "缺失";
  const busyAny = busy;

  return <div className="officecli-card" data-testid="officecli-card">
    <div className="officecli-card-head">
      <div>
        <div className="settings-row-label">OfficeCLI 环境与技能</div>
        <div className="settings-row-desc">内置 OfficeCLI 办公文档技能与托管二进制；支持按同一版本独立升级 Skill 与 CLI，不修改只读安装包。</div>
      </div>
      <span className={`capability-state capability-state--${status?.ready ? "ready" : "needs-configuration"}`}>
        {status?.ready ? "已就绪" : status?.binary.found ? "部分不可用" : "未安装"}
      </span>
    </div>
    <div className="officecli-status-grid">
      <div><span className="officecli-label">当前二进制</span><strong>{versionLabel}</strong>{binary?.path && <code>{binary.path}</code>}</div>
      <div><span className="officecli-label">Skill 来源</span><strong>{skillLabel}</strong>{skill?.path && <code>{skill.path}</code>}{skill?.detail && <small>{skill.detail}</small>}</div>
      <div>
        <span className="officecli-label">Headless 浏览器</span>
        <strong>{status?.browser.found ? "已检测" : "未检测"}</strong>
        {status?.browser.path ? <code>{status.browser.path}</code> : <small>{status?.browser.detail ?? "等待探测"}</small>}
      </div>
      <div>
        <span className="officecli-label">中文字体</span>
        <strong>{status?.cjkFonts.ok ? "可用" : "缺失/待确认"}</strong>
        <small>{status?.cjkFonts.detail ?? "等待探测"}</small>
      </div>
      <div><span className="officecli-label">LibreOffice (soffice)</span><strong>{status?.soffice.found ? "已检测" : "未检测（可选）"}</strong><small>{status?.soffice.detail}</small></div>
      <div><span className="officecli-label">OfficeCLI 插件</span><strong>{status?.plugins.ok ? "可读取" : "未就绪"}</strong><small>{status?.plugins.detail}</small></div>
    </div>
    {status?.pathEntries.length ? <div className="officecli-path"><span className="officecli-label">PATH 前置目录</span><code>{status.pathEntries.join(" · ")}</code></div> : null}
    <div className="officecli-actions">
      <button type="button" className="btn primary" disabled={busyAny} onClick={() => void run("install")}>{busyAny ? "处理中…" : "一键安装 / 修复环境"}</button>
      <button type="button" className="btn" disabled={busyAny} onClick={() => void run("update")}>检查更新</button>
      <button type="button" className="btn" disabled={busyAny} onClick={() => void run("upgrade")}>升级到最新版</button>
      <button type="button" className="btn" disabled={busyAny} onClick={() => void refresh()}>刷新状态</button>
    </div>
    {progress && <p className="settings-row-desc" role="status">进度：{progress.detail}{progress.phase === "done" ? "（完成）" : progress.phase === "error" ? "（失败）" : ""}</p>}
    {update && !update.error && <p className="settings-row-desc">远端版本：{update.latestTag ?? update.latestVersion ?? "未知"} · 本地：{update.currentVersion ?? "未安装"} · Skill：{update.skillVersion ?? "无"}</p>}
    {message && <p className="capability-check-result is-ok" role="status">{message}</p>}
    {error && <p className="capability-check-result is-error" role="alert">{error}</p>}
  </div>;
}
