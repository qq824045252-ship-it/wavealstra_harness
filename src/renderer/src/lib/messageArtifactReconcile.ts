/**
 * 历史恢复产物芯片对账：
 * session jsonl 里的 hist-art-* 伪 ID 与 Artifact Domain 真实 id 不一致，
 * 刷新后消息上的 artifactIds 对不上 projection → 芯片消失。
 * 用历史 write/edit 的 name/path 映射回 Domain，并把未挂接的孤儿产物挂到最后一条助手消息。
 */
import type { ChatMessage } from "@/types";
import type { ArtifactDescriptor } from "../../../shared/artifact-types";

export type HistoryArtifactHintItem = { name: string; path?: string };
export type HistoryArtifactHint = {
  messageId: string;
  items: HistoryArtifactHintItem[];
};

/** taskId → 历史消息产物线索（仅用于对账，非持久真相） */
const historyArtifactHintsByTask = new Map<string, HistoryArtifactHint[]>();

export function setHistoryArtifactHints(taskId: string, hints: HistoryArtifactHint[]): void {
  if (!taskId) return;
  if (!hints.length) {
    historyArtifactHintsByTask.delete(taskId);
    return;
  }
  historyArtifactHintsByTask.set(taskId, hints);
}

export function clearHistoryArtifactHints(taskId: string): void {
  historyArtifactHintsByTask.delete(taskId);
}

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, "/").toLowerCase();
}

function entryFileOf(d: ArtifactDescriptor): string {
  if (d.source.type === "workspace-file") return d.source.entryFile;
  if (d.source.type === "managed-content") return d.source.storagePath;
  return "";
}

function baseName(pathOrName: string): string {
  const n = pathOrName.replace(/\\/g, "/");
  const i = n.lastIndexOf("/");
  return (i >= 0 ? n.slice(i + 1) : n).toLowerCase();
}

function matchDomainArtifact(
  hint: HistoryArtifactHintItem,
  descriptors: ArtifactDescriptor[],
  used: Set<string>,
): string | null {
  const name = hint.name.trim().toLowerCase();
  if (!name) return null;
  const path = hint.path ? normalizePath(hint.path) : "";

  if (path) {
    const byPath = descriptors.find((d) => {
      if (used.has(d.id)) return false;
      const entry = normalizePath(entryFileOf(d));
      if (!entry) return false;
      return entry === path || entry.endsWith(`/${name}`) || baseName(entry) === name;
    });
    if (byPath) return byPath.id;
  }

  const byName = descriptors.find((d) => {
    if (used.has(d.id)) return false;
    const title = (d.title ?? "").trim().toLowerCase();
    const base = baseName(entryFileOf(d));
    return title === name || base === name;
  });
  return byName?.id ?? null;
}

function sameIds(a: string[] | undefined, b: string[] | undefined): boolean {
  const aa = a ?? [];
  const bb = b ?? [];
  if (aa.length !== bb.length) return false;
  return aa.every((id, i) => id === bb[i]);
}

function lastAssistantIndex(messages: ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "assistant") return i;
  }
  return -1;
}

/**
 * 把消息上的 artifactIds 对齐到 Domain：
 * 1) 保留已是 Domain 真 id 的关联
 * 2) 用历史 name/path 线索补全
 * 3) 仍未挂接的产物挂回真正的出产回合（descriptor.createdByMessageId）
 *
 * 第 3 步只认得出产回合：Durable 历史是窗口化的（DURABLE_HISTORY_ENTRY_LIMIT），
 * 后台自动回合（Dots 常驻能力简报等）出产的文件，其回复往往早已滚出窗口。
 * 以前把所有「没对上」的产物一律堆到最后一条助手消息，于是换个对话、新建会话后，
 * 一堆历史文件仍挂在这条最新回复下面。出产回合不在窗口时应保持未挂接（产物面板仍可见），
 * 只有确实落在最后一轮之内的产物才回退挂到最后一条助手消息，避免刷新后芯片全丢。
 */
export function reconcileMessagesArtifactIds(
  messages: ChatMessage[],
  descriptors: ArtifactDescriptor[],
  taskId: string,
): ChatMessage[] {
  if (!messages.length || !descriptors.length) return messages;

  const hints = historyArtifactHintsByTask.get(taskId) ?? [];
  const hintByMessage = new Map(hints.map((h) => [h.messageId, h.items] as const));
  const used = new Set<string>();

  // Reconciliation runs after every accepted projection with artifacts. Rebuilding the array for
  // an already-correct association made the store publish a new Task on every stream tick.
  let changed = false;
  let next = messages.map((m) => {
    const resolved: string[] = [];

    for (const id of m.artifactIds ?? []) {
      if (descriptors.some((d) => d.id === id) && !used.has(id)) {
        resolved.push(id);
        used.add(id);
      }
    }

    const items = hintByMessage.get(m.id);
    if (items?.length) {
      for (const item of items) {
        const id = matchDomainArtifact(item, descriptors, used);
        if (id) {
          resolved.push(id);
          used.add(id);
        }
      }
    }

    const artifactIds = resolved.length ? resolved : undefined;
    if (sameIds(artifactIds, m.artifactIds)) return m;
    changed = true;
    return { ...m, artifactIds };
  });
  const settled = (): ChatMessage[] => (changed ? next : messages);

  const orphans = descriptors.filter((d) => !used.has(d.id));
  if (orphans.length === 0) return settled();

  const indexById = new Map<string, number>();
  next.forEach((message, index) => {
    if (!indexById.has(message.id)) indexById.set(message.id, index);
  });
  const lastAsst = lastAssistantIndex(next);
  const tail = lastAsst >= 0 ? next[lastAsst] : undefined;
  // 最后一轮的时间下界：它前面的那条用户消息；窗口内没有用户消息时退回回复自身时刻。
  let turnStart = tail?.createdAt ?? 0;
  for (let i = lastAsst - 1; i >= 0; i -= 1) {
    const previous = next[i];
    if (previous?.role === "user" && previous.createdAt > 0) {
      turnStart = previous.createdAt;
      break;
    }
  }

  const attach = new Map<number, string[]>();
  const queue = (index: number, id: string): void => {
    const ids = attach.get(index);
    if (ids) ids.push(id);
    else attach.set(index, [id]);
  };
  for (const artifact of orphans) {
    const producer = artifact.createdByMessageId
      ? indexById.get(artifact.createdByMessageId)
      : undefined;
    if (producer !== undefined && next[producer]?.role === "assistant") {
      queue(producer, artifact.id);
      continue;
    }
    // 出产消息不可寻址（早于本次窗口或属于用户消息）：只有落在最后一轮之内的才回退到最后一条回复。
    // 缺失时刻（createdAt=0）无法判断新旧，沿用旧行为挂到最后一条回复。
    if (!tail) continue;
    if (turnStart > 0 && artifact.createdAt > 0 && artifact.createdAt < turnStart) continue;
    queue(lastAsst, artifact.id);
  }
  if (attach.size === 0) return settled();

  next = next.slice();
  for (const [index, ids] of attach) {
    const message = next[index]!;
    const merged = [...new Set([...(message.artifactIds ?? []), ...ids])];
    if (sameIds(merged, message.artifactIds)) continue;
    next[index] = { ...message, artifactIds: merged };
    changed = true;
  }
  return settled();
}
