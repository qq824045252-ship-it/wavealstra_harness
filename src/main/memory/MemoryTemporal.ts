import type { MemoryRecordDto } from "../../shared/memory-kernel";

const ISO_DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const RELATIVE_OFFSET = /^\+(\d{1,4})([hdwmy])$/i;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Parses an ISO-8601 date/datetime, epoch ms number, or relative offset (+2d, +12h, +2w)
 * into epoch milliseconds. Returns undefined for empty or invalid values.
 */
export function parseMemoryTimestamp(value: unknown, anchorMs = Date.now()): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined;
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  const rel = trimmed.match(RELATIVE_OFFSET);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const mult = unit === "h" ? HOUR_MS
      : unit === "d" ? DAY_MS
      : unit === "w" ? 7 * DAY_MS
      : unit === "m" ? 30 * DAY_MS
      : 365 * DAY_MS;
    return Number.isFinite(amount) && amount > 0 ? Math.trunc(anchorMs + amount * mult) : undefined;
  }

  const dateOnly = trimmed.match(ISO_DATE_ONLY);
  if (dateOnly) {
    const parsed = Date.parse(`${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00.000Z`);
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Parses an expiry timestamp. For date-only strings (YYYY-MM-DD), resolves to the end of
 * that UTC day (23:59:59.999Z) so "valid through 2026-12-06" stays active during that day.
 */
export function parseMemoryExpiry(value: unknown, anchorMs = Date.now()): number | undefined {
  if (typeof value === "string") {
    const dateOnly = value.trim().match(ISO_DATE_ONLY);
    if (dateOnly) {
      const parsed = Date.parse(`${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T23:59:59.999Z`);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
  }
  return parseMemoryTimestamp(value, anchorMs);
}

/**
 * Resolves the canonical event time of a memory record, separating when a fact occurred
 * from when it was ingested or updated.
 */
export function extractMemoryEventTime(
  record: Pick<MemoryRecordDto, "metadata" | "validFrom" | "createdAt" | "updatedAt">,
): number {
  const metaEvent = record.metadata?.eventTime;
  const parsed = parseMemoryTimestamp(metaEvent);
  if (parsed !== undefined) return parsed;
  if (typeof record.validFrom === "number" && Number.isFinite(record.validFrom)) return record.validFrom;
  return record.createdAt || record.updatedAt;
}

/**
 * Canonical validity check for active memories at a given point in time `asOf`.
 * Start is inclusive (`validFrom <= asOf`), end is exclusive (`asOf < validUntil`).
 */
export function isMemoryTemporallyActive(
  record: Pick<MemoryRecordDto, "status" | "validFrom" | "validUntil">,
  asOf = Date.now(),
): boolean {
  if (record.status !== "active") return true;
  if (record.validFrom !== undefined && record.validFrom > asOf) return false;
  if (record.validUntil !== undefined && record.validUntil <= asOf) return false;
  return true;
}

/** Formats concise ISO date badges for prompt projection (e.g. `[event:2026-12-05][until:2026-12-08]`). */
export function formatMemoryTemporalBadge(
  record: Pick<MemoryRecordDto, "metadata" | "validFrom" | "validUntil">,
): string {
  const parts: string[] = [];
  const metaEvent = parseMemoryTimestamp(record.metadata?.eventTime);
  if (metaEvent !== undefined) {
    parts.push(`[event:${new Date(metaEvent).toISOString().slice(0, 10)}]`);
  }
  if (record.validUntil !== undefined && Number.isFinite(record.validUntil)) {
    parts.push(`[until:${new Date(record.validUntil).toISOString().slice(0, 10)}]`);
  }
  return parts.join("");
}
