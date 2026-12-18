import { useEffect, useRef, useState } from "react";
import type { MaterialRetrievalTestResult, MaterialRetrievalTestTarget } from "@shared/materialRetrieval";

/**
 * 资料检索只读自检条：向量化、混合检索、决策模型连通性。
 *
 * 与 Dots 常驻能力共用同一套 resident-test 样式：一个按钮 + 状态徽章 + 可展开的逐项明细，
 * 新增自检点只加 target，不再各写一套面板。底部那句「全程只读」是承诺，不是装饰：
 * 主进程侧的探针不写设置、不动索引、不发送任何资料片段。
 */
export default function MaterialRetrievalTestBar({ target, label, disabled }: {
  target: MaterialRetrievalTestTarget;
  label?: string;
  disabled?: boolean;
}) {
  const [result, setResult] = useState<MaterialRetrievalTestResult>();
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  // 测试是异步的：用户切走设置页后组件已卸载，回写状态纯属浪费（React 18 起也不报错，但没必要）。
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const run = async (): Promise<void> => {
    const api = window.api?.materialRetrieval;
    if (!api || testing) return;
    setTesting(true);
    setError("");
    try {
      const next = await api.test(target);
      if (!alive.current) return;
      setResult(next);
      // 失败直接展开明细；全绿时保持收起，少一次点击。
      setOpen(!next.ok);
    } catch {
      if (alive.current) setError("测试请求失败，请确认 MyBuddy 主进程仍在运行后重试。");
    } finally {
      if (alive.current) setTesting(false);
    }
  };

  return <div className="resident-test" data-material-retrieval-target={target}>
    <div className="resident-test-actions">
      <button type="button" className="btn" disabled={disabled || testing} onClick={() => void run()}>
        {testing ? "测试中…" : label ? `测试「${label}」` : "立即测试"}
      </button>
      {result && <span className={`resident-test-badge is-${result.ok ? "pass" : "fail"}`} role="status">
        {result.ok ? "✓ 通过" : "✕ 失败"} · {result.durationMs}ms
      </span>}
      {result && <span className="settings-field-hint">{result.summary}</span>}
      {result?.reused && <span className="settings-field-hint" role="status">复用正在进行中的同项测试</span>}
      {result && result.details.length > 0 && <button type="button" className="btn"
        aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "收起详情" : "查看详情"}</button>}
    </div>
    {error && <p role="alert">{error}</p>}
    {result && open && <div className="resident-test-panel">
      <ul className="resident-test-checks">
        {result.details.map(item => <li key={item.label} data-ok={item.ok}>
          <span aria-hidden>{item.ok ? "✓" : "✕"}</span> <strong>{item.label}</strong> {item.detail}
        </li>)}
      </ul>
      <p className="settings-field-hint">
        全程只读，不改动任何设置与索引{result.reused ? "（本次复用前一次仍在进行的测试结果）" : ""}
      </p>
    </div>}
  </div>;
}
