import { useState } from "react";
import type { DotsResidentTestResult } from "@shared/dots-resident-test";
import { DotsResidentCard } from "@mybuddy/shared/components/dots/DotsResidentCard";

const STATUS_LABEL = { pass: "通过", warn: "警告", fail: "失败" } as const;
const STATUS_ICON = { pass: "✓", warn: "!", fail: "✕" } as const;

/**
 * 常驻能力「立即测试」按钮 + 内联结果面板。
 *
 * 所有常驻能力共用这一个组件：点击后走 dots-resident:test，回执里带状态、耗时、一句话结论、
 * 逐项检查和最多 3 条真实样例。这样新增能力不需要再写一套测试面板。
 */
export default function ResidentCapabilityTestBar({ capabilityId, targetId, label, disabled }: {
  capabilityId: string;
  targetId?: string;
  label?: string;
  disabled?: boolean;
}) {
  const [result, setResult] = useState<DotsResidentTestResult>();
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);

  const run = async (): Promise<void> => {
    const api = window.api?.dotsResident;
    if (!api || testing) return;
    setTesting(true);
    setError("");
    try {
      const next = await api.test({ capabilityId, ...(targetId ? { targetId } : {}) });
      setResult(next);
      // 不通过或读到了样例时直接展开，省一次点击；全绿的「无需操作」才保持收起。
      setOpen(next.status !== "pass" || next.samples.length > 0);
    } catch {
      setError("测试请求失败，请确认 MyBuddy 主进程仍在运行后重试。");
    } finally {
      setTesting(false);
    }
  };

  return <div className="resident-test" data-capability={capabilityId} data-target={targetId}>
    <div className="resident-test-actions">
      <button type="button" className="btn" disabled={disabled || testing} onClick={() => void run()}>
        {testing ? "测试中…" : label ? `测试「${label}」` : "立即测试"}
      </button>
      {result && <span className={`resident-test-badge is-${result.status}`} role="status">
        {STATUS_ICON[result.status]} {STATUS_LABEL[result.status]} · {result.latencyMs}ms
      </span>}
      {result && <span className="settings-field-hint">{result.summary}</span>}
      {result && (result.checks.length > 0 || result.samples.length > 0) && <button type="button" className="btn"
        aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "收起详情" : "查看详情"}</button>}
    </div>
    {error && <p role="alert">{error}</p>}
    {result && open && <div className="resident-test-panel">
      {/* 与对话里同一张卡：测试读到的就是用户之后会看到的那张，不是另一套预览。 */}
      {result.card && <div className="resident-test-card-preview">
        <DotsResidentCard card={result.card} />
      </div>}
      {result.checks.length > 0 && <ul className="resident-test-checks">
        {result.checks.map(check => <li key={check.name} data-ok={check.ok}>
          <span aria-hidden>{check.ok ? "✓" : "✕"}</span> <strong>{check.name}</strong> {check.detail}
        </li>)}
      </ul>}
      {result.samples.length > 0 && <ul className="resident-test-samples">
        {result.samples.map((sample, index) => <li key={`${sample.title}-${index}`}>
          <div><strong>{sample.title}</strong>{sample.subtitle && <div className="settings-field-hint">{sample.subtitle}</div>}</div>
          {sample.url && <a href={sample.url} target="_blank" rel="noreferrer noopener">打开链接</a>}
        </li>)}
      </ul>}
      {result.samples.length === 0 && <p className="settings-field-hint">这次没有读到样例内容。</p>}
      {result.remediation && <p className="resident-test-remediation" role="status">{result.remediation}</p>}
      <p className="settings-field-hint">测试时间 {new Date(result.testedAt).toLocaleString()} · 全程只读，不改动任何数据</p>
    </div>}
  </div>;
}
