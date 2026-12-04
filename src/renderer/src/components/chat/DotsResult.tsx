import "./DotsResult.css";
import { useEffect, useState } from "react";
import { DOTS_TASK_ID, type DotsDelegation, type DotsTaskDelivery } from "@shared/dots";
import { useAppStore } from "@/store/appStore";
import ChatMarkdown from "./ChatMarkdown";
import { openDotsActivityTarget, openDotsTask } from "@/lib/taskBoardVisits";
import { toRendererArtifact } from "@/lib/artifactIngest";
import { inferArtifactKind } from "@/lib/workspace";
import { ArtifactChip } from "../common/FileBadge";
import { IconDots } from "../common/icons";

const labels = { pending: "已排队", running: "执行中", blocked: "需要你回复", completed: "已完成", failed: "失败", superseded: "已改向" };
const EMPTY_DELEGATIONS: DotsDelegation[] = [];
const delegationsCache = new Map<string, DotsDelegation[]>();
const taskDeliveryCache = new Map<string, DotsTaskDelivery | undefined>();

function cacheSet<K, V>(map: Map<K, V>, key: K, value: V, max = 32): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function useDotsDelegations(sourceKey: string | undefined) {
  const [loaded, setLoaded] = useState<{ key: string; rows: DotsDelegation[] } | undefined>(() =>
    sourceKey && delegationsCache.has(sourceKey) ? { key: sourceKey, rows: delegationsCache.get(sourceKey)! } : undefined,
  );
  const [error, setError] = useState("");
  useEffect(() => {
    const api = window.api?.dots;
    if (!sourceKey || !api) return;
    const sourceIds: string[] = JSON.parse(sourceKey);
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      void api.list(sourceIds).then(items => {
        if (current !== generation) return;
        const prev = delegationsCache.get(sourceKey);
        const next = prev && JSON.stringify(prev) === JSON.stringify(items) ? prev : items;
        cacheSet(delegationsCache, sourceKey, next);
        setLoaded(previous => previous?.key === sourceKey && previous.rows === next ? previous : { key: sourceKey, rows: next });
        setError("");
      }).catch(reason => { if (current === generation) setError(String(reason)); });
    };
    const unsubscribe = api.onChanged(refresh);
    refresh();
    return () => { generation++; unsubscribe(); };
  }, [sourceKey]);
  const rows = !sourceKey
    ? EMPTY_DELEGATIONS
    : loaded?.key === sourceKey
      ? loaded.rows
      : (delegationsCache.get(sourceKey) ?? EMPTY_DELEGATIONS);
  return { rows, error };
}

export function useTaskDotsDelivery(taskId: string | undefined) {
  const [loaded, setLoaded] = useState<{ taskId: string; delivery?: DotsTaskDelivery } | undefined>(() =>
    taskId && taskDeliveryCache.has(taskId) ? { taskId, delivery: taskDeliveryCache.get(taskId) } : undefined,
  );
  useEffect(() => {
    const api = window.api?.dots;
    if (!taskId || !api?.taskDelivery) return;
    let generation = 0;
    const refresh = () => {
      const current = ++generation;
      void api.taskDelivery(taskId).then(delivery => {
        if (current !== generation) return;
        const prev = taskDeliveryCache.get(taskId);
        const next = prev && delivery && JSON.stringify(prev) === JSON.stringify(delivery) ? prev : delivery;
        cacheSet(taskDeliveryCache, taskId, next);
        setLoaded(previous => previous?.taskId === taskId && previous.delivery === next ? previous : { taskId, delivery: next });
      }).catch(error => {
        if (current !== generation) return;
        setLoaded(previous => previous?.taskId === taskId && previous.delivery === undefined ? previous : { taskId });
        console.warn("[Dots] 读取最近交付失败", error);
      });
    };
    const unsubscribe = api.onChanged(refresh);
    refresh();
    return () => { generation++; unsubscribe(); };
  }, [taskId]);
  if (!taskId) return undefined;
  return loaded?.taskId === taskId ? loaded.delivery : taskDeliveryCache.get(taskId);
}

