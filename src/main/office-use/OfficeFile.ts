import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, extname } from "node:path";
import type { EventEmitter } from "node:events";
import yauzlPackage from "yauzl";
import { prepareOfficeRoundTrip } from "./OfficeRoundTrip";
import { assertDrawioBytes, DRAWIO_FILE_LIMIT } from "../drawio-use/DrawioXml";
import { currentPlatformId } from "../platform";

export type OfficeKind = "word" | "excel" | "ppt";
export type EditorFileKind = OfficeKind | "drawio";
export const kindFor = (name: string): OfficeKind | undefined =>
  ({ ".docx": "word", ".xlsx": "excel", ".pptx": "ppt" } as const)[extname(name).toLowerCase() as ".docx" | ".xlsx" | ".pptx"];
export const editorKindFor = (name: string): EditorFileKind | undefined =>
  extname(name).toLowerCase() === ".drawio" ? "drawio" : kindFor(name);
export const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
export const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};
const workspaceAreas = ["bot-workspaces", "task-workspaces", "task-worktrees", "bot-conversations"];
/**
 * 另存副本的目标位置策略：应用存储之外任意位置放行；应用存储内部只放行任务 / 机器人工作区，
 * 其余内部目录（草稿、数据库、资料库、上传区）仍然拦截。文档本来就在工作区里时，
 * “另存到当前工作区”不应被当成越界。
 */
export async function assertCopyDestination(storageRoot: string, path: string): Promise<void> {
  const storage = await realpath(storageRoot);
  if (!inside(resolve(storageRoot), path) && !inside(storage, path)) return;
  if (workspaceAreas.some(directory => inside(join(storage, directory), path))) return;
  throw new Error("请选择任务工作区或应用存储目录以外的位置");
}
export interface OfficeFileTarget {
  path: string; name: string; kind: EditorFileKind; base64?: boolean; readOnly?: boolean; taskId?: string;
  identity: string;
  check(): Promise<void>;
  readVerified?(): Promise<Buffer>;
  copy?(bytes: Buffer, checkUnchanged?: () => Promise<void>): Promise<string | null>;
  published?(): void;
}

export async function plainFile(path: string): Promise<void> {
  const st = await lstat(path);
  const requested = resolve(path);
  const canonical = await realpath(path);
  // Windows returns long paths from realpath() even when the caller used an
  // 8.3/case alias from tmpdir(). Compare the canonical parent + basename there
  // while keeping the stricter no-symlink-segment check on POSIX.
  const plain = currentPlatformId === "windows"
    ? canonical.toLowerCase() === join(await realpath(dirname(requested)), basename(requested)).toLowerCase()
    : relative(canonical, requested) === "";
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || !plain) {
    throw new Error("Office 文件位置已变化，请重新打开");
  }
}

/** 目标被占用、只读或目录不可写时，Windows 只给出这几个系统码，不说明原因。 */
const blockedCodes = new Set(["EPERM", "EACCES", "EBUSY", "EROFS"]);
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export interface AtomicWriteOptions {
  /** 新建文件（目标已存在即失败），用于应用自己生成的文件。 */
  create?: boolean;
  /** 展示给用户的文档名；缺省取目标文件名。 */
  name?: string;
  /** 追加在原因之后的操作提示，例如另存副本。 */
  hint?: string;
}

/** 把系统码翻译成能直接照做的中文提示；技术码留在末尾便于排查。 */
async function blockedSave(path: string, code: string, cause: unknown, options?: AtomicWriteOptions): Promise<Error> {
  const name = options?.name ?? basename(path);
  const info = await lstat(path).catch(() => undefined);
  const readOnly = info ? (info.mode & 0o200) === 0 : false;
  const reason = readOnly ? `“${name}”是只读文件，先在文件属性里取消“只读”再保存。`
    : code === "EROFS" ? `“${name}”所在位置是只读的，请选择可写的位置。`
    : `“${name}”当前无法写入，通常是被 Word、Excel、WPS 或同步盘占用，也可能所在文件夹不可写。关闭占用它的程序后重试。`;
  return new Error(`保存失败：${reason}修改已保留为草稿，处理好后直接重试保存即可。${options?.hint ?? ""}（${code}）`, { cause });
}

/** 占用常是杀毒扫描、同步盘或正在退出的进程造成的短暂状态，先重试再判定失败。 */
async function replaceFile(tmp: string, path: string, options?: AtomicWriteOptions): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      if (options?.create) await link(tmp, path);
      else await rename(tmp, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!blockedCodes.has(code)) throw error;
      if (attempt === 4) throw await blockedSave(path, code, error, options);
      await pause(40 * attempt);
    }
  }
}

