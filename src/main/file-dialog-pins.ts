import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, parse } from "node:path";
import type { FileDialogPlace } from "../shared/file-dialog";
import { getMyBuddyDir } from "./paths";
import { isFileDialogPath } from "./platform/file-dialog";
import { canonicalPathKey } from "./platform/paths";

/**
 * 文件对话框侧栏「固定文件夹」。
 *
 * 产品里导入/打开/保存都走自绘文件对话框（FileDialogService），左侧原本只有系统常用位置与盘符。
 * 用户经常从同一个自定义目录导入，因此允许把任意文件夹固定到侧栏并跨会话保留。
 *
 * 真相源只有一份：`~/.mybuddy/file-dialog-pins.json` 内有序的绝对路径列表。
 * 不写 settings.json，也不进 SQLite —— 它只是这个窗口的浏览偏好，没有业务实体语义。
 */
export const MAX_FILE_DIALOG_PINS = 12;

interface PinsFile {
  version: 1;
  paths: string[];
}

function acceptablePin(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value)
    && !value.includes("\0") && isFileDialogPath(value);
}

/** 规范化固定列表：绝对路径、按平台路径语义去重、保留首次出现顺序、截断到上限。 */
export function normalizeFileDialogPins(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const pins: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!acceptablePin(item)) continue;
    const key = canonicalPathKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    pins.push(item);
    if (pins.length >= MAX_FILE_DIALOG_PINS) break;
  }
  return pins;
}

function placeLabel(path: string): string {
  return basename(path) || parse(path).root || path;
}

/**
 * 把固定项合并到「常用位置」之前：固定项按固定顺序置顶并带 pinned 标记；
 * 与常用位置同路径时去重，沿用常用位置的规范路径与标签；自定义路径用文件夹名作标签。
 */
export function placesWithPins(places: FileDialogPlace[], pins: unknown): FileDialogPlace[] {
  const known = new Map(places.map((place) => [canonicalPathKey(place.path), place]));
  const merged: FileDialogPlace[] = [];
  const seen = new Set<string>();
  for (const pin of normalizeFileDialogPins(pins)) {
    const key = canonicalPathKey(pin);
    if (seen.has(key)) continue;
    seen.add(key);
    const place = known.get(key);
    merged.push({ label: place?.label ?? placeLabel(pin), path: place?.path ?? pin, pinned: true });
  }
  for (const place of places) {
    const key = canonicalPathKey(place.path);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({ label: place.label, path: place.path });
  }
  return merged;
}

/** 有序、去重的固定文件夹列表；原子 JSON 落盘，文件损坏时回退空列表，不阻断对话框。 */
export class FileDialogPinStore {
  constructor(private readonly filePath: string = join(getMyBuddyDir(), "file-dialog-pins.json")) {}

  read(): string[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf-8")) as Partial<PinsFile> | null;
      return normalizeFileDialogPins(raw?.paths);
    } catch {
      return [];
    }
  }

  /** 固定或取消固定一个文件夹；返回操作后的完整列表。重复操作幂等。 */
  set(path: string, pinned: boolean): string[] {
    if (!acceptablePin(path)) throw new Error("请输入完整的文件夹路径。");
    const current = this.read();
    const key = canonicalPathKey(path);
    const present = current.some((item) => canonicalPathKey(item) === key);
    if (pinned) {
      if (present) return current;
      if (current.length >= MAX_FILE_DIALOG_PINS) {
        throw new Error(`侧栏最多固定 ${MAX_FILE_DIALOG_PINS} 个文件夹，请先取消固定一些。`);
      }
      this.write([...current, path]);
      return [...current, path];
    }
    if (!present) return current;
    const next = current.filter((item) => canonicalPathKey(item) !== key);
    this.write(next);
    return next;
  }

  private write(paths: string[]): void {
    const temporary = `${this.filePath}.tmp`;
    try {
      writeFileSync(temporary, `${JSON.stringify({ version: 1, paths }, null, 2)}\n`, "utf-8");
      renameSync(temporary, this.filePath);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        /* 清理失败不掩盖原始写入错误 */
      }
      throw error;
    }
  }
}
