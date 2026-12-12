/**
 * 工作空间 / 笔记界面共用的纯函数。
 * 「项目」模块下线后，原先堆在 lib/projectWorkspace 里的少数通用helper 收敛到这里。
 */

export interface UnsavedGuard {
  dirty: boolean;
  save: () => Promise<void>;
  discard: () => void;
}

export function applyModeProfileResponse(args: {
  requestedMode: string;
  currentMode: string;
  presets: ReadonlyArray<{ id: string }>;
  currentPresetId: string;
  fallbackPresetId: string;
}): { ignore: true } | { ignore: false; modePresetId: string } {
  if (args.requestedMode !== args.currentMode) return { ignore: true };
  const belongs = args.presets.some((preset) => preset.id === args.currentPresetId);
  return {
    ignore: false,
    modePresetId: belongs ? args.currentPresetId : args.fallbackPresetId,
  };
}

export function emptyModeTagOptionLabel(): string {
  return "默认";
}

export function collectDroppedLocalFiles(
  files: ArrayLike<{ name: string; path?: string }>,
  getPath?: (file: { name: string; path?: string }) => string,
): Array<{ name: string; path: string }> {
  const out: Array<{ name: string; path: string }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < files.length; i++) {
    const file = files[i]!;
    const path = (getPath?.(file) || file.path || "").trim();
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const name = file.name.trim() || path.split(/[/\\]/).pop() || "未命名文件";
    out.push({ name, path });
  }
  return out;
}

export function dataTransferHasFiles(types: ArrayLike<string>): boolean {
  return Array.from(types).includes("Files");
}
