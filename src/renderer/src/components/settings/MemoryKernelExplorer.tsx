import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import CreateScopedMemory from "./CreateScopedMemory";
import { KIND_LABEL, SCOPE_LABEL, STATUS_LABEL, OP_LABEL } from "./memoryScopeLabels";
import PublicMemorySharing from "./PublicMemorySharing";
import type {
  MemoryCandidateDto,
  MemoryIndexIssue,
  MemoryIndexResult,
  MemoryKind,
  MemoryKernelStats,
  MemoryRecordDto,
  MemoryRevisionDto,
  MemoryScopeDto,
  MemoryScopeType,
  MemoryStatus,
  MemoryUpdateRequest,
} from "@shared/memory-kernel";
import { MEMORY_CONTENT_MAX_CHARS, MEMORY_TITLE_MAX_CHARS } from "@shared/memory-kernel";
import ConfirmDialog from "@/components/common/ConfirmDialog";
import MemoryL0Explorer from "./MemoryL0Explorer";
import { useTextPrompt } from "@/components/common/useTextPrompt";
import { useAppStore } from "@/store/appStore";
import { DOTS_TASK_ID } from "@shared/dots";

function fmt(ts?: number): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const opts: Intl.DateTimeFormatOptions = { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = "numeric";
  return new Intl.DateTimeFormat("zh-CN", opts).format(d);
}

type MemoryLayer = "l1" | "l0";
const fixedScopeNames: Record<MemoryScopeType, string> = {
  global: "全局", workspace: "此工作空间", project: "此项目", task: "此任务",
  bot: "此 Bot", team: "此团队", conversation: "本次对话", work: "此事项",
};

