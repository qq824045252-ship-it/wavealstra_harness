import type { ChatMessage } from "@/types";
import { stripDotsCardMarker } from "@shared/dots-resident-card";

export interface ExportTaskMarkdownInput {
  title: string;
  messages: readonly ChatMessage[];
  exportedAt?: Date;
}

function formatExportTime(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

function extractCleanBlocks(message: ChatMessage): { sections: string[]; files: Map<string, string> } {
  const sections: string[] = [];
  const files = new Map<string, string>();
  const preferred =
    Array.isArray(message.finalBlocks) && message.finalBlocks.length > 0
      ? message.finalBlocks
      : Array.isArray(message.blocks)
        ? message.blocks
        : [];

  for (const block of preferred) {
    if (!block) continue;
    // Strip internal reasoning and raw tool-call execution noise.
    if (block.type === "thinking" || block.type === "tool") continue;
    if (block.type === "text") {
      // 导出是给人读的 Markdown：常驻卡片的隐藏标记不进文件。
      const trimmed = stripDotsCardMarker(block.text ?? "").trim();
      if (trimmed) sections.push(trimmed);
    } else if (block.type === "callout") {
      const title = block.title?.trim();
      const body = block.text?.trim();
      if (title || body) {
        const lines = [
          ...(title ? [`> **${title}**`] : []),
          ...(body ? body.split(/\r?\n/).map((line) => `> ${line}`) : []),
        ];
        sections.push(lines.join("\n"));
      }
    } else if (block.type === "detail") {
      const title = block.title?.trim();
      const content = block.content?.trim();
      if (title || content) {
        sections.push([title ? `### ${title}` : "", content ?? ""].filter(Boolean).join("\n\n"));
      }
    } else if (block.type === "file_table" && Array.isArray(block.rows) && block.rows.length > 0) {
      const header = block.title?.trim() ? `### ${block.title.trim()}\n\n` : "";
      const tableLines = [
        "| 文件 | 说明 |",
        "| --- | --- |",
        ...block.rows.map((row) => {
          const file = escapeTableCell(row.file ?? "");
          const summary = escapeTableCell(row.summary ?? "");
          if (row.file) files.set(row.file, row.summary ?? "");
          return `| ${file} | ${summary} |`;
        }),
      ];
      sections.push(`${header}${tableLines.join("\n")}`);
    }
  }

  for (const att of message.attachments ?? []) {
    const key = att.path || att.name;
    if (key && !files.has(key)) files.set(key, "附件");
  }

  return { sections, files };
}

/**
 * Sanitize a task title into a cross-platform safe `.md` filename.
 */
export function buildCleanExportFilename(title: string): string {
  const cleaned = title
    .trim()
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return `${cleaned || "mybuddy-task"}.md`;
}

/**
 * Render a task conversation into clean, shareable Markdown with tool-call JSON
 * and internal thinking blocks stripped out.
 */
export function exportTaskToCleanMarkdown(input: ExportTaskMarkdownInput): string {
  const title = input.title.trim() || "未命名任务";
  const exportedAt = input.exportedAt ?? new Date();
  const out: string[] = [
    `# ${title}`,
    "",
    `> 导出时间：${formatExportTime(exportedAt)}`,
  ];

  const allFiles = new Map<string, string>();
  let turnIndex = 0;

  for (const message of input.messages) {
    const { sections, files } = extractCleanBlocks(message);
    for (const [k, v] of files) {
      if (!allFiles.has(k)) allFiles.set(k, v);
    }
    if (sections.length === 0) continue;

    if (message.role === "user") {
      turnIndex += 1;
      out.push("", `## 提问 ${turnIndex}`, "", sections.join("\n\n"));
    } else {
      out.push("", `## 回复 ${Math.max(1, turnIndex)}`, "", sections.join("\n\n"));
    }
  }

  if (allFiles.size > 0) {
    out.push("", "## 相关文件", "");
    for (const [file, note] of allFiles) {
      out.push(note ? `- \`${file}\` — ${note}` : `- \`${file}\``);
    }
  }

  return `${out.join("\n").trimEnd()}\n`;
}
