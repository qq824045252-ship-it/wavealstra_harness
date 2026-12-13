import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const WORKSPACE_CONTEXT_MAX_BYTES = 4096;

export interface WorkspaceContextFileSnapshot {
  filename: "AGENTS.md" | "CONTEXT.md";
  path: string;
  content: string;
  text: string;
  fingerprint: string;
  bytes: number;
  truncated: boolean;
}

const TRUNCATION_NOTICE = "\n…（已截断，完整内容请直接读取文件）";

function truncateUtf8(text: string, maxBytes: number): { value: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { value: text, truncated: false };
  }
  const noticeBytes = Buffer.byteLength(TRUNCATION_NOTICE, "utf8");
  const budget = Math.max(64, maxBytes - noticeBytes);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= budget) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return {
    value: `${text.slice(0, low).trimEnd()}${TRUNCATION_NOTICE}`,
    truncated: true,
  };
}

/**
 * Deterministically loads an explicit root-level workspace context file
 * (`AGENTS.md` or `CONTEXT.md`) with a strict byte ceiling and content hash
 * for KV-cache prefix stability. Zero DB, zero LLM.
 */
export function readWorkspaceContextFile(
  cwd: string | null | undefined,
  welcomeMode?: string | null,
  maxBytes = WORKSPACE_CONTEXT_MAX_BYTES,
): WorkspaceContextFileSnapshot | undefined {
  const root = cwd?.trim();
  if (!root || !existsSync(root)) return undefined;

  const candidates: Array<"AGENTS.md" | "CONTEXT.md"> = welcomeMode === "working"
    ? ["CONTEXT.md", "AGENTS.md"]
    : ["AGENTS.md", "CONTEXT.md"];

  for (const filename of candidates) {
    const fullPath = join(root, filename);
    try {
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) continue;
      const raw = readFileSync(fullPath, "utf8").trim();
      if (!raw) continue;
      const { value: body, truncated } = truncateUtf8(raw, maxBytes);
      const header = [
        `## 工作区规则文件（${filename}）`,
        "以下为当前工作区根目录的显式项目/空间约定，优先于通用默认习惯；与本轮明确指令冲突时以本轮为准：",
      ].join("\n");
      const text = `${header}\n${body}`;
      const fingerprint = createHash("sha256").update(`${filename}\n${body}`).digest("hex").slice(0, 16);
      return {
        filename,
        path: fullPath,
        content: body,
        text,
        fingerprint,
        bytes: Buffer.byteLength(text, "utf8"),
        truncated,
      };
    } catch {
      continue;
    }
  }
  return undefined;
}