/** Unified Memory Kernel manager: inspect, edit and delete memories across scopes. */
export default function MemoryKernelExplorer({ focusMemoryId, fixedScope }: {
  focusMemoryId?: string | null; fixedScope?: { scopeType: MemoryScopeType; scopeId?: string };
}): React.JSX.Element {
  const fixedType = fixedScope?.scopeType;
  const fixedId = fixedScope?.scopeId;
  const scopeName = fixedType ? fixedScopeNames[fixedType] : undefined;
  const spaces = useAppStore((s) => s.spaces);
  const projects = useAppStore((s) => s.projects);
  const tasks = useAppStore((s) => s.tasks);
  async function openSourceTask(id: string) {
    const store = useAppStore.getState();
    try {
      if (id === DOTS_TASK_ID) await store.openDots();
      else store.setActiveTask(id);
      if (useAppStore.getState().activeTaskId === id) store.setSettingsOpen(false);
    } catch (error) { setStatus(String(error)); }
  }
  const [layer, setLayer] = useState<MemoryLayer>("l1");
  const [l0FocusId, setL0FocusId] = useState<string | null>(null);
  const [l0ResetVersion, setL0ResetVersion] = useState(0);
  const [confirmDeleteAllTurns, setConfirmDeleteAllTurns] = useState(false);
  const [records, setRecords] = useState<MemoryRecordDto[]>([]);
  const [stats, setStats] = useState<MemoryKernelStats | null>(null);
  const [review, setReview] = useState<MemoryCandidateDto[]>([]);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [scope, setScope] = useState("all");
  const [kind, setKind] = useState("all");
  const [lifecycle, setLifecycle] = useState("active");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [history, setHistory] = useState<MemoryRevisionDto[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | MemoryIndexResult | { issue: MemoryIndexIssue }>("");
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [pendingDelete, setPendingDelete] = useState<{ ids: string[]; label: string } | null>(null);
  const [pendingDetach, setPendingDetach] = useState<MemoryScopeDto | null>(null);
  const [promoteType, setPromoteType] = useState<"global" | "workspace" | "project">("global");
  const [promoteTarget, setPromoteTarget] = useState("");
  const { requestText, textPromptDialog } = useTextPrompt();
  const selectedIdRef = useRef<string | null>(null);
  const recordRequestRef = useRef(0);
  const loadRequestRef = useRef(0);

  const select = useCallback((id: string): void => {
    if (selectedIdRef.current === id) return;
    selectedIdRef.current = id;
    setSelectedId(id);
    setHistory([]);
  }, []);

  const clearSelection = useCallback((): void => {
    selectedIdRef.current = null;
    setSelectedId(null);
    setHistory([]);
  }, []);

  const replaceRecords = useCallback((items: MemoryRecordDto[]): void => {
    setRecords(items);
    const current = selectedIdRef.current;
    if (current && items.some(item => item.id === current)) return;
    if (current) clearSelection();
  }, [clearSelection]);

  const fetchRecords = useCallback(async (): Promise<MemoryRecordDto[]> => {
    const api = window.api?.memory;
    if (!api) return [];
    const items = await api.list({
      query: debouncedQuery || undefined,
      scopeType: fixedType ? fixedType : scope === "all" ? undefined : (scope as MemoryScopeType),
      scopeId: fixedId,
      kind: kind === "all" ? undefined : (kind as MemoryKind),
      status: lifecycle === "all" ? undefined : (lifecycle as MemoryStatus),
      limit: 500,
    });
    return fixedType ? items.filter(item => item.scopes.some(s => s.scopeType === fixedType && (s.scopeId ?? undefined) === fixedId)) : items;
  }, [debouncedQuery, scope, kind, lifecycle, fixedType, fixedId]);

  const fetchRecordsRef = useRef(fetchRecords);
  useEffect(() => { fetchRecordsRef.current = fetchRecords; }, [fetchRecords]);

  const load = useCallback(async (): Promise<void> => {
    const api = window.api?.memory;
    if (!api) {
      setLoadError("记忆服务未连接。");
      return;
    }
    const request = ++loadRequestRef.current;
    const recordRequest = ++recordRequestRef.current;
    setLoading(true);
    setLoadError("");
    setRefreshVersion((v) => v + 1);
    try {
      const [items, nextStats, reviewItems] = await Promise.all([
        fetchRecordsRef.current(),
        api.stats(),
        fixedType ? Promise.resolve([]) : api.candidates("needs_review", 100),
      ]);
      if (request !== loadRequestRef.current) return;
      if (recordRequest === recordRequestRef.current) replaceRecords(items);
      setStats(nextStats);
      setReview(reviewItems);
    } catch (error) {
      if (request === loadRequestRef.current) setLoadError(error instanceof Error ? error.message : String(error));
    } finally {
      if (request === loadRequestRef.current) setLoading(false);
    }
  }, [fixedType, replaceRecords]);

  useEffect(() => { void load(); return () => { loadRequestRef.current++; recordRequestRef.current++; }; }, [load]);

  useEffect(() => {
    let cancelled = false;
    const request = ++recordRequestRef.current;
    fetchRecords()
      .then((items) => { if (!cancelled && request === recordRequestRef.current) replaceRecords(items); })
      .catch((error) => { if (!cancelled && request === recordRequestRef.current) setStatus(error instanceof Error ? error.message : String(error)); });
    return () => { cancelled = true; };
  }, [fetchRecords, replaceRecords]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = window.api?.db?.onMemoryChanged?.(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => void load(), 350);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe?.();
    };
  }, [load]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => clearTimeout(timer);
  }, [query]);

  const selected = records.find((item) => item.id === selectedId) ?? null;
  const recordFiltered = Boolean(debouncedQuery) || scope !== "all" || kind !== "all";
  const filtering = recordFiltered || lifecycle !== "all";
  const listIsPartial = filtering || (stats?.total ?? 0) > records.length;

  useEffect(() => {
    let cancelled = false;
    setHistory([]);
    if (!selectedId) return;
    void window.api?.memory?.history(selectedId).then((items) => {
      if (!cancelled && selectedIdRef.current === selectedId) setHistory(items);
    }).catch(() => { /* The record remains readable when revision history is unavailable. */ });
    return () => { cancelled = true; };
  }, [selectedId, selected?.updatedAt, refreshVersion]);

  const openL1Memory = useCallback(async (id: string): Promise<void> => {
    recordRequestRef.current++;
    selectedIdRef.current = id;
    setSelectedId(id);
    setHistory([]);
    setLayer("l1");
    setQuery("");
    setDebouncedQuery("");
    setScope("all");
    setKind("all");
    setLifecycle("all");
    try {
      const memory = await window.api?.memory?.get(id);
      if (selectedIdRef.current !== id) return;
      if (!memory || (fixedType && !memory.scopes.some(s => s.scopeType === fixedType && (s.scopeId ?? undefined) === fixedId))) { clearSelection(); setStatus("来源记忆已删除，历史候选仅保留审核快照。"); return; }
      setRecords((current) => [memory, ...current.filter((item) => item.id !== id)]);
    } catch (error) {
      if (selectedIdRef.current === id) setStatus(error instanceof Error ? error.message : String(error));
    }
  }, [clearSelection, fixedType, fixedId]);

  useEffect(() => { if (focusMemoryId) void openL1Memory(focusMemoryId); }, [focusMemoryId, openL1Memory]);

  const openL0Evidence = (turnId: string): void => {
    setL0FocusId(turnId);
    setLayer("l0");
  };

  const promoteChoices = useMemo((): Array<{ id: string; label: string }> => {
    if (!selected || promoteType === "global") return [];
    const bound = new Set(selected.scopes.map((s) => `${s.scopeType}:${s.scopeId ?? ""}`));
    if (promoteType === "workspace") {
      return spaces
        .filter((s) => !(Boolean((s as { effectiveArchived?: boolean }).effectiveArchived ?? s.archived)) && !bound.has(`workspace:${s.id}`))
        .map((s) => ({ id: s.id, label: s.name }));
    }
    return projects
      .filter((p) => !p.archived && !bound.has(`project:${p.id}`))
      .map((p) => ({ id: p.id, label: p.name }));
  }, [selected, promoteType, spaces, projects]);

  const alreadyGlobal = Boolean(selected?.scopes.some((s) => s.scopeType === "global"));

  const selectedShared = Boolean(fixedType && selected?.scopes.some((s) => s.scopeType !== fixedType || (s.scopeId ?? undefined) !== fixedId));

  const editSelected = async (): Promise<void> => {
    if (!selected || busy || selectedShared) return;
    const title = await requestText({
      title: "编辑记忆",
      label: "标题",
      initialValue: selected.title,
      multiline: false,
      allowEmpty: false,
      maxLength: MEMORY_TITLE_MAX_CHARS,
      confirmLabel: "下一步",
    });
    if (title === null) return;
    const content = await requestText({
      title: "编辑记忆",
      label: "内容（可留空）",
      initialValue: selected.content,
      multiline: true,
      allowEmpty: true,
      maxLength: MEMORY_CONTENT_MAX_CHARS,
      confirmLabel: "保存",
    });
    if (content === null) return;
    setBusy(true);
    try {
      await window.api?.memory?.update({
        id: selected.id,
        title: title.trim(),
        content: content.trim(),
        changedBy: "manual",
        changeReason: "settings memory manager edit",
      });
      setStatus("记忆已更新。");
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const patchSelected = async (patch: Partial<Pick<MemoryUpdateRequest, "kind" | "status">>): Promise<void> => {
    if (!selected || busy || selectedShared) return;
    setBusy(true);
    try {
      await window.api?.memory?.update({ id: selected.id, ...patch, changedBy: "manual", changeReason: "settings memory manager field edit" });
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const scopeDisplayName = (s: { scopeType: MemoryScopeType; scopeId?: string }): string => {
    if (!s.scopeId) return "";
    if (s.scopeType === "workspace") return spaces.find((item) => item.id === s.scopeId)?.name ?? s.scopeId;
    if (s.scopeType === "project") return projects.find((item) => item.id === s.scopeId)?.name ?? s.scopeId;
    if (s.scopeType === "task") return s.scopeId === DOTS_TASK_ID ? "Dots" : tasks.find((item) => item.id === s.scopeId)?.title ?? s.scopeId;
    return s.scopeId;
  };

  const detachScopeBinding = async (s: MemoryScopeDto): Promise<void> => {
    if (!selected || busy) return;
    setBusy(true);
    try {
      const result = await window.api?.memory?.detachScope(selected.id, s.scopeType, s.scopeId);
      if (result?.forgotten) {
        clearSelection();
        setStatus("已移除最后的作用域，记忆已硬删除。");
      } else {
        setStatus("作用域绑定已移除。");
      }
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const requestDetach = (s: MemoryScopeDto): void => {
    if (!selected) return;
    if (selected.scopes.length <= 1) setPendingDetach(s);
    else void detachScopeBinding(s);
  };

  const retryFailed = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const reset = (await window.api?.memory?.retryFailedTurns()) ?? 0;
      setStatus(reset > 0 ? `已重新排队 ${reset} 条失败对话，正在后台重试。` : "没有可重试的对话；回收区任务和已归档项目不会提炼。");
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const extractPending = async (): Promise<void> => {
    const api = window.api?.memory;
    if (busy || !api) return;
    setBusy(true);
    setStatus("正在处理待提炼对话…回收区任务和已归档项目会跳过。");
    try {
      const result = await api.extractPendingTurns();
      setStatus(`${result.interrupted ? "处理已中断" : "处理完成"}：提炼 ${result.processedTurns} 条，失败 ${result.failedTurns} 条，跳过 ${result.skippedTasks} 个不可提炼任务。`);
      await load();
    } catch (error) { setStatus(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };

  const promoteSelected = async (): Promise<void> => {
    if (!selected || busy) return;
    if (promoteType !== "global" && !promoteTarget) return;
    setBusy(true);
    try {
      await window.api?.memory?.promote(selected.id, promoteType, promoteType === "global" ? undefined : promoteTarget);
      setPromoteTarget("");
      setStatus("作用域已更新。");
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const deleteAllTurns = async (): Promise<void> => {
    const api = window.api?.memory;
    if (busy || !api) return;
    setConfirmDeleteAllTurns(false);
    setBusy(true);
    try {
      const deleted = await api.deleteAllTurns();
      setL0FocusId(null);
      setL0ResetVersion((version) => version + 1);
      setStatus(`已删除全部 ${deleted} 条对话来源。已生成记忆及其证据摘录仍保留。`);
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const deleteSelectedTurns = async (ids: string[]): Promise<boolean> => {
    const api = window.api?.memory;
    if (busy || !api || !ids.length) return false;
    setBusy(true);
    try {
      const deleted = await api.deleteTurns(ids);
      if (l0FocusId && ids.includes(l0FocusId)) setL0FocusId(null);
      setStatus(`已删除 ${deleted} 条选中的对话来源。已生成记忆及其证据摘录仍保留。`);
      await load();
      return true;
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const runCandidateDecision = async (id: string, action: "approve" | "reject"): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await window.api?.memory?.resolveCandidate(id, action);
      if (result?.status === "committed") setStatus("候选已批准并写入记忆。");
      else if (result?.status === "rejected") setStatus(action === "approve" ? "与现有记忆重复，候选已按重复关闭。" : "候选已拒绝。");
      else setStatus("候选仍需复核。");
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const deleteMemories = async (ids: string[]): Promise<void> => {
    if (busy || ids.length === 0) return;
    setBusy(true);
    try {
      if (fixedType) {
        for (const id of ids) await window.api?.memory?.detachScope(id, fixedType, fixedId);
      } else await window.api?.memory?.forget(ids);
      clearSelection();
      setStatus(fixedType ? `已从${scopeName}移除记忆，其他作用域的记忆不受影响。` : ids.length === 1 ? "记忆已硬删除。" : "已硬删除 " + ids.length + " 条记忆。");
      await load();
    } catch (error) {
      setStatus(error instanceof Error ? error.message : String(error));
      await load();
    } finally {
      setPendingDelete(null);
      setBusy(false);
    }
  };

  const reindex = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setStatus("正在补齐语义索引…");
    try {
      const api = window.api?.memory;
      if (!api?.reindexSemantic) throw new Error("记忆服务连接不可用，请重新打开设置后重试。");
      setStatus(await api.reindexSemantic());
    } catch (error) {
      setStatus({ issue: { kind: "runtime", detail: error instanceof Error ? error.message : String(error) } });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-section memory-explorer">
      {!fixedType && <div className="memory-overview" aria-label="记忆概览">
        <div><strong>{stats?.active ?? 0}</strong><span>有效记忆</span></div>
        <div><strong>{Math.max(0, (stats?.total ?? 0) - (stats?.active ?? 0))}</strong><span>历史记录</span></div>
        <div><strong>{stats?.candidates?.["needs_review"] ?? review.length}</strong><span>待复核</span></div>
      </div>}
      {fixedType ? <div className="settings-section-head"><div>
          <div className="settings-section-title">{`${scopeName}的记忆`}</div>
          <div className="settings-section-desc">
            只有明确共享的条目会供 Bot 和团队读取；旧全局记忆默认不共享。这里也是普通任务常驻注入的全局偏好来源。
          </div>
        </div></div> : <div className="settings-section-head"><div>
          <div className="settings-section-title">记忆内容与来源</div>
          <div className="settings-section-desc">默认查看有效记忆。原始对话、证据和历史版本保留，可随时追溯。</div>
        </div></div>}
      <div className="settings-section-card" style={{ padding: 12 }}>
        <div className="memory-toolbar" role="tablist" aria-label="记忆层级">
          <button type="button" role="tab" aria-selected={layer === "l1"} className="btn" onClick={() => setLayer("l1")}>记忆条目 · {stats?.total ?? records.length}</button>
          <button type="button" role="tab" aria-selected={layer === "l0"} className="btn" onClick={() => setLayer("l0")}>对话来源 · {stats?.l0Turns ?? 0}</button>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 10 }}>
          {layer === "l0" ? <span className="memory-count">待提炼 {stats?.pendingTurns ?? 0}</span> : null}
          {layer === "l0" && (stats?.failedTurns ?? 0) > 0 ? <span className="memory-count">失败 {stats?.failedTurns}</span> : null}
          {layer === "l1" && (stats?.candidates?.["needs_review"] ?? review.length) > 0 ? (
            <span className="memory-count">待复核 {stats?.candidates?.["needs_review"] ?? review.length}</span>
          ) : null}
          <span style={{ flex: 1 }} />
          {layer === "l1" ? (
            <>
              {fixedType && <CreateScopedMemory key={fixedType + ":" + fixedId} scopeType={fixedType} scopeId={fixedId} onChanged={load} />}
              {!fixedType && <button type="button" className="btn" disabled={busy} onClick={() => void reindex()}>{typeof status !== "string" && status.issue ? "重试语义索引" : "补齐语义索引"}</button>}
              <button
                type="button"
                className="btn danger"
                disabled={busy || loading || records.length === 0}
                onClick={() => setPendingDelete({
                  ids: records.map((item) => item.id),
                  label: listIsPartial ? "当前筛选结果 " + records.length + " 条记忆" : "全部 " + records.length + " 条记忆",
                })}
              >
                {fixedType ? `清除${scopeName}的记忆` : listIsPartial ? "删除筛选结果" : "删除全部记忆条目"}
              </button>
            </>
          ) : null}
          {layer === "l0" && (stats?.failedTurns ?? 0) > 0 ? (
            <button type="button" className="btn" disabled={busy} onClick={() => void retryFailed()}>重试失败提炼</button>
          ) : null}
          {layer === "l0" && (stats?.pendingTurns ?? 0) > 0 && <button type="button" className="btn" disabled={busy} onClick={() => void extractPending()}>处理待提炼对话</button>}
          {layer === "l0" && <button type="button" className="btn danger" disabled={busy || loading || !stats?.l0Turns} onClick={() => setConfirmDeleteAllTurns(true)}>删除全部对话来源</button>}
          <button type="button" className="btn" disabled={busy || loading} onClick={() => void load()}>{loading ? "刷新中…" : "刷新"}</button>
        </div>

        {loadError && <div className="memory-status" role="alert">读取记忆失败。{loadError}</div>}
        {typeof status === "string" ? status && <div className="memory-status" role="status">{status}</div>
          : <div className="memory-status" role="status">{status.issue ? `语义索引：${status.issue.detail}` : `语义索引新增 ${"indexed" in status ? status.indexed : 0} 条，已有 ${"current" in status ? status.current : 0} 条`}</div>}

        {layer === "l0" ? (
          <MemoryL0Explorer key={l0ResetVersion} focusTurnId={l0FocusId} refreshVersion={refreshVersion} busy={busy} onDeleteTurns={deleteSelectedTurns} onOpenMemory={(id) => void openL1Memory(id)} />
        ) : null}

        <div style={{ display: layer === "l1" ? "block" : "none", marginBottom: 10 }}>
          {!fixedType && <div className="memory-scope-filter">
            <label htmlFor="memory-scope-filter">浏览范围</label>
            <select id="memory-scope-filter" className="new-project-input" aria-label="筛选记忆范围" value={scope} onChange={(event) => setScope(event.target.value)}>
              <option value="all">全部范围 · {stats?.total ?? records.length}</option>
              <option value="global">全局 · {stats?.byScope?.global ?? 0}</option>
              <option value="project">项目 · {stats?.byScope?.project ?? 0}</option>
              <option value="workspace">工作空间 · {stats?.byScope?.workspace ?? 0}</option>
              <option value="task">任务级 · {stats?.byScope?.task ?? 0}</option>
              <option value="bot">Bot 私人记忆 · {stats?.byScope?.bot ?? 0}</option>
              {(["team", "conversation", "work"] as const).map(type => <option key={type} value={type}>{SCOPE_LABEL[type]} · {stats?.byScope?.[type] ?? 0}</option>)}
            </select>
          </div>}
          <div className="memory-filters">
            <input
              className="new-project-input"
              aria-label="搜索记忆条目"
              value={query}
              placeholder={fixedType ? `搜索${scopeName}的记忆` : "搜索全部记忆条目"}
              onChange={(event) => setQuery(event.target.value)}
            />
            <select className="new-project-input" aria-label="筛选记忆类型" value={kind} onChange={(event) => setKind(event.target.value)}>
              <option value="all">全部类型</option>
              {Object.entries(KIND_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <select className="new-project-input" aria-label="筛选记忆状态" value={lifecycle} onChange={(event) => setLifecycle(event.target.value)}>
              <option value="all">全部状态</option>
              {Object.entries(STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
        </div>

        <div className="memory-split" style={{ display: layer === "l1" ? undefined : "none", minHeight: records.length ? 220 : undefined }}>
          <div className="memory-record-list">
            {records.length === 0 ? (
              <div className="memory-empty" style={{ padding: 14 }}>
                {loading ? "正在读取记忆…" : loadError ? "可点击刷新重试。" : "没有符合筛选条件的记忆。"}
              </div>
            ) : records.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => select(item.id)}
                className={`memory-record-row ${selectedId === item.id ? "active" : ""}`}
                aria-pressed={selectedId === item.id}
              >
                <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 3 }}>
                  <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.title}</strong>
                  <span style={{ flex: 1 }} />
                  <span className="memory-source manual">{KIND_LABEL[item.kind] ?? item.kind}</span>
                </div>
                {item.content && <div className="memory-record-excerpt">{item.content}</div>}
                <div className="settings-row-desc" style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {item.scopes.map((s) => `${SCOPE_LABEL[s.scopeType] ?? s.scopeType}${s.scopeId ? "·" + scopeDisplayName(s) : ""}${s.binding === "promoted" ? "↑" : ""}`).join(" · ")} · {STATUS_LABEL[item.status] ?? item.status} · {fmt(item.updatedAt)}
                </div>
              </button>
            ))}
            {records.length >= 500 ? <div className="settings-row-desc" style={{ padding: "6px 10px" }}>结果已达 500 条上限，请用筛选缩小范围</div> : null}
          </div>

          <div className="memory-record-detail">
            {!selected ? (
              records.length > 0 ? <div className="memory-empty">选择一条记忆查看来源、证据与修改历史。</div> : null
            ) : (
              <>
                <div className="memory-record-detail-header">
                  <div className="memory-record-detail-title">{selected.title}</div>
                  <div className="memory-record-detail-actions">
                  <button type="button" className="btn" disabled={busy || selectedShared} onClick={() => void editSelected()}>编辑</button>
                  <button
                    type="button"
                    className="btn danger"
                    disabled={busy}
                    onClick={() => setPendingDelete({ ids: [selected.id], label: "记忆「" + selected.title + "」" })}
                  >
                    删除
                  </button>
                  </div>
                </div>
                {selectedShared && <p className="settings-row-desc">这条记忆还有其他归属。请在全局记忆设置中修改正文。</p>}
                {selected.scopes.some(s => s.scopeType === "global") && <PublicMemorySharing memory={selected} disabled={busy || selectedShared} onChanged={load} />}
                {selected.content ? <div style={{ whiteSpace: "pre-wrap", marginBottom: 9 }}>{selected.content}</div> : null}
                <div className="settings-row-desc" style={{ lineHeight: 1.65 }}>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                    类型：
                    <select className="new-project-input" style={{ width: "auto", padding: "2px 4px" }} value={selected.kind} disabled={busy || selectedShared} onChange={(e) => void patchSelected({ kind: e.target.value as MemoryKind })}>
                      {Object.entries(KIND_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                    状态：
                    <select className="new-project-input" style={{ width: "auto", padding: "2px 4px" }} value={selected.status} disabled={busy || selectedShared} onChange={(e) => void patchSelected({ status: e.target.value as MemoryStatus })}>
                      {Object.entries(STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                    </select>
                  </div>
                  <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
                    作用域：
                    {selected.scopes.map((s) => (
                      <span key={`${s.scopeType}:${s.scopeId ?? ""}:${s.binding}`} className="memory-source manual" style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                        {SCOPE_LABEL[s.scopeType] ?? s.scopeType}{s.scopeId ? `·${scopeDisplayName(s)}` : ""}{s.binding === "promoted" ? "↑" : ""}
                        {!fixedType && <button
                          type="button"
                          aria-label="解绑作用域"
                          disabled={busy}
                          onClick={() => requestDetach(s)}
                          style={{ border: 0, background: "transparent", color: "inherit", cursor: "pointer", padding: 0, lineHeight: 1 }}
                        >×</button>}
                      </span>
                    ))}
                  </div>
                  {!fixedType && <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", marginTop: 2 }}>
                    <select className="new-project-input" style={{ width: "auto", padding: "2px 4px" }} value={promoteType} disabled={busy} onChange={(e) => { setPromoteType(e.target.value as "global" | "workspace" | "project"); setPromoteTarget(""); }}>
                      <option value="global">绑定全局</option>
                      <option value="workspace">绑定工作空间</option>
                      <option value="project">绑定项目</option>
                    </select>
                    {promoteType !== "global" ? (
                      <select className="new-project-input" style={{ width: "auto", maxWidth: 180, padding: "2px 4px" }} value={promoteTarget} disabled={busy || promoteChoices.length === 0} onChange={(e) => setPromoteTarget(e.target.value)}>
                        <option value="">{promoteChoices.length ? "选择目标…" : "无可绑定目标"}</option>
                        {promoteChoices.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
                      </select>
                    ) : null}
                    <button type="button" className="btn" disabled={busy || (promoteType === "global" ? alreadyGlobal : !promoteTarget)} onClick={() => void promoteSelected()}>提升作用域</button>
                  </div>}
                  <div>重要度：{selected.importance} · 置信度：{selected.confidence.toFixed(2)} · 显式：{selected.explicit ? "是" : "否"}</div>
                  <div>来源：{selected.sourceType}{selected.sourceTaskId && (
                    selected.sourceTaskId === DOTS_TASK_ID || tasks.some(task => task.id === selected.sourceTaskId)
                      ? <> · <button type="button" className="btn" onClick={() => void openSourceTask(selected.sourceTaskId!)}>
                        {selected.sourceTaskId === DOTS_TASK_ID ? "打开 Dots 对话" : "打开来源任务"}
                      </button></> : ` · ${selected.sourceTaskId}`
                  )}</div>
                  <div>召回：{selected.recallCount} 次 · 最近 {fmt(selected.lastRecalledAt)}</div>
                </div>
                <details className="memory-detail-fold"><summary>证据 · {selected.evidence.length}</summary>
                <div className="settings-row-desc">
                  {selected.evidence.length ? selected.evidence.map((ev) => (
                    <div key={ev.id} style={{ marginBottom: 4 }}>
                      {ev.evidenceKind === "conversation" ? (
                        <>
                          {!fixedType && <button type="button" className="btn" onClick={() => openL0Evidence(ev.refId)}>
                            查看对话原文
                          </button>}
                          {ev.excerpt ? <div style={{ whiteSpace: "pre-wrap", marginTop: 3 }}>{ev.excerpt}</div> : null}
                        </>
                      ) : (
                        <span>{ev.evidenceKind} · {ev.refTitle ?? ev.refId}</span>
                      )}
                    </div>
                  )) : "暂无证据"}
                </div>
                </details>
                <details className="memory-detail-fold"><summary>关联记忆 · {selected.relations.length}</summary>
                <div className="settings-row-desc">
                  {selected.relations.length ? selected.relations.map((rel) => (
                    <div key={rel.id}>{rel.relation} · {rel.fromMemoryId === selected.id ? rel.toMemoryId : rel.fromMemoryId}</div>
                  )) : "暂无关系"}
                </div>
                </details>
                <details className="memory-detail-fold"><summary>修改历史 · {history.length}</summary>
                <div className="settings-row-desc">
                  {history.length ? history.map((rev) => (
                    <div key={rev.id} style={{ marginBottom: 5 }}>
                      r{rev.revision} · {fmt(rev.createdAt)} · {STATUS_LABEL[rev.status] ?? rev.status} · {rev.changedBy}
                      {rev.changeReason ? ` · ${rev.changeReason}` : ""}
                    </div>
                  )) : "暂无修改记录"}
                </div>
                </details>
              </>
            )}
          </div>
        </div>

        {layer === "l1" && review.length > 0 ? (
          <div style={{ marginTop: 10 }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>待复核候选 {stats?.candidates?.["needs_review"] ?? review.length}</div>
            <div className="settings-row-desc" style={{ marginBottom: 4 }}>
              这些内容需要你确认。批准后会按标注的操作新建、更新或处理相关记忆；拒绝后不会保存为记忆。
            </div>
            <div>
              {review.slice(0, 8).map((item) => (
                <div key={item.id} style={{ padding: "6px 0", borderBottom: "1px solid var(--border-subtle, rgba(128,128,128,.1))" }}>
                  <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                    <span className="memory-source manual">{OP_LABEL[item.operationHint] ?? item.operationHint}</span>
                    <span className="memory-source manual">{KIND_LABEL[item.kind] ?? item.kind}</span>
                    <strong>{item.title}</strong>
                    <span className="settings-row-desc">置信度 {item.confidence.toFixed(2)} · {SCOPE_LABEL[item.scopeType] ?? item.scopeType}{item.replaces ? ` · 目标：${item.replaces}` : ""}</span>
                    <span style={{ flex: 1 }} />
                    <button type="button" className="btn" disabled={busy} onClick={() => void runCandidateDecision(item.id, "reject")}>拒绝</button>
                    <button type="button" className="btn" disabled={busy} onClick={() => void runCandidateDecision(item.id, "approve")}>{item.operationHint === "forget" ? "批准删除" : "批准"}</button>
                  </div>
                  {item.content ? <div className="settings-row-desc" style={{ marginTop: 3, whiteSpace: "pre-wrap" }}>{item.content}</div> : null}
                </div>
              ))}
              {review.length > 8 ? <div className="settings-row-desc" style={{ marginTop: 4 }}>另有 {review.length - 8} 条未展开</div> : null}
            </div>
          </div>
        ) : null}
      </div>
      {textPromptDialog}
      <ConfirmDialog
        open={confirmDeleteAllTurns}
        title="删除全部对话来源？"
        body={<>
          将永久删除全部任务当前保存的对话来源原文（当前共 {stats?.l0Turns ?? 0} 条），包括待提炼、提炼中和回收区记录，不受当前筛选或显示条数限制。此操作不可恢复。
          <br />
          任务聊天记录、已生成的记忆及其证据摘录仍保留。删除前尚未完成的提炼结果会被丢弃。
        </>}
        confirmLabel="确认删除全部来源"
        danger
        onCancel={() => setConfirmDeleteAllTurns(false)}
        onConfirm={() => void deleteAllTurns()}
      />
      <ConfirmDialog
        open={pendingDetach !== null}
        title="解绑最后的作用域？"
        body={pendingDetach ? <>该记忆仅属于「{SCOPE_LABEL[pendingDetach.scopeType] ?? pendingDetach.scopeType}」。解除最后的归属后，整条记忆（含证据、修改历史、关系）将被删除，不可恢复。</> : null}
        confirmLabel="解绑并删除"
        danger
        onCancel={() => setPendingDetach(null)}
        onConfirm={() => {
          const scope = pendingDetach;
          setPendingDetach(null);
          if (scope) void detachScopeBinding(scope);
        }}
      />
      <ConfirmDialog
        open={pendingDelete !== null}
        title={pendingDelete?.ids.length === 1 ? "删除这条记忆？" : "批量删除记忆？"}
        body={
          pendingDelete ? (
            <>
              {fixedType ? `将从${scopeName}移除${pendingDelete.label}。若记忆还有其他作用域，其内容保留；仅属于当前归属的条目将删除。` : <>将删除{pendingDelete.label}，同时清理其归属范围、证据、修改历史、关系和检索索引。</>}
              <br />
              此操作不可恢复。
              <br />
              原始对话及已生成的技能文件仍保留；关联场景、画像和技能候选会失效，历史快照仅供审核。
            </>
          ) : null
        }
        confirmLabel={pendingDelete?.ids.length === 1 ? "删除" : "批量删除"}
        danger
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void deleteMemories(pendingDelete?.ids ?? [])}
      />
    </section>
  );
}
