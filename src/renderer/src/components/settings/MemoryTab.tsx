import { useEffect, useRef, useState } from "react";
import { useAppStore } from "@/store/appStore";
import "./Memory.css";
import type { AutomaticRecallMode, AutomaticRecallReceipt } from "@shared/memory-kernel";
import MemoryKernelExplorer from "./MemoryKernelExplorer";

const RECALL_MODE: Record<AutomaticRecallMode, string> = {
  hybrid: "已执行语义和关键词检索", off: "开关关闭，使用关键词", "short-query": "输入较短，使用关键词",
  unavailable: "语义检索不可用，已回退到关键词", disabled: "记忆已停用", "no-budget": "本轮没有记忆上下文预算",
};

const MEMORY_SUBTABS = [
  { id: "browse", label: "全部记忆" },
  { id: "public", label: "公共记忆" },
  { id: "settings", label: "设置" },
] as const;

type MemorySubTab = (typeof MEMORY_SUBTABS)[number]["id"];

function Toggle({
  on,
  onChange,
  disabled,
  label,
}: {
  on: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label: string;
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={`switch ${on ? "on" : ""}`}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onChange(!on);
      }}
    />
  );
}

function Row({
  label,
  desc,
  children,
}: {
  label: React.ReactNode;
  desc?: React.ReactNode;
  children?: React.ReactNode;
}): React.JSX.Element {
  return (
    <div className="settings-row">
      <div>
        <div className="settings-row-label">{label}</div>
        {desc && <div className="settings-row-desc">{desc}</div>}
      </div>
      {children}
    </div>
  );
}

