import type { SagDotsBridge } from "./SagDotsBridge";

/** Resident snapshots (mail bodies, calendar payloads) are capped before they reach the chunker. */
export const SAG_SNAPSHOT_TEXT_MAX_CHARS = 16_384;
const WORKSPACE_SYNC_MIN_INTERVAL_MS = 10 * 60_000;

export interface SagResidentSnapshotInput {
  source: string;
  refId: string;
  title: string;
  text: string;
  capturedAt?: number;
}

export function truncateSagSnapshot(text: string, maxChars = SAG_SNAPSHOT_TEXT_MAX_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}…`;
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value);
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * Tolerant reader for the mailbox / calendar payloads Dots already renders.
 * A stable identity is mandatory: without uid/event id a snapshot would be
 * rewritten under a new chunk id on every read.
 */
export function residentSnapshotsOf(source: string, details: unknown): SagResidentSnapshotInput[] {
  const payload = objectOf(details);
  if (!payload) return [];
  const rows = Array.isArray(payload.messages) ? payload.messages
    : Array.isArray(payload.items) ? payload.items
    : Array.isArray(payload.events) ? payload.events
    : [payload];
  const out: SagResidentSnapshotInput[] = [];
  for (const raw of rows) {
    const row = objectOf(raw);
    if (!row) continue;
    const refId = source === "calendar"
      ? textOf(row.eventId ?? row.id ?? row.uid ?? row.htmlLink).trim()
      : [textOf(row.accountId ?? row.account_id), textOf(row.folderPath ?? row.folder_path), textOf(row.uidValidity ?? row.uid_validity), textOf(row.uid ?? row.id ?? row.messageId ?? row.message_id)]
        .filter(Boolean).join(":");
    const body = textOf(row.body ?? row.text ?? row.plain ?? row.snippet ?? row.content ?? row.description);
    if (!refId || !body.trim()) continue;
    out.push({
      source,
      refId,
      title: textOf(row.subject ?? row.title ?? row.summary).trim().slice(0, 240) || source,
      text: body,
      ...(Number.isFinite(Number(row.receivedAt ?? row.received_at ?? row.capturedAt ?? row.start)) && {
        capturedAt: Number(row.receivedAt ?? row.received_at ?? row.capturedAt ?? row.start),
      }),
    });
  }
  return out;
}

/**
 * Production wiring for the four SAG sources. Every call is best-effort: memory
 * bookkeeping must never block writing a note, ending a delegation, reading mail
 * or starting a working task.
 */
export class SagSourceHooks {
  private readonly workspaceSyncAt = new Map<string, number>();

  constructor(
    private readonly sag: () => SagDotsBridge | undefined,
    private readonly warn: (message: string, error: unknown) => void = (message, error) => console.warn(message, error),
    private readonly now: () => number = () => Date.now(),
  ) {}

  note(input: { id: string; title: string; content: string; updatedAt?: number }): void {
    this.guard("note", () => {
      const bridge = this.sag();
      if (!bridge || !input.content.trim()) return;
      bridge.ingestDotsNote({ id: input.id, title: input.title, content: truncateSagSnapshot(input.content), updatedAt: input.updatedAt });
    });
  }

  outcome(input: { taskId: string; title: string; summary: string; completedAt?: number }): void {
    this.guard("outcome", () => {
      const bridge = this.sag();
      const summary = truncateSagSnapshot(input.summary);
      if (!bridge || !summary) return;
      bridge.ingestTaskOutcome({ taskId: input.taskId, title: input.title, summary, completedAt: input.completedAt });
    });
  }

  resident(source: string, details: unknown): void {
    this.guard("resident", () => {
      const bridge = this.sag();
      if (!bridge) return;
      for (const snapshot of residentSnapshotsOf(source, details)) {
        bridge.ingestResidentSnapshot({ ...snapshot, text: truncateSagSnapshot(snapshot.text) });
      }
    });
  }

  workspaceDocs(workspaceId: string | undefined, cwd: string | undefined): void {
    this.guard("workspace-docs", () => {
      const bridge = this.sag();
      if (!bridge || !workspaceId?.trim() || !cwd?.trim()) return;
      const now = this.now();
      const previous = this.workspaceSyncAt.get(workspaceId);
      if (previous !== undefined && now - previous < WORKSPACE_SYNC_MIN_INTERVAL_MS) return;
      this.workspaceSyncAt.set(workspaceId, now);
      bridge.syncWorkspaceDocs(workspaceId, cwd);
    });
  }

  private guard(label: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      this.warn(`[SAG2] ${label} ingest failed`, error);
    }
  }
}