export async function atomicBytes(path: string, bytes: Buffer | string, check?: () => Promise<void>, options?: AtomicWriteOptions): Promise<void> {
  const tmp = join(dirname(path), ".mybuddy-office-" + randomUUID());
  try {
    try {
      await writeFile(tmp, bytes, { flag: "wx", mode: 0o600, flush: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code !== "ENOENT" && blockedCodes.has(code)) throw await blockedSave(path, code, error, options);
      throw error;
    }
    await check?.();
    await replaceFile(tmp, path, options);
  } finally { await unlink(tmp).catch(e => { if (e.code !== "ENOENT") throw e; }); }
}

const operations = new Map<string, Promise<unknown>>();
async function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (operations.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  operations.set(key, next);
  try { return await next; } finally { if (operations.get(key) === next) operations.delete(key); }
}

const yauzl = yauzlPackage as { fromBuffer(data: Buffer, options: {lazyEntries: boolean}, done: (error: Error | null, file?: EventEmitter & { readEntry(): void }) => void): void };

// Only inspect the ZIP central directory. No Office XML or media is inflated here.
export function assertOfficePackage(bytes: Buffer, kind: OfficeKind): Promise<void> {
  const required = new Set(["[Content_Types].xml", { word: "word/document.xml", excel: "xl/workbook.xml", ppt: "ppt/presentation.xml" }[kind]]);
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, {lazyEntries:true}, (error, file) => {
      if (error || !file) { reject(error || new Error("Office 文件无效")); return; }
      file.on("error", reject);
      file.on("entry", (entry: { fileName: string }) => {
        required.delete(entry.fileName);
        file.readEntry();
      });
      file.on("end", () => required.size ? reject(new Error("Office 文件缺少必要内容")) : resolve());
      file.readEntry();
    });
  });
}

export async function assertEditorFile(bytes: Buffer, kind: EditorFileKind) {
  if (kind === "drawio") assertDrawioBytes(bytes);
  else await assertOfficePackage(bytes, kind);
}
export class OfficeFile {
  private base = "";
  private prefix = "";
  private draftPath = "";
  private presentation?: Buffer;
  private savedBaseline = false;
  recovered = false;
  conflict = false;
  constructor(readonly target: OfficeFileTarget, private drafts: string) {}
  private async current(): Promise<Buffer> {
    if (this.target.readVerified) {
      await plainFile(this.target.path);
      return this.target.readVerified();
    }
    await this.target.check();
    await plainFile(this.target.path);
    if (this.target.kind === "drawio" && (await lstat(this.target.path)).size >
        (this.target.base64 ? Math.ceil(DRAWIO_FILE_LIMIT / 3) * 4 + 1024 : DRAWIO_FILE_LIMIT)) {
      throw new Error("Draw.io 源文件超过 32 MiB");
    }
    const data = await readFile(this.target.path);
    if (!this.target.base64) return data;
    const encoded = data.toString("utf8");
    this.prefix = encoded.match(/^data:[^,]+;base64,/i)?.[0] ?? "";
    return Buffer.from(encoded.slice(this.prefix.length), "base64");
  }
  async open(): Promise<Buffer> {
    const bytes = await this.current();
    await assertEditorFile(bytes, this.target.kind);
    this.base = digest(bytes);
    if (this.target.kind === "ppt") this.presentation = bytes;
    this.setDraftPath();
    if (!this.target.readOnly) {
      const draft = await readFile(this.draftPath).catch(e => { if (e.code !== "ENOENT") throw e; return null; });
      if (draft) {
        const base = draft.subarray(0,64).toString("ascii");
        const content = draft.subarray(64);
        if (!/^[0-9a-f]{64}$/.test(base)) throw new Error("Office 草稿版本无效");
        await assertEditorFile(content, this.target.kind);
        this.recovered = true;
        this.conflict = base !== this.base;
        if (this.presentation && this.conflict) {
          this.presentation = await readFile(this.draftPath + ".source");
          if (digest(this.presentation) !== base) throw new Error("演示稿草稿的来源校验失败");
          this.savedBaseline = true;
        }
        this.base = base;
        return content;
      }
    }
    return bytes;
  }
  private setDraftPath(): void {
    this.draftPath = join(this.drafts, digest(this.target.identity) + ".draft");
  }
  async prepareExport(bytes: Buffer): Promise<Buffer> {
    return this.presentation && this.target.kind === "ppt" ? prepareOfficeRoundTrip(this.presentation, bytes, this.target.kind) : bytes;
  }
  async write(bytes: Buffer, draft: boolean): Promise<{ message: string; saved: boolean }> {
    if (this.target.readOnly) throw new Error("文件只读");
    await assertEditorFile(bytes, this.target.kind);
    return serial(this.target.path, async () => {
      await mkdir(this.drafts, { recursive: true });
      // Preserve the editing buffer even when compare-and-save detects an external change.
      if (this.presentation && !this.savedBaseline) {
        await atomicBytes(this.draftPath + ".source", this.presentation);
        this.savedBaseline = true;
      }
      await atomicBytes(this.draftPath, Buffer.concat([Buffer.from(this.base,"ascii"), bytes]));
      if (draft) return { message: "草稿已保留", saved: false };
      const unchanged = async () => {
        if (digest(await this.current()) !== this.base) throw new Error("原文件已被修改，已保留草稿。请另存副本。");
      };
      await unchanged();
      bytes = await this.prepareExport(bytes);
      let message = "已保存";
      if (this.target.copy) {
        const result = await this.target.copy(bytes, unchanged);
        if (!result) return { message: "未选择保存位置，已保留草稿", saved: false };
        message = result;
      } else {
        const output = this.target.base64 ? this.prefix + bytes.toString("base64") : bytes;
        await atomicBytes(this.target.path, output, unchanged, {
          name: this.target.name,
          // copy 目标在上面那个分支处理了，走到这里的都是原地保存。
          hint: "也可按 Ctrl+Shift+S 另存副本。",
        });
        this.target.published?.();
      }
      await unlink(this.draftPath);
      if (this.savedBaseline) { await unlink(this.draftPath + ".source"); this.savedBaseline = false; }
      if (!this.target.copy && this.presentation) this.presentation = bytes;
      if (!this.target.copy) { this.base = digest(bytes); this.setDraftPath(); }
      this.recovered = false;
      return { message, saved: true };
    });
  }
}
