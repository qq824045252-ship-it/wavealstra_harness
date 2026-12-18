/**
 * 产物扩展名白名单（办公 / CAD / 3D 模型）。
 *
 * 主进程注册旧产物、渲染层推断文件类型、打包验收都读这一份清单：
 * 二进制办公与 CAD 文件不能落进 Markdown/代码预览器，否则用户看到的是一堆乱码。
 *
 * 本模块被 main 与 renderer 共用，所以不引入 `node:path`：后缀只用字符串截取，
 * 路径里出现 `\` / `/` / 大小写混写都能判。
 */

export const OFFICE_ARTIFACT_EXTENSIONS = [
  ".docx", ".doc", ".xlsx", ".xls", ".pptx", ".ppt",
  ".pdf", ".csv", ".rtf", ".odt", ".ods", ".odp",
] as const;

export const CAD_ARTIFACT_EXTENSIONS = [
  ".dwg", ".dxf", ".step", ".stp", ".iges", ".igs", ".brep", ".sat",
] as const;

export const MODEL_3D_ARTIFACT_EXTENSIONS = [
  ".stl", ".obj", ".glb", ".gltf", ".fbx", ".ply", ".3mf", ".blend",
] as const;

export type ArtifactFileCategory = "pdf" | "office" | "cad" | "model3d";

const officeSet = new Set<string>(OFFICE_ARTIFACT_EXTENSIONS);
const cadSet = new Set<string>(CAD_ARTIFACT_EXTENSIONS);
const model3dSet = new Set<string>(MODEL_3D_ARTIFACT_EXTENSIONS);

/** 取小写后缀（含点）；没有后缀时返回空串。同时容忍 `\` 分隔的 Windows 路径。 */
export function artifactExtension(fileNameOrPath: string): string {
  const base = fileNameOrPath.slice(Math.max(fileNameOrPath.lastIndexOf("/"), fileNameOrPath.lastIndexOf("\\")) + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

export function classifyArtifactExtension(fileNameOrPath: string): ArtifactFileCategory | null {
  const ext = artifactExtension(fileNameOrPath);
  if (!ext) return null;
  if (ext === ".pdf") return "pdf";
  if (officeSet.has(ext)) return "office";
  if (cadSet.has(ext)) return "cad";
  if (model3dSet.has(ext)) return "model3d";
  return null;
}

/** 需要交给系统默认程序打开的二进制产物（PDF 单独走阅读器路径，不算在内）。 */
export function isLocalOpenArtifactFile(fileNameOrPath: string): boolean {
  const category = classifyArtifactExtension(fileNameOrPath);
  return category === "office" || category === "cad" || category === "model3d";
}

/**
 * 上面三份清单按「打开方式」分组，交付型产物并不只这些：文本、网页、图片、音视频、
 * 压缩包同样会被用户当成成果。它们不进 classifyArtifactExtension（预览器分桶另有判定），
 * 只用于自动登记白名单。
 */
export const AUTO_REGISTER_EXTRA_EXTENSIONS = [
  ".md", ".txt", ".html", ".htm",
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg",
  ".mp3", ".wav",
  ".mp4", ".mov",
  ".zip", ".7z", ".tar", ".gz",
] as const;

const autoRegisterSet = new Set<string>([
  ...OFFICE_ARTIFACT_EXTENSIONS,
  ...CAD_ARTIFACT_EXTENSIONS,
  ...MODEL_3D_ARTIFACT_EXTENSIONS,
  ...AUTO_REGISTER_EXTRA_EXTENSIONS,
]);

/**
 * `write` / `edit` 自动登记产物时用的交付型扩展名白名单。
 *
 * 自动登记只在「模型顺手改了个文件」时发生，没有用户明说「这是成果」的证据，
 * 所以源码（.ts/.tsx/.js/.py/.rs/.go…）不该被它拉进产物栏。
 * 显式调用 `register_artifact` 不受这里限制——那是模型主动认定成果。
 */
export function isAutoRegisterArtifactFile(fileNameOrPath: string): boolean {
  const ext = artifactExtension(fileNameOrPath);
  return Boolean(ext && autoRegisterSet.has(ext));
}
