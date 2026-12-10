import type { SavedArtifactRequest } from "./saved-artifact";

export const CadCraftIpc = { open: "cadcraft:open", copy: "cadcraft:copy" } as const;
export const CAD_USE_TOOLS = {
  create: "cad_create",
  inspect: "cad_inspect",
  edit: "cad_edit",
  export: "cad_export",
} as const;

export type CadCraftSource =
  | { type: "artifact"; id: string; taskId: string }
  | { type: "work"; file: SavedArtifactRequest };

export interface CadCraftApi {
  open(source: CadCraftSource): Promise<{ id: string }>;
  /** 按磁盘图纸另存编辑副本；取消返回 null。 */
  copy(source: CadCraftSource): Promise<string | null>;
}

export function cadCraftExtension(name: string): "dwg" | "dxf" | undefined {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return name.includes(".") && (extension === "dwg" || extension === "dxf") ? extension : undefined;
}
