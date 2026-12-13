import { createHash } from "node:crypto";
import { DOTS_TASK_ID } from "../../shared/dots";
import type {
  MemoryKind,
  MemoryRecordDto,
  MemoryScopeType,
  MemorySearchRequest,
  MountedMemoryItemDto,
} from "../../shared/memory-kernel";
import { dotsRecordApplicability } from "./DotsRevisionSource";
import { isMemoryTemporallyActive } from "./MemoryTemporal";
import type { MemoryService } from "./MemoryService";

export const PINNED_RULES_MAX_BYTES = 1500;
export const PINNED_RULES_MAX_ITEMS = 8;
export const PINNED_RULE_KINDS: readonly MemoryKind[] = ["constraint", "preference", "identity"];

export interface PinnedMemoryRulesSnapshot {
  track: "dots" | "task";
  fingerprint: string;
  items: MountedMemoryItemDto[];
  text: string;
  bytes: number;
}

const EMPTY_FINGERPRINT = "none";

/**
 * Deterministic, zero-LLM, zero-search Layer 1 Pinned Rules resolver.
 *
 * Strict isolation:
 * - Dots track (`taskId === DOTS_TASK_ID`): loads personal rules bound to `task:mybuddy-dots` and `global`
 *   (excluding project/workspace conditional exceptions, which remain on-demand in Layer 2).
 * - Task/Space track: loads rules bound to the task's `task`, `project`, `workspace`, and `global` chain.
 *   Never reads `task:mybuddy-dots`.
 *
 * Priority order: `importance DESC -> explicit DESC -> scopeDistance ASC -> updatedAt DESC -> id ASC`.
 * Anti-pattern corrections (`constraint`, `importance=3`, `explicit=true`) naturally rise to the top.
 */
export function resolvePinnedMemoryRules(
  memory: MemoryService,
  scope: Pick<MemorySearchRequest, "taskId" | "projectId" | "workspaceId">,
  now = Date.now(),
): PinnedMemoryRulesSnapshot {
  const isDots = scope.taskId === DOTS_TASK_ID;
  const track: "dots" | "task" = isDots ? "dots" : "task";
  const scopeTypes: MemoryScopeType[] = isDots ? ["task", "global"] : ["task", "project", "workspace", "global"];

  const request: MemorySearchRequest = {
    ...scope,
    query: undefined,
    scopeTypes,
    kinds: [...PINNED_RULE_KINDS],
    statuses: ["active"],
    includeInherited: true,
    asOf: now,
    limit: 32,
  };

  const chain = memory.resolveScopeChain(request);
  if (!chain.length) {
    return { track, fingerprint: EMPTY_FINGERPRINT, items: [], text: "", bytes: 0 };
  }

  const hits = memory.search(request).filter(({ memory: record }) => {
    if (record.status !== "active" || !isMemoryTemporallyActive(record, now)) return false;
    if (!PINNED_RULE_KINDS.includes(record.kind)) return false;
    if (isDots && dotsRecordApplicability(record)) return false;
    return true;
  });

  if (!hits.length) {
    return { track, fingerprint: EMPTY_FINGERPRINT, items: [], text: "", bytes: 0 };
  }

  const ranked = hits
    .map((hit) => {
      const matched = memory.bestMatchedScope(hit.memory, chain);
      const distance = chain.find(
        (c) => c.scopeType === matched.scopeType && (c.scopeId ?? "") === (matched.scopeId ?? ""),
      )?.distance ?? 10;
      return { record: hit.memory, scope: matched, distance };
    })
    .sort((a, b) =>
      b.record.importance - a.record.importance
      || Number(b.record.explicit) - Number(a.record.explicit)
      || a.distance - b.distance
      || b.record.updatedAt - a.record.updatedAt
      || a.record.id.localeCompare(b.record.id),
    );

  const header = isDots
    ? [
        "## Dots 常驻行为准则（Always-On）",
        "以下为用户已确认的长期个人偏好与纠偏约束，默认优先遵守（仅当本轮明确覆盖时失效；不扩大工具或文件权限）：",
      ].join("\n")
    : [
        "## 空间与项目硬约束（Always-On）",
        "以下为当前项目/工作空间的架构红线与长期约定，默认优先遵守（仅当本轮明确覆盖时失效；不扩大工具或文件权限）：",
      ].join("\n");

  const lines: string[] = [];
  const items: MountedMemoryItemDto[] = [];
  let bytes = Buffer.byteLength(header + "\n", "utf8");

  for (const entry of ranked) {
    if (items.length >= PINNED_RULES_MAX_ITEMS) break;
    const { record, scope: matched } = entry;
    const revision = memory.history(record.id)[0]?.revision ?? 1;
    const badge = formatRuleBadge(record, matched.scopeType);
    const body = record.content.replace(/\s+/g, " ").trim().slice(0, 260);
    const line = `- ${badge} ${record.title}${body ? `：${body}` : ""}`;
    const lineBytes = Buffer.byteLength(line + "\n", "utf8");
    if (bytes + lineBytes > PINNED_RULES_MAX_BYTES) continue;
    bytes += lineBytes;
    lines.push(line);
    items.push({
      id: record.id,
      revision,
      kind: record.kind,
      title: record.title,
      snippet: body.slice(0, 120),
      scopeType: matched.scopeType,
      scopeId: matched.scopeId,
      importance: record.importance,
      explicit: record.explicit,
      layer: "pinned",
    });
  }

  if (!items.length) {
    return { track, fingerprint: EMPTY_FINGERPRINT, items: [], text: "", bytes: 0 };
  }

  const fingerprint = createHash("sha256")
    .update(items.map((item) => `${item.id}@${item.revision}:${item.scopeType}:${item.scopeId ?? ""}`).join("|"))
    .digest("hex")
    .slice(0, 16);

  return {
    track,
    fingerprint,
    items,
    text: `${header}\n${lines.join("\n")}`,
    bytes,
  };
}

function formatRuleBadge(record: MemoryRecordDto, scopeType: MemoryScopeType): string {
  const priority = record.importance >= 3 && record.kind === "constraint" ? "纠偏红线" : record.kind;
  return `[${priority}][${scopeType}]`;
}
