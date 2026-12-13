import type { SagDotsBridge } from "./SagDotsBridge";

/** Resident snapshots (mail bodies, calendar payloads) are capped before they reach the chunker. */
export const SAG_SNAPSHOT_TEXT_MAX_CHARS = 16_384;
const WORKSPACE_SYNC_MIN_INTERVAL_MS = 60_000;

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
  // Google reads wrap per-account result sets: { accounts: [{ account, items: [...] }] }.
  const accounts = Array.isArray(payload.accounts) ? payload.accounts : [];
  if (accounts.length) {
    const out: SagResidentSnapshotInput[] = [];
    for (const rawAccount of accounts) {
      const entry = objectOf(rawAccount);
      if (!entry || entry.status !== "ok" || !Array.isArray(entry.items)) continue;
      const items = entry.items;
      const account = textOf(entry.account).trim();
      for (const item of items) out.push(...rowsOf(source, item, account));
    }
    return out;
  }
  return rowsOf(source, payload, "");
}

function rowsOf(source: string, payload: Record<string, unknown>, account: string): SagResidentSnapshotInput[] {
  const rows = Array.isArray(payload.messages) ? payload.messages
    : Array.isArray(payload.items) ? payload.items
    : Array.isArray(payload.events) ? payload.events
    : [payload];
  const out: SagResidentSnapshotInput[] = [];
  for (const raw of rows) {
    const row = objectOf(raw);
    if (!row) continue;
    const rawId = textOf(row.eventId ?? row.id ?? row.uid ?? row.messageId ?? row.message_id).trim();
    const composite = [textOf(row.accountId ?? row.account_id), textOf(row.folderPath ?? row.folder_path),
      textOf(row.uidValidity ?? row.uid_validity), textOf(row.uid ?? row.id ?? row.messageId ?? row.message_id)]
      .filter(Boolean).join(":");
    const refId = source === "calendar"
      ? [account, rawId || `${textOf(row.startsAt ?? row.start ?? row.capturedAt)}:${textOf(row.title ?? row.summary)}`].filter(Boolean).join(":")
      : account && rawId ? `${account}:${rawId}` : composite || rawId;
    // DotsGoogleReads only returns metadata rows (no body): synthesize a readable
    // line so Gmail/Calendar snapshots are not silently dropped.
    const explicitBody = textOf(row.body ?? row.text ?? row.plain ?? row.snippet ?? row.content ?? row.description);
    const body = explicitBody.trim() ? explicitBody : source === "calendar"
      ? [row.title ?? row.summary, row.startsAt, row.endsAt].map(textOf).filter(Boolean).join(" | ")
      : [row.from, row.subject, row.receivedAt].map(textOf).filter(Boolean).join(" | ");
    if (!refId || !body.trim()) continue;
    const capturedAt = toEpochMs(row.receivedAt ?? row.received_at ?? row.startsAt ?? row.capturedAt ?? row.start);
    out.push({
      source,
      refId,
      title: textOf(row.subject ?? row.title ?? row.summary).trim().slice(0, 240) || source,
      text: body,
      ...(capturedAt !== undefined && { capturedAt }),
    });
  }
  return out;
}

/** ISO strings (Google reads) and epoch numbers (mail rows) both map to epoch ms. */
function toEpochMs(value: unknown): number | undefined {
  const asNumber = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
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

  /** Deleting or trashing a personal note must tombstone its chunks, never leave ghost recall. */
  noteDeleted(noteId: string): void {
    this.guard("note-delete", () => {
      this.sag()?.store.softDeleteBySource("dots", "dots_note", noteId);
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
    const root = cwd?.trim();
    if (!this.sag() || !workspaceId?.trim() || !root) return;
    const now = this.now();
    const previous = this.workspaceSyncAt.get(workspaceId);
    if (previous !== undefined && now - previous < WORKSPACE_SYNC_MIN_INTERVAL_MS) return;
    this.workspaceSyncAt.set(workspaceId, now);
    // The scan is synchronous FS work (up to 80 files x 128 KB): run it after the
    // current turn is assembled instead of inside the first frame of a working task.
    setImmediate(() => this.guard("workspace-docs", () => {
      this.sag()?.syncWorkspaceDocs(workspaceId, root);
    }));
  }

  private guard(label: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      this.warn(`[SAG2] ${label} ingest failed`, error);
    }
  }
}