export default function MemoryTab(): React.JSX.Element {
  const tasks = useAppStore((s) => s.tasks);
  const [subTab, setSubTab] = useState<MemorySubTab>("browse");
  const [semantic, setSemantic] = useState<boolean | null>(null);
  const [receipt, setReceipt] = useState<AutomaticRecallReceipt | undefined>();
  const [receiptLoaded, setReceiptLoaded] = useState(false);
  const [receiptRefresh, refreshReceipt] = useState(0);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const settingsReadVersion = useRef(0);
  const settingsSaving = useRef(false);
  const [status, setStatus] = useState("");

  useEffect(() => {
    if (settingsSaving.current) return;
    const request = ++settingsReadVersion.current;
    let cancelled = false;
    void window.api?.agent?.getAppSettings?.().then((settings) => {
      if (settings && !cancelled && request === settingsReadVersion.current) {
        setEnabled(settings.memoryEnabled !== false);
        setSemantic(settings.automaticSemanticRecall !== false);
      }
    }).catch((error) => { if (!cancelled && request === settingsReadVersion.current) setStatus(error instanceof Error ? error.message : String(error)); });
    return () => { cancelled = true; };
  }, [subTab]);

  useEffect(() => {
    if (subTab !== "settings") return;
    let active = true;
    void window.api?.memory?.stats().then(stats => {
      if (active) { setReceipt(stats.latestAutomaticRecall); setReceiptLoaded(true); }
    }).catch(error => { if (active) setStatus(error instanceof Error ? error.message : String(error)); });
    return () => { active = false; };
  }, [subTab, receiptRefresh]);

  const persistEnabled = async (v: boolean, key: "memoryEnabled" | "automaticSemanticRecall" = "memoryEnabled"): Promise<void> => {
    if (settingsSaving.current || enabled === null) return;
    settingsSaving.current = true;
    settingsReadVersion.current += 1;
    const setValue = key === "memoryEnabled" ? setEnabled : setSemantic;
    const previous = key === "memoryEnabled" ? enabled : semantic;
    setValue(v);
    setBusy(true);
    try {
      if (!window.api?.agent?.updateAppSettings) throw new Error("设置服务尚未就绪");
      await window.api.agent.updateAppSettings({ [key]: v });
      setStatus(key === "automaticSemanticRecall" ? "已保存，下条新消息生效。" : v ? "记忆已开启：新对话会自动提取并加载记忆" : "记忆已关闭：不会提取或加载，已有内容仍保留");
    } catch (error) {
      setValue(previous);
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      settingsSaving.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="memory-tab">
      <div className="memory-toolbar" role="tablist" aria-label="记忆子页">
        {MEMORY_SUBTABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={subTab === tab.id}
            className={`btn ${subTab === tab.id ? "primary" : ""}`}
            onClick={() => {
              setSubTab(tab.id);
              setStatus("");
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {status && subTab === "settings" ? <div className="memory-status" role="status">{status}</div> : null}

      {subTab === "browse" && <MemoryKernelExplorer />}
      {subTab === "public" && <MemoryKernelExplorer fixedScope={{ scopeType: "global" }} />}

      {subTab === "settings" && (
        <div className="memory-tab-scroll">
          <div className="settings-row-desc" style={{ marginBottom: 12 }}>
            MyBuddy 可从对话中记住稳定偏好和约定，并在后续回答中使用。相关内容会发送给你选择的模型；开启外部访问后，获得授权的应用也可在授权范围内读取。
          </div>
          <Row
            label="使用记忆"
            desc="每轮成功结束后在后台提炼，并在后续对话中使用相关记忆。关闭后停止提炼和加载，已有记录仍可查看。"
          >
            <Toggle label="使用记忆" on={enabled === true} disabled={busy || enabled === null} onChange={(value) => void persistEnabled(value)} />
          </Row>
          <Row label="对话自动语义回忆" desc="新消息会按意思查找相关记忆。关闭后，自动回忆使用关键词。">
            <Toggle label="对话自动语义回忆" on={semantic === true && enabled === true} disabled={busy || enabled !== true || semantic === null} onChange={value => void persistEnabled(value, "automaticSemanticRecall")} />
          </Row>
          <details className="memory-recall-receipt" onToggle={event => { if (event.currentTarget.open) refreshReceipt(n => n + 1); }}>
            <summary>查看最近一次对话回忆</summary>
            <div className="memory-recall-receipt-body" role="status">
              {receipt ? <>
                <span>{new Date(receipt.at).toLocaleTimeString()} · {tasks.find(task => task.id === receipt.taskId)?.title ?? receipt.taskId}</span>
                <span>{RECALL_MODE[receipt.mode]} · 模型请求含 {receipt.semanticSources.length} 条本轮语义命中的记忆</span>
                {receipt.mode === "unavailable" && <button type="button" className="btn btn-sm" onClick={() => setSubTab("browse")}>检查语义索引</button>}
                {receipt.semanticSources.length > 0 && <div className="memory-toolbar">{receipt.semanticSources.map(source =>
                  <span key={source.id} className="btn btn-sm">记忆 {source.id.slice(-8)} · v{source.revision}</span>)}</div>}
              </> : receiptLoaded ? "本次启动后暂无普通对话请求记录。" : "正在读取…"}
              <button type="button" className="btn btn-sm" onClick={() => refreshReceipt(n => n + 1)}>刷新回忆记录</button>
            </div>
          </details>
          {enabled === false && (
            <div className="memory-disabled-notice">记忆当前已停用。已有记录不会删除，你仍可在「记忆」页查看和整理。</div>
          )}

          <div className="memory-panel">
            <div className="memory-panel-head">
              <div>
                <div className="settings-section-title">记忆管理</div>
                <div className="settings-row-desc">
                  在「全部记忆」里查看、编辑或删除各个范围的记忆，包括每个任务的全局偏好。删除条目不可撤销；原始对话、技能文件和审核快照仍保留，失效的派生内容不会用于记忆上下文。
                </div>
              </div>
            </div>
            <button type="button" className="btn" onClick={() => setSubTab("browse")}>管理记忆</button>
          </div>
        </div>
      )}
    </div>
  );
}