export function DotsDeliveryLink({ deliveryKey }: { deliveryKey: string }) {
  const [error, setError] = useState("");
  return <>
    <button type="button" className="icon-btn" title="查看 Dots 交付消息" aria-label="查看 Dots 交付消息"
      onClick={() => {
        setError("");
        void openDotsActivityTarget(DOTS_TASK_ID, { messageId: deliveryKey }).catch(reason => setError(String(reason)));
      }}>
      <IconDots size={14} />
    </button>
    {error && <span className="msg-generate-error" role="alert" title={error}>打开 Dots 交付失败</span>}
  </>;
}

function TaskLink({ row, onError }: { row: {taskId: string; title: string}; onError: (error: string) => void }) {
  return <button type="button" className="md-link" onClick={() => {
    onError("");
    void openDotsTask(row.taskId).catch(reason => onError(String(reason)));
  }}>{row.title}</button>;
}

export function DotsResult({ row }: { row: DotsDelegation }): React.JSX.Element | null {
  const [error, setError] = useState("");
  const waiting = row.dependencyWait || row.status === "pending" || row.status === "running" || row.status === "superseded";
  if (!waiting && row.proactiveReply) return null;
  const files = row.status === "completed" && row.artifacts.length > 0;
  return <div className="dots-result" data-delegation-id={row.id} data-status={row.status}>
    {!files && <><TaskLink row={row} onError={setError} /><span className="dots-result-status">{row.dependencyWait ? "等待依赖" : labels[row.status]}</span></>}
    {!files && row.text && row.status !== "running" && row.status !== "superseded" && <ChatMarkdown text={row.text} streaming={false} resolveTaskFiles={false} />}
    {files && <DotsDeliveryFiles row={row} />}
    {error && <div role="alert">{error}</div>}
  </div>;
}

export function DotsDeliveryFiles({ row }: {
  row: Pick<DotsDelegation, "taskId" | "artifacts" | "title">;
}): React.JSX.Element {
  const [error, setError] = useState("");
  const descriptors = useAppStore(s => s.artifactProjection.artifactsByTask[row.taskId]);
  const needsDescriptors = row.artifacts.some(file => !file.saved);
  useEffect(() => {
    if (needsDescriptors) void useAppStore.getState().hydrateArtifacts(row.taskId);
  }, [row.taskId, needsDescriptors]);
  return <div className="dots-result">
    {row.artifacts.length > 0 && <div className="artifact-chips">{row.artifacts.map(file => {
      const saved = file.saved;
      const descriptor = saved ? undefined : descriptors?.find(item => item.taskId === row.taskId && item.id === file.id);
      const artifact = descriptor ? toRendererArtifact(descriptor) : { id: file.id, name: file.name, content: "", kind: inferArtifactKind(file.name, "") };
      const openSaved = async () => {
        const api = window.api?.savedArtifact;
        if (!saved || !api) throw new Error("交付文件不可用");
        await api.openSystem(saved);
      };
      const preview = async () => {
        setError("");
        if (saved) {
          useAppStore.getState().openSavedArtifact(saved, { taskId: row.taskId, title: row.title });
          return;
        }
        if (!descriptor) {
          void useAppStore.getState().hydrateArtifacts(row.taskId);
          throw new Error("来源任务的文件尚不可用");
        }
        if (useAppStore.getState().activeTaskId === DOTS_TASK_ID) useAppStore.getState().openArtifact(descriptor.id);
      };
      return <ArtifactChip key={file.id} artifact={saved ? { ...artifact, path: saved.snapshotPath } : artifact}
        onPreview={() => void preview().catch(reason => setError(String(reason)))}
        onSystemOpen={saved ? () => void openSaved().catch(reason => setError(String(reason))) : undefined} />;
    })}</div>}
    {error && <div role="alert">{error}</div>}
  </div>;
}
