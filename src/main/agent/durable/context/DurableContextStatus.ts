import type { ContextManagementStatusDto } from "../../../../shared/context-management";

/**
 * Cold/read-only status is now a no-op: the retired layered context engine kept its
 * own durable documents, while Pi native compaction owns the live state. Callers
 * receive live status from the open runtime instead.
 */
export async function readDurableContextStatus(_directory: string): Promise<ContextManagementStatusDto | undefined> {
  return undefined;
}
