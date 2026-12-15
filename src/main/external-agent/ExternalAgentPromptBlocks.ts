/**
 * ExternalAgentPromptBlocks.ts — 把用户提示 + 附件变成 ACP 的 prompt 内容块。
 *
 * 以前所有附件（含图片）都被压成一行行文件路径塞进文本块，于是“ACP 不支持图片”：
 * Agent 根本收不到图片字节。ACP 的 promptCapabilities.image 声明了能不能收 image 块，
 * 这里按能力决定是否内联 base64 图片；无论能不能收，路径清单都保留，
 * Agent 仍然可以用工具自己去读文件。
 *
 * 纯函数 + 可注入读取器：便于行为测试，不碰 Electron。
 */
import { readFileSync } from "node:fs";
import { extname } from "node:path";

/** 与 ACP schema 的 ContentBlock 文本/图片分支同构。 */
export type ExternalAgentPromptBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

/** 单张图片内联上限：ACP 走 JSON-RPC 行协议，过大的 base64 会变成几十 MB 的一行。 */
export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

/** 附件是不是图片（按扩展名判定，与 ACP 的 mimeType 口径一致）。 */
export function imageMimeType(name: string, path?: string): string | undefined {
  const extension = extname((name || path || "").trim()).toLowerCase();
  return IMAGE_MIME_BY_EXTENSION[extension];
}

export interface PromptBlockInput {
  text: string;
  attachments?: ReadonlyArray<{ name: string; path?: string }>;
  /** 握手声明的 agentCapabilities.promptCapabilities.image */
  imagesAllowed: boolean;
}

export interface PromptBlockPlan {
  blocks: ExternalAgentPromptBlock[];
  /** 附件里被识别为图片的数量 */
  images: number;
  /** 因为 Agent 未声明图片输入而没有内联的图片名 */
  unsupportedImages: string[];
  /** 读不到 / 超过上限而没有内联的图片名 */
  skippedImages: string[];
}

/** 附件清单文本：仍然给 Agent 一条能自己去读文件的线索。 */
function attachmentCatalog(files: ReadonlyArray<{ name: string; path?: string }>): string {
  if (!files.length) return "";
  return [
    "[MyBuddy selected attachments]",
    ...files.map((item) => `- ${item.name}: ${item.path}`),
    "[/MyBuddy selected attachments]",
  ].join("\n");
}

export function buildExternalAgentPromptBlocks(
  input: PromptBlockInput,
  readFile: (path: string) => { bytes: Buffer; size: number } = (path) => {
    const bytes = readFileSync(path);
    return { bytes, size: bytes.byteLength };
  },
): PromptBlockPlan {
  const files = (input.attachments ?? []).filter((item): item is { name: string; path: string } =>
    Boolean(item?.path?.trim()));
  const catalog = attachmentCatalog(files);
  const blocks: ExternalAgentPromptBlock[] = [
    { type: "text", text: [input.text, catalog].filter(Boolean).join("\n\n") },
  ];
  const plan: PromptBlockPlan = { blocks, images: 0, unsupportedImages: [], skippedImages: [] };
  for (const file of files) {
    const mimeType = imageMimeType(file.name, file.path);
    if (!mimeType) continue;
    plan.images += 1;
    if (!input.imagesAllowed) {
      plan.unsupportedImages.push(file.name);
      continue;
    }
    let payload: { bytes: Buffer; size: number };
    try {
      payload = readFile(file.path);
    } catch {
      plan.skippedImages.push(file.name);
      continue;
    }
    if (payload.size <= 0 || payload.size > MAX_INLINE_IMAGE_BYTES) {
      plan.skippedImages.push(file.name);
      continue;
    }
    blocks.push({ type: "image", data: payload.bytes.toString("base64"), mimeType });
  }
  return plan;
}
