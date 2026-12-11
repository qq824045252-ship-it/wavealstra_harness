import { createReadStream, type ReadStream } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { AppDatabase } from '../db/AppDatabase';
import type { ArtifactDescriptor } from '../../shared/artifact-types';
import {
  REMOTE_FILE_MAX_BYTES,
  type RemoteFileArtifact,
  type RemoteTaskHistory,
} from '../../../shared/src/remote-contract';
import type { RemoteArtifactReader } from './RemoteImageService';

const INTERNAL_ARTIFACT_TOOLS = new Set(['browser_exec', 'ui_exec', 'computer_exec', 'describe_image']);

/**
 * Dots 交付里有一类「保存版本」产物：不在 Artifact 域注册，id 形如
 * `saved:<snapshotPath>`（DurableArtifactRegistration 的 content-addressed 快照）。
 * 快照固定落在 `<mybuddyDir>/durable/<sha256(taskId)>/artifacts/<sha256>.<ext>`，
 * 这里按同一结构校验，手机端才能下载它们而不会退化成任意路径读取。
 */
const SAVED_ARTIFACT_PREFIX = 'saved:';
const SNAPSHOT_FILE_NAME = /^[a-f0-9]{64}\.[a-z0-9]{1,16}$/;

const EXTENSION_MIME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.yaml': 'application/yaml; charset=utf-8',
  '.yml': 'application/yaml; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
  '.7z': 'application/x-7z-compressed',
  '.rar': 'application/vnd.rar',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.dxf': 'application/dxf',
  '.dwg': 'application/acad',
  '.step': 'model/step',
  '.stp': 'model/step',
  '.stl': 'model/stl',
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.jsx': 'text/plain; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.java': 'text/x-java-source; charset=utf-8',
  '.kt': 'text/plain; charset=utf-8',
  '.c': 'text/x-c; charset=utf-8',
  '.cpp': 'text/x-c++; charset=utf-8',
  '.h': 'text/x-c; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.sql': 'application/sql; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

export class RemoteFileError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface RemoteFileDownload {
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  version: number;
  bytes?: Buffer;
  createStream?: () => ReadStream;
}

function inside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

/** 与 RemoteImageService.rasterCandidate 保持一致，避免光栅图同时出现在图片和文件两组 */
export function isRasterImageDescriptor(d: ArtifactDescriptor): boolean {
  return d.kind === 'image'
    && !/svg/i.test(d.mimeType ?? '')
    && !/\.svg$/i.test(d.source.type === 'workspace-file' ? d.source.entryFile : d.title ?? '');
}

export function inferRemoteFileMimeType(fileName: string, descriptorMime?: string): string {
  const trimmed = descriptorMime?.trim();
  if (trimmed && trimmed !== 'application/octet-stream') return trimmed;
  const byExt = EXTENSION_MIME_TYPES[extname(fileName).toLowerCase()];
  return byExt ?? trimmed ?? 'application/octet-stream';
}

function resolveDownloadFileName(d: ArtifactDescriptor, entryPath: string): string {
  const entryBase = basename(entryPath);
  const rawTitle = d.title?.trim();
  if (!rawTitle) return entryBase || `artifact-${d.id}`;
  const cleanTitle = basename(rawTitle.replace(/\\/g, '/'));
  if (!cleanTitle) return entryBase || `artifact-${d.id}`;
  const titleExt = extname(cleanTitle);
  const entryExt = extname(entryBase);
  if (!titleExt && entryExt) return `${cleanTitle}${entryExt}`;
  return cleanTitle;
}

