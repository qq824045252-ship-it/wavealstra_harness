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
