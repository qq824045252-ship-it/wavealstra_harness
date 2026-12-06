import type { ChatMessage } from "@/types";

export interface ChatFindMatch {
  messageId: string;
  role: "user" | "assistant";
  matchCount: number;
  snippet: string;
}

/**
 * Extract user-visible searchable text from a rendered ChatMessage.
 * Includes text, callout, detail, file_table rows, and tool summary/detail.
 */
export function extractMessageSearchText(message: ChatMessage): string {
  const parts: string[] = [];
  const blocks = [
    ...(Array.isArray(message.blocks) ? message.blocks : []),
    ...(Array.isArray(message.finalBlocks) ? message.finalBlocks : []),
  ];
  for (const block of blocks) {
    if (!block) continue;
    if (block.type === "text" || block.type === "thinking") {
      if (block.text) parts.push(block.text);
    } else if (block.type === "callout") {
      if (block.title) parts.push(block.title);
      if (block.text) parts.push(block.text);
    } else if (block.type === "detail") {
      if (block.title) parts.push(block.title);
      if (block.content) parts.push(block.content);
    } else if (block.type === "file_table") {
      if (block.title) parts.push(block.title);
      for (const row of block.rows ?? []) {
        if (row.file) parts.push(row.file);
        if (row.summary) parts.push(row.summary);
      }
    } else if (block.type === "tool") {
      const t = block.toolCall;
      if (t?.tool) parts.push(t.tool);
      if (t?.summary) parts.push(t.summary);
      if (t?.detail) parts.push(t.detail);
    }
  }
  return parts.join("\n");
}

function buildSnippet(text: string, matchIndex: number, queryLength: number): string {
  const radius = 36;
  const start = Math.max(0, matchIndex - radius);
  const end = Math.min(text.length, matchIndex + queryLength + radius);
  const raw = text.slice(start, end).replace(/\s+/g, " ").trim();
  return `${start > 0 ? "…" : ""}${raw}${end < text.length ? "…" : ""}`;
}

/**
 * Find all messages matching `query` (case-insensitive substring) in chronological order.
 */
export function findMatchingMessages(
  messages: readonly ChatMessage[],
  query: string,
): ChatFindMatch[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  const matches: ChatFindMatch[] = [];
  for (const message of messages) {
    const text = extractMessageSearchText(message);
    if (!text) continue;
    const lower = text.toLocaleLowerCase();
    let idx = lower.indexOf(needle);
    if (idx === -1) continue;
    const firstIdx = idx;
    let count = 0;
    while (idx !== -1) {
      count += 1;
      idx = lower.indexOf(needle, idx + needle.length);
    }
    matches.push({
      messageId: message.id,
      role: message.role,
      matchCount: count,
      snippet: buildSnippet(text, firstIdx, needle.length),
    });
  }
  return matches;
}