export function buildContentDisposition(fileName: string): string {
  const sanitized = fileName.replace(/[\r\n"\\]/g, '_').trim() || 'download';
  const asciiFallback = sanitized.replace(/[^\x20-\x7e]/g, '_').replace(/;+/g, '_') || 'download';
  const encoded = encodeURIComponent(sanitized)
    .replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

async function resolveSafePhysicalFile(
  d: ArtifactDescriptor,
  source: RemoteArtifactReader,
): Promise<{ physical: string; sizeBytes: number; entryPath: string } | null> {
  const entryPath = source.entryPathOf(d.id);
  if (!entryPath || !inside(d.source.rootDir, entryPath)) return null;
  try {
    const [root, physical] = await Promise.all([realpath(d.source.rootDir), realpath(entryPath)]);
    if (!inside(root, physical)) return null;
    const info = await stat(physical);
    if (!info.isFile()) return null;
    return { physical, sizeBytes: info.size, entryPath };
  } catch {
    return null;
  }
}

/**
 * 远程文件产物投影与安全流式下载服务（非光栅图：PDF / Office / Markdown / 代码 / HTML / SVG / CAD / 音视频等）。
 * 复用桌面端 Artifact Domain，不接受调用方传入任意路径，所有下载均经 taskId + rootDir realpath 隔离校验。
 */
export class RemoteFileService {
  private savedRootResolved: Promise<string | null> | null = null;

  constructor(
    private readonly db: Pick<AppDatabase, 'getTask'>,
    private readonly source: () => RemoteArtifactReader | null | undefined,
    private readonly maxBytes = REMOTE_FILE_MAX_BYTES,
    /** 应用数据根（`getMyBuddyDir()`）；保存版本快照只允许从这里读取 */
    private readonly savedRoot = '',
  ) {}

  private async savedSnapshot(taskId: string, artifactId: string): Promise<{ physical: string; sizeBytes: number; fileName: string } | null> {
    if (!this.savedRoot || !artifactId.startsWith(SAVED_ARTIFACT_PREFIX)) return null;
    const declared = artifactId.slice(SAVED_ARTIFACT_PREFIX.length);
    if (!declared || !isAbsolute(declared)) return null;
    try {
      this.savedRootResolved ??= realpath(this.savedRoot).catch(() => null);
      const root = await this.savedRootResolved;
      if (!root) return null;
      const physical = await realpath(declared);
      // 已登记保存版本必须是规范路径上的普通文件；realpath 不等价 = 符号链接或别名路径
      if (physical !== resolve(declared) || !inside(join(root, 'durable'), physical)) return null;
      const store = dirname(physical);
      const taskDir = dirname(store);
      if (basename(store) !== 'artifacts' || dirname(taskDir) !== join(root, 'durable')) return null;
      if (basename(taskDir) !== createHash('sha256').update(taskId).digest('hex')) return null;
      if (!SNAPSHOT_FILE_NAME.test(basename(physical))) return null;
      const info = await stat(physical);
      if (!info.isFile()) return null;
      return { physical, sizeBytes: info.size, fileName: basename(physical) };
    } catch {
      return null;
    }
  }

  async enrichHistory(taskId: string, history: RemoteTaskHistory): Promise<RemoteTaskHistory> {
    const task = this.db.getTask(taskId);
    const source = this.source();
    if (!task) return { ...history, fileArtifacts: [] };

    const files = source ? await this.artifactFiles(taskId, source) : [];
    const refs = source?.listMessageRefs(taskId) ?? [];

    const messages = await Promise.all(history.messages.map(async (message) => {
      let next = message;

      // Dots 交付卡片：交付文件属于原任务（delivery.taskId），在这里补齐元数据供手机端直接下载
      if (next.dotsDelivery && next.dotsDelivery.files.length > 0) {
        const deliveryTaskId = next.dotsDelivery.taskId;
        const enrichedDeliveryFiles = await Promise.all(next.dotsDelivery.files.map(async (file) => {
          const d = source?.get(file.id);
          if (d && d.taskId === deliveryTaskId && source) {
            const safe = await resolveSafePhysicalFile(d, source);
            if (!safe) return file;
            const name = file.name || resolveDownloadFileName(d, safe.entryPath);
            return {
              ...file,
              name,
              kind: d.kind,
              version: d.version,
              mimeType: inferRemoteFileMimeType(name, d.mimeType),
              sizeBytes: safe.sizeBytes,
            };
          }
          const saved = await this.savedSnapshot(deliveryTaskId, file.id);
          if (!saved) return file;
          const name = file.name || saved.fileName;
          return {
            ...file,
            name,
            version: 0,
            mimeType: inferRemoteFileMimeType(name),
            sizeBytes: saved.sizeBytes,
          };
        }));
        next = {
          ...next,
          dotsDelivery: {
            ...next.dotsDelivery,
            files: enrichedDeliveryFiles,
          },
        };
      }

      if (next.role !== 'assistant' || files.length === 0) return next;
      const tools = new Map((next.tools ?? []).map((t) => [t.id, t.tool]));
      const linked = files.filter((file) => {
        const tool = file.createdByToolCallId ? tools.get(file.createdByToolCallId) : undefined;
        if (tool && INTERNAL_ARTIFACT_TOOLS.has(tool)) return false;
        return file.createdByMessageId === next.id
          || Boolean(tool)
          || refs.some((ref) => ref.artifactId === file.id
            && (ref.messageId === next.id
              || Boolean(ref.toolCallId && tools.has(ref.toolCallId) && !INTERNAL_ARTIFACT_TOOLS.has(tools.get(ref.toolCallId)!))));
      });
      if (!linked.length) return next;
      const artifacts = new Map((next.artifacts ?? []).map((a) => [a.id, a]));
      for (const file of linked) artifacts.set(file.id, { id: file.id, name: file.name, kind: file.kind });
      return { ...next, artifacts: [...artifacts.values()] };
    }));

    return { ...history, fileArtifacts: files, messages };
  }

  private async artifactFiles(taskId: string, source: RemoteArtifactReader): Promise<RemoteFileArtifact[]> {
    const descriptors = source.getSnapshot(taskId).artifacts.filter(
      (d) => d.taskId === taskId && !isRasterImageDescriptor(d),
    );
    const resolved = await Promise.all(descriptors.map(async (d): Promise<RemoteFileArtifact | null> => {
      const safe = await resolveSafePhysicalFile(d, source);
      if (!safe) return null;
      const name = resolveDownloadFileName(d, safe.entryPath);
      return {
        id: d.id,
        name,
        kind: d.kind,
        version: d.version,
        mimeType: inferRemoteFileMimeType(name, d.mimeType),
        sizeBytes: safe.sizeBytes,
        createdAt: d.createdAt,
        createdByMessageId: d.createdByMessageId,
        createdByToolCallId: d.createdByToolCallId,
      };
    }));
    return resolved.filter((item): item is RemoteFileArtifact => item !== null);
  }

  async openDownload(taskId: string, artifactId: string, version?: number): Promise<RemoteFileDownload> {
    if (!this.db.getTask(taskId)) throw new RemoteFileError(404, '文件产物不存在');
    // Dots「保存版本」交付：content-addressed 快照没有版本号，按不可变文件直接下发
    const saved = await this.savedSnapshot(taskId, artifactId);
    if (saved) {
      if (version !== undefined && version !== 0) throw new RemoteFileError(409, '文件版本已变化，请刷新');
      if (saved.sizeBytes > this.maxBytes) {
        throw new RemoteFileError(413, `文件超过 ${Math.round(this.maxBytes / (1024 * 1024))} MB 下载限制`);
      }
      return {
        fileName: saved.fileName,
        mimeType: inferRemoteFileMimeType(saved.fileName),
        sizeBytes: saved.sizeBytes,
        version: 0,
        createStream: () => createReadStream(saved.physical),
      };
    }
    const source = this.source();
    const d = source?.get(artifactId);
    if (!source || !d || d.taskId !== taskId) {
      throw new RemoteFileError(404, '文件产物不存在');
    }
    if (version !== undefined && version !== d.version) {
      throw new RemoteFileError(409, '文件版本已变化，请刷新');
    }
    const entryPath = source.entryPathOf(d.id);
    if (!entryPath || !inside(d.source.rootDir, entryPath)) {
      throw new RemoteFileError(404, '文件不可用');
    }

    let physical: string;
    let sizeBytes: number;
    try {
      const [root, resolvedPhysical] = await Promise.all([realpath(d.source.rootDir), realpath(entryPath)]);
      if (!inside(root, resolvedPhysical)) throw new RemoteFileError(404, '文件不可用');
      const info = await stat(resolvedPhysical);
      if (!info.isFile()) throw new RemoteFileError(404, '文件不可用');
      physical = resolvedPhysical;
      sizeBytes = info.size;
    } catch (error) {
      if (error instanceof RemoteFileError) throw error;
      throw new RemoteFileError(404, '文件不可用');
    }

    const fileName = resolveDownloadFileName(d, entryPath);
    const mimeType = inferRemoteFileMimeType(fileName, d.mimeType);

    // managed-content 存的是 data:image/...;base64,...（例如 Dots 交付图片文件）时解成原始字节
    if (d.source.type === 'managed-content' && d.kind === 'image') {
      const maxStored = Math.ceil(this.maxBytes * 4 / 3) + 1024;
      if (sizeBytes > maxStored) {
        throw new RemoteFileError(413, `文件超过 ${Math.round(this.maxBytes / (1024 * 1024))} MB 下载限制`);
      }
      const handle = await open(physical, 'r');
      try {
        const raw = Buffer.alloc(sizeBytes);
        let offset = 0;
        while (offset < raw.length) {
          const read = await handle.read(raw, offset, raw.length - offset, offset);
          if (!read.bytesRead) throw new RemoteFileError(409, '文件正在变化，请重试');
          offset += read.bytesRead;
        }
        const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z\d+/=\s]+)$/i.exec(raw.toString('utf8').trim());
        if (match) {
          const decoded = Buffer.from(match[2]!.replace(/\s/g, ''), 'base64');
          if (decoded.length > this.maxBytes) {
            throw new RemoteFileError(413, `文件超过 ${Math.round(this.maxBytes / (1024 * 1024))} MB 下载限制`);
          }
          return { fileName, mimeType: match[1]!.toLowerCase(), sizeBytes: decoded.length, version: d.version, bytes: decoded };
        }
      } finally {
        await handle.close();
      }
    }

    if (sizeBytes > this.maxBytes) {
      throw new RemoteFileError(413, `文件超过 ${Math.round(this.maxBytes / (1024 * 1024))} MB 下载限制`);
    }

    return {
      fileName,
      mimeType,
      sizeBytes,
      version: d.version,
      createStream: () => createReadStream(physical),
    };
  }
}
