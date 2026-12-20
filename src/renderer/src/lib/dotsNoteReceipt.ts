import type { MessageBlock } from "@/types";

export type DotsNoteAction = "create" | "append" | "list" | "read";

export interface DotsNoteReceipt {
  id: string;
  title: string;
  uri: string;
  action: DotsNoteAction;
  charsDelta?: number;
}

const NOTE_URI_RE = /mybuddy-library:\/\/local\/([^/\s?#]+)\/?(?:\?[^\s]*)?/g;

function noteUri(id: string): string {
  return `mybuddy-library://local/${encodeURIComponent(id)}/`;
}

function validId(raw: string | undefined): string | undefined {
  const id = raw?.trim();
  if (!id || /[\s/?#]/.test(id)) return undefined;
  try {
    return decodeURIComponent(id);
  } catch {
    return id;
  }
}

function uriId(uri: string): string | undefined {
  const match = /^mybuddy-library:\/\/local\/([^/?#]+)\/?$/.exec(uri.trim());
  return validId(match?.[1]);
}

function parseToolOutput(output: string): DotsNoteReceipt[] {
  const text = output.replace(/\r\n/g, "\n").trim();
  if (!text) return [];
  const receipts: DotsNoteReceipt[] = [];

  const create = /^已写入「我的笔记」：\n([^\n]+)/.exec(text);
  if (create) {
    const title = create[1]!.trim();
    const uriMatch = NOTE_URI_RE.exec(text);
    NOTE_URI_RE.lastIndex = 0;
    const id = uriId(uriMatch?.[0] ?? "") ?? validId(uriMatch?.[1]);
    if (id && title) receipts.push({ id, title, uri: noteUri(id), action: "create" });
    return receipts;
  }

  const append = /^已追加到笔记「(.+?)」（\+(\d+) 字符）/.exec(text);
  if (append) {
    const title = append[1]!.trim();
    const uriMatch = NOTE_URI_RE.exec(text);
    NOTE_URI_RE.lastIndex = 0;
    const id = uriId(uriMatch?.[0] ?? "") ?? validId(uriMatch?.[1]);
    const charsDelta = Number(append[2]);
    if (id && title) receipts.push({
      id, title, uri: noteUri(id), action: "append",
      ...(Number.isFinite(charsDelta) ? { charsDelta } : {}),
    });
    return receipts;
  }

  if (/^「我的笔记」/.test(text)) {
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const item = /^-\s+(.*?)\s+·\s+id=([^\s]+)\s*$/.exec(lines[index] ?? "");
      if (!item) continue;
      const title = item[1]!.trim();
      const id = validId(item[2]);
      const next = lines[index + 1] ?? "";
      const uriMatch = /^\s*(mybuddy-library:\/\/local\/[^\s]+)\s*$/.exec(next);
      const uriIdValue = uriId(uriMatch?.[1] ?? "");
      if (!id || !uriIdValue || uriIdValue !== id || !title) continue;
      receipts.push({ id, title, uri: noteUri(id), action: "list" });
    }
    return receipts;
  }

  const read = /^#\s+([^\n]+)/.exec(text);
  if (read) {
    const title = read[1]!.trim();
    const uriMatch = NOTE_URI_RE.exec(text);
    NOTE_URI_RE.lastIndex = 0;
    const id = uriId(uriMatch?.[0] ?? "") ?? validId(uriMatch?.[1]);
    if (id && title) receipts.push({ id, title, uri: noteUri(id), action: "read" });
  }
  return receipts;
}

const isWrite = (action: DotsNoteAction): boolean => action === "create" || action === "append";

/**
 * 从 Dots 消息的工具块里解析 dots_note 成功回执。
 * 同 id 去重：最后一次动作生效，但写操作优先于读操作。
 */
export function extractDotsNoteReceipts(blocks: readonly MessageBlock[]): DotsNoteReceipt[] {
  const byId = new Map<string, DotsNoteReceipt>();
  for (const block of blocks) {
    if (block.type !== "tool") continue;
    const call = block.toolCall;
    if (call.tool !== "dots_note" || call.status !== "success" || !call.output) continue;
    for (const receipt of parseToolOutput(call.output)) {
      const previous = byId.get(receipt.id);
      if (!previous) {
        byId.set(receipt.id, receipt);
        continue;
      }
      if (isWrite(receipt.action) || !isWrite(previous.action)) byId.set(receipt.id, receipt);
    }
  }
  return [...byId.values()];
}
