/**
 * Read-time relative temporal annotator for SAG-Mem-Lite.
 * Annotates Chinese and English relative time expressions with explicit calendar dates
 * anchored to the chunk's `createdAt` timestamp without mutating stored raw text.
 */

const DAY_MS = 86_400_000;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatIsoDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatIsoDateTime(ms: number): string {
  const d = new Date(ms);
  return `${formatIsoDate(ms)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

const SOURCE_LABELS: Record<string, string> = {
  dots_turn: "Dots对话",
  dots_note: "我的笔记",
  task_outcome: "任务交付",
  resident_snapshot: "常驻快照",
  workspace_turn: "空间对话",
  workspace_doc: "空间文档",
};

const RELATIVE_DAY_OFFSETS: ReadonlyArray<{ pattern: RegExp; days: number }> = [
  { pattern: /(?<!\()\b(today)\b(?!\()/gi, days: 0 },
  { pattern: /(?<!\()\b(yesterday)\b(?!\()/gi, days: -1 },
  { pattern: /(?<!\()\b(tomorrow)\b(?!\()/gi, days: 1 },
  { pattern: /(今天)(?!\()/g, days: 0 },
  { pattern: /(昨天)(?!\()/g, days: -1 },
  { pattern: /(前天)(?!\()/g, days: -2 },
  { pattern: /(明天)(?!\()/g, days: 1 },
  { pattern: /(后天)(?!\()/g, days: 2 },
  { pattern: /(上周)(?!\()/g, days: -7 },
  { pattern: /(下周)(?!\()/g, days: 7 },
  { pattern: /(?<!\()\b(last week)\b(?!\()/gi, days: -7 },
  { pattern: /(?<!\()\b(next week)\b(?!\()/gi, days: 7 },
];

export function annotateRelativeDates(text: string, anchorMs: number): string {
  let out = text;
  for (const { pattern, days } of RELATIVE_DAY_OFFSETS) {
    out = out.replace(pattern, (match) => `${match}(${formatIsoDate(anchorMs + days * DAY_MS)})`);
  }
  return out;
}

export function annotateChunkTemporal(chunk: {
  id: string;
  createdAt: number;
  sourceKind: string;
  speaker?: string;
  title?: string;
  rawText: string;
}): string {
  const label = SOURCE_LABELS[chunk.sourceKind] ?? chunk.sourceKind;
  const titlePart = chunk.title?.trim() ? ` | ${chunk.title.trim()}` : "";
  const speakerPart = chunk.speaker?.trim() ? ` | ${chunk.speaker.trim()}` : "";
  const body = annotateRelativeDates(chunk.rawText.trim(), chunk.createdAt);
  return `[${formatIsoDateTime(chunk.createdAt)} | ${label}${titlePart}${speakerPart} | chunk:${chunk.id}]\n${body}`;
}
