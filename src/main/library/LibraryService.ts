import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { copyFile, lstat, mkdtemp, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import type { AppDatabase } from "../db/AppDatabase";
import { getLibraryDir } from "../paths";
import { resolvedPathKey } from "../platform/paths";
import { ARCHIVED_PROJECT_WRITE_GUIDANCE } from "../../shared/project-domain";
import { getMaterialRetrievalSettings, hybridLibrarySpaceIds, resolveMaterialRetrievalScope } from "./MaterialRetrievalSettings";
import type { LibraryQueryScope } from "./library-query-scope";
import { hiddenLibraryCollectionIds, isVisibleLibraryFile } from "../../shared/library-visibility";
import { SemanticRouter } from "../retrieval/SemanticRouter";
import { notifyWorkspaceChunksDeleted, WorkspaceSemanticProvider, type SemanticCandidate } from "../retrieval/WorkspaceSemanticProvider";
import { fuseHits } from "../workspace/WorkspaceResourceLocator.semantic";
import type { WorkspaceResourceHit } from "../../shared/workspace-resource-locator";
import { LibraryRepository } from "./LibraryRepository";
import { runLibraryDeepSearch, type LibraryEvidenceJudge } from "./LibraryDeepSearch";
import type { LibraryNotesBackup } from "./library-note-backup";
import { rewriteImportedFolderLinks, scanLibraryImportFolder } from "./library-folder-import";
import { copyWithRewrittenNoteLinks } from "./library-note-links";
import { assertArtifactSaveOwner, ensureOwnedLibrarySpace, ownedLibraryQueryScope, type LibraryOwnerReference } from "./library-ownership";
import {
  isLibrarySpacePermittedForProject,
  itemVisibleInTaskScope,
  queryScopeForTask,
  resolveLibraryTaskScope,
  type LibraryTaskScope,
  type LibraryTaskScopeOptions,
} from "./library-task-scope";
export type { LibraryTaskScope, LibraryTaskScopeOptions } from "./library-task-scope";
import { assertManagedPathSafe, assertManagedWritePathSafe, atomicCopyFileSync, atomicWriteFileSync, readUtf8Prefix, sha256File } from "./library-file-io";
import type { ExtractionResult } from "./ContentExtractorRegistry";
import { LibraryIndexMaintenance } from "./LibraryIndexMaintenance";
import { LIBRARY_CHUNK_DEFAULTS } from "./library-chunker";
import { LARGE_LIBRARY_TEXT_BYTES, libraryTextContains, readLibraryTextParts } from "./library-text-parts";
import { getSemanticRuntime } from "../retrieval/SemanticRuntime";
import {
  LIBRARY_CONTENT_MAX_CHARS,
  LIBRARY_INLINE_FILE_MAX_BYTES,
  LIBRARY_NAME_MAX_CHARS,
  LIBRARY_PERSONAL_SPACE_ID,
  LIBRARY_TITLE_MAX_CHARS,
  type LibraryArtifactDto,
  type LibraryAttachRequest,
  type LibraryCollectionDto,
  type LibraryClipSource,
  type LibraryContentDto,
  type LibraryCreateCollectionRequest,
  type LibraryCreateItemRequest,
  type LibraryCreateSpaceRequest,
  type LibraryCreateUrlRequest,
  type LibraryDetachRequest,
  type LibraryFavoriteRequest,
  type LibraryFolderImportResult,
  type LibraryFolderImportTarget,
  type LibraryImportFileRequest,
  type LibraryItemDto,
  type LibraryItemKind,
  type LibraryListRowDto,
  type LibraryMoveCollectionRequest,
  type LibraryOwnerScope,
  type LibraryRenameCollectionRequest,
  type LibraryRetrievalHitDto,
  type LibrarySaveArtifactRequest,
  type LibraryScopeSummaryDto,
  type LibrarySearchRequest,
  type LibrarySnapshotDto,
  type LibrarySpaceDto,
  type LibraryTaskReferenceDto,
  type LibraryTaskReferencesDto,
  type LibraryUpdateItemRequest,
  type LibraryWriteContentRequest,
} from "../../shared/library-ipc";

export class LibraryMaterializationPartialStateError extends Error {
  constructor(
    public readonly entityKind: "space" | "item",
    public readonly entityId: string,
    public readonly retainedPath: string | undefined,
    public readonly originalMessage: string,
  ) {
    super(
      `资料库${entityKind === "space" ? "空间" : "条目"}写入失败且回滚不完整：${originalMessage}` +
      `；残留 id=${entityId}${retainedPath ? `；残留路径=${retainedPath}` : ""}`,
    );
    this.name = "LibraryMaterializationPartialStateError";
  }
}
export class LibraryUpdatePartialStateError extends Error {
  constructor(
    public readonly itemId: string,
    public readonly retainedPath: string | undefined,
    public readonly originalMessage: string,
    public readonly rollbackMessage: string,
  ) {
    super(
      `资料库条目更新失败且回滚不完整：${originalMessage}；item=${itemId}` +
      `${retainedPath ? `；path=${retainedPath}` : ""}；rollback=${rollbackMessage}`,
    );
    this.name = "LibraryUpdatePartialStateError";
  }
}
/** 单次导入/保存到受管库的最大字节数（显式拒绝超大文件，避免整份复制拖垮） */

const WELCOME_TITLE = "一分钟玩转资料库";

const WELCOME_MD = `# 一分钟玩转资料库

资料库不是网盘：它让 **Markdown、CSV、HTML** 三种载体互相引用、彼此联动。

| 形态 | 职责 | 典型用途 |
| --- | --- | --- |
| **MD** | 决定内容 | 方案、周报、说明 |
| **CSV** | 存储数据 | 清单、流水、看板数据 |
| **HTML** | 负责表达 | 工作台、演示页、轻应用 |

## 按归属管理

- **项目资料**：在项目内管理，供该项目的任务使用
- **工作空间资料**：在对应工作空间管理；子工作空间可读取继承资料
- **独立任务**：临时使用任务附件和任务成果，不创建或使用默认个人资料库；长期内容归项目或工作空间
- 任务产物可保存为长期资料；保存会保留原件及来源记录

## 怎么引用

- 同空间文件用相对路径：\`fetch('./待买清单.csv')\`
- 任意条目用协议：\`mybuddy-library://local/<条目ID>/\`
- Agent 从提示词里的资料库目录按需检索；完整内容用 library_read / 文件工具读取

办公文件（Word / Excel / PPT / PDF）和图片也可以上传到同一棵树；它们是受管副本，
资料库内不提供内联编辑，读取走文件/预览工具。
`;


function mimeForKind(kind: LibraryItemKind): string {
  switch (kind) {
    case "markdown":
      return "text/markdown";
    case "html":
      return "text/html";
    case "csv":
      return "text/csv";
    case "office":
      return "application/octet-stream";
    case "pdf":
      return "application/pdf";
    case "image":
      return "image/*";
    case "url":
      return "text/uri-list";
    default:
      return "application/octet-stream";
  }
}

/** 按文件名给出精确 mime（Office/PDF 抽取器按 mime 匹配；导入/产物保存路径使用） */
function preciseMimeFromFilename(name: string): string {
  const ext = extname(name).toLowerCase();
  switch (ext) {
    case ".docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case ".xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case ".pptx":
      return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
    case ".drawio":
      return "application/xml";
    case ".pdf":
      return "application/pdf";
    default:
      return "";
  }
}

function kindFromFilename(name: string): LibraryItemKind {
  const ext = extname(name).toLowerCase();
  switch (ext) {
    case ".md":
    case ".markdown":
    case ".txt":
      return "markdown";
    case ".html":
    case ".htm":
      return "html";
    case ".csv":
      return "csv";
    case ".docx":
    case ".doc":
    case ".xlsx":
    case ".xls":
    case ".pptx":
    case ".ppt":
    case ".drawio":
      return "office";
    case ".pdf":
      return "pdf";
    case ".png":
    case ".jpg":
    case ".jpeg":
    case ".gif":
    case ".webp":
    case ".avif":
    case ".bmp":
    case ".ico":
    case ".svg":
      return "image";
    default:
      return "file";
  }
}

function extForKind(kind: LibraryItemKind): string {
  switch (kind) {
    case "markdown":
      return ".md";
    case "html":
      return ".html";
    case "csv":
      return ".csv";
    default:
      return "";
  }
}

function defaultTitle(kind: LibraryCreateItemRequest["kind"]): string {
  switch (kind) {
    case "markdown":
      return "未命名文档";
    case "html":
      return "未命名页面";
    case "csv":
      return "未命名表格";
  }
}

function seedContent(kind: LibraryCreateItemRequest["kind"], title: string): string {
  if (kind === "markdown") return `# ${title}\n\n`;
  if (kind === "csv") return "项目,状态,备注\n";
  if (kind === "html") {
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: light; font-family: "Segoe UI", system-ui, sans-serif; }
    body { margin: 32px auto; max-width: 880px; color: #1a1a19; }
    h1 { font-size: 24px; margin: 0 0 12px; }
    .hint { color: #6b7280; font-size: 13px; line-height: 1.6; }
    code { background: #f3f4f6; padding: 1px 5px; border-radius: 4px; }
    table { border-collapse: collapse; width: 100%; margin-top: 18px; }
    th, td { border: 1px solid #e5e7eb; padding: 6px 10px; text-align: left; font-size: 13px; }
    th { background: #f8fafc; }
  </style>
</head>
<body>
  <h1>${escapeHtml(title)}</h1>
  <p class="hint">
    这是资料库页面。用相对路径引用同空间的 CSV，例如 <code>fetch('./数据.csv')</code>；
    或按 ID 引用 <code>mybuddy-library://local/条目ID/</code>。改一处，页面刷新后生效。
  </p>
  <div id="data"></div>
</body>
</html>
`;
  }
  return "";
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function safeName(name: string): string {
  const trimmed = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").trim();
  return trimmed || "未命名";
}

/** 服务层统一长度上限（渲染器/工具/IPC 任何入口不可绕过；超限抛错而非静默截断） */

function limitText(value: string, max: number, field: string): string {
  if (value.length > max) {
    throw new Error(`${field}不能超过 ${max} 字符`);
  }
  return value;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 摘要上限（码点）。列表/卡片只靠它识别条目，不读正文。 */
export const LIBRARY_EXCERPT_MAX_CODEPOINTS = 100;

/**
 * 轻量摘要：折叠连续空白后取前 100 个码点。
 * 按码点迭代再拼接，永远不可能切出一半代理项（切开 emoji/组合字符的首字节）。
 */
export function firstExcerpt(content: string): string {
  const folded = content.replace(/\s+/gu, " ").trim();
  if (!folded) return "";
  let out = "";
  let count = 0;
  for (const codePoint of folded) {
    if (count >= LIBRARY_EXCERPT_MAX_CODEPOINTS) break;
    out += codePoint;
    count += 1;
  }
  return out;
}

/** 受管随手记：每个资料空间内幂等唯一，标题固定。 */
const SCRATCHPAD_TITLE = "随手记";
const SCRATCHPAD_DELETE_ERROR = "受管随手记不能删除：每个资料空间只有一份随手记，请清空正文、拆分（splitScratchpad）或移入其它笔记后再处理";
/** 单次回填上限：绝不在一次页面请求里回读上千篇老正文。 */
const LIBRARY_EXCERPT_BACKFILL_LIMIT = 100;
/** 只读文件头部即可算 100 字摘要（折叠空白后最多消耗几百码点）。 */
const LIBRARY_EXCERPT_READ_CHARS = 2048;

function guessMime(filename: string): string {
  const ext = extname(filename).toLowerCase();
  switch (ext) {
    case ".md":
      return "text/markdown";
    case ".html":
    case ".htm":
      return "text/html";
    case ".csv":
      return "text/csv";
    case ".json":
      return "application/json";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".avif":
      return "image/avif";
    case ".bmp":
      return "image/bmp";
    case ".ico":
      return "image/x-icon";
    case ".svg":
      return "image/svg+xml";
    case ".pdf":
      return "application/pdf";
    default:
      return "application/octet-stream";
  }
}


const DOODLE_SCENE_LIMIT = 4 * 1024 * 1024;

export class LibraryService {
  private readonly repo: LibraryRepository;
  readonly root: string;
  private readonly indexMaintenance: LibraryIndexMaintenance;
  /** Best-effort mirror of personal markdown notes into the SAG evidence pool. */
  private noteMutation?: (event:
    | { type: "upsert"; id: string; title: string; content: string; updatedAt: number }
    | { type: "delete"; id: string }) => void;

  constructor(
    private readonly db: AppDatabase,
    opts?: { libraryRoot?: string },
  ) {
    this.repo = new LibraryRepository(db.connection);
    this.root = opts?.libraryRoot ?? getLibraryDir();
    mkdirSync(this.root, { recursive: true });
    this.indexMaintenance = new LibraryIndexMaintenance(this.db, this.repo, {
      absolutePath: (item) => this.absolutePath(item),
      assertManagedFile: (path) => this.assertManagedFile(path),
      isManagedFileSafe: (path) => this.isManagedFileSafe(path),
    });
  }

  /** Wired once by the host; the hook itself is wrapped by the caller and never throws. */
  setNoteMutationHook(hook: typeof this.noteMutation): void { this.noteMutation = hook; }

  private mirrorNote(event: { type: "upsert"; id: string; title: string; content: string; updatedAt: number } | { type: "delete"; id: string }, spaceId: string, kind: LibraryItemDto["kind"]): void {
    if (kind !== "markdown" || this.repo.getSpace(spaceId)?.kind !== "personal") return;
    try { this.noteMutation?.(event); } catch { /* memory bookkeeping must not fail the write */ }
  }

  /** 仅兼容既有个人资料/旧版本数据的显式恢复入口；普通启动和查询不再创建个人资料。 */
  ensureReady(): LibrarySpaceDto {
    const existing = this.repo.getSpace(LIBRARY_PERSONAL_SPACE_ID);
    if (existing) return existing;
    const now = Date.now();
    const personal: LibrarySpaceDto = {
      id: LIBRARY_PERSONAL_SPACE_ID,
      name: "我的文档",
      kind: "personal",
      createdAt: now,
      updatedAt: now,
    };
    this.repo.insertSpace(personal);
    // 引导文只在 personal 空间首次创建时播种；用户删除后不得在 snapshot() 中自动复活。
    this.seedWelcomeIfEmpty(personal);
    return personal;
  }

  ensureOwnedSpace(owner: LibraryOwnerScope): LibrarySpaceDto {
    return this.withOwnerName(ensureOwnedLibrarySpace(this.db, this.repo, owner, (req) => this.createSpace(req), () => this.ensureReady()));
  }

  resolveTaskScope(taskId?: string | null, projectFallback?: string | null, options?: LibraryTaskScopeOptions): LibraryTaskScope {
    return resolveLibraryTaskScope(this.db, this.repo, taskId, projectFallback, options);
  }

  isSpaceVisibleInScope(space: LibrarySpaceDto, scope: LibraryTaskScope): boolean {
    return isLibrarySpacePermittedForProject(space, scope.projectId) && scope.visibleSpaceIds.has(space.id);
  }

  isItemVisibleInScope(item: LibraryItemDto, scope: LibraryTaskScope): boolean {
    const space = this.repo.getSpace(item.spaceId);
    return Boolean(!item.trashedAt && space && this.isSpaceVisibleInScope(space, scope) && itemVisibleInTaskScope(item, scope));
  }

  isSpaceWritableInScope(space: LibrarySpaceDto, scope: LibraryTaskScope): boolean {
    if (!scope.writableSpaceIds.has(space.id) || !this.isSpaceVisibleInScope(space, scope)) return false;
    if (scope.projectId && this.isProjectArchived(scope.projectId)) return false;
    if (space.projectId) return space.projectId === scope.projectId && !this.isProjectArchived(space.projectId);
    if (space.workspaceId) return space.workspaceId === scope.workspaceId && Boolean(this.db.getSpace(space.workspaceId)) && !this.db.isSpaceEffectiveArchived(space.workspaceId);
    // 老版本个人空间只允许显式引用读取，不允许临时任务写回。
    return false;
  }

  isItemWritableInScope(item: LibraryItemDto, scope: LibraryTaskScope): boolean {
    const space = this.repo.getSpace(item.spaceId);
    return Boolean(space && this.isSpaceWritableInScope(space, scope));
  }

  listItemsInScope(scope: LibraryTaskScope): LibraryItemDto[] {
    return this.repo.listItemsInScope(queryScopeForTask(scope));
  }

  listItemsForTask(taskId?: string | null, projectFallback?: string | null): LibraryItemDto[] {
    return this.listItemsInScope(this.resolveTaskScope(taskId, projectFallback));
  }

  searchInScope(query: string, scope: LibraryTaskScope): LibraryListRowDto[] {
    return this.search(query, queryScopeForTask(scope));
  }

  searchForTask(query: string, taskId?: string | null, projectFallback?: string | null): LibraryListRowDto[] {
    return this.searchInScope(query, this.resolveTaskScope(taskId, projectFallback));
  }

  searchOwnedScope(query: string, owner: LibraryOwnerScope, reference?: LibraryOwnerReference, filter?: LibrarySearchRequest["filter"]): LibraryListRowDto[] {
    return this.search(query, this.ownedSearchScope(owner, reference, filter));
  }

  private ownedSearchScope(owner: LibraryOwnerScope, reference?: LibraryOwnerReference, filter?: LibrarySearchRequest["filter"]): LibraryQueryScope {
    const scope = ownedLibraryQueryScope(this.db, this.repo, owner, reference);
    if (!filter) return scope;
    const hiddenFolders = filter.hideDotfiles === true ? hiddenLibraryCollectionIds(this.repo.listCollections()) : undefined;
    if (!hiddenFolders && filter.spaceId && !filter.collectionIds && !filter.tag && !filter.favorite && scope.spaceIds.has(filter.spaceId)) {
      return { spaceIds: new Set([filter.spaceId]) };
    }
    const collections = filter.collectionIds && new Set(filter.collectionIds);
    const itemIds = new Set(this.repo.listItemsInScope(scope).filter((item) =>
      (!filter.spaceId || item.spaceId === filter.spaceId) && (!collections || collections.has(item.collectionId))
      && (!filter.tag || item.tags?.includes(filter.tag)) && (!filter.favorite || item.favorite)
      && (!hiddenFolders || isVisibleLibraryFile(item, hiddenFolders))).map((item) => item.id));
    return { spaceIds: new Set(), itemIds };
  }

  deepSearchOwnedScope(request: import("../../shared/library-ipc").LibraryScopedDeepSearchRequest,
    resolveJudge: () => Promise<LibraryEvidenceJudge>) {
    if (request?.owner?.type !== "project" && request?.owner?.type !== "workspace") {
      throw new Error("深搜需要明确的项目或工作空间归属");
    }
    return this.deepSearch(request.query, request.limit,
      () => this.ownedSearchScope(request.owner, request.reference, request.filter), resolveJudge);
  }

  deepSearchInTaskScope(query: string, limit: number | undefined, resolveScope: () => LibraryTaskScope,
    resolveJudge: () => Promise<LibraryEvidenceJudge>, signal?: AbortSignal) {
    return this.deepSearch(query, limit, () => queryScopeForTask(resolveScope()), resolveJudge, signal);
  }

  readOwnedEvidence(request: import("../../shared/library-ipc").LibraryScopedEvidenceRequest): { text: string } {
    if (request?.owner?.type !== "project" && request?.owner?.type !== "workspace") {
      throw new Error("证据回读需要明确的项目或工作空间归属");
    }
    const { source, owner, reference, filter, itemId } = request;
    const scope = this.ownedSearchScope(owner, reference, filter);
    const text = this.repo.readDeepSearchPassage(scope, itemId, source.startOffset, source.chunkHash);
    if (text === undefined || source.startOffset + text.length !== source.endOffset) {
      throw new Error("证据片段已更新或超出当前资料范围，请重新深搜");
    }
    return { text };
  }

  private deepSearch(query: string, limit: number | undefined, scope: () => LibraryQueryScope,
    resolveJudge: () => Promise<LibraryEvidenceJudge>, signal?: AbortSignal) {
    return runLibraryDeepSearch({
      query, limit, scope, resolveJudge, signal,
      index: {
        candidates: (current, terms, seen, count) => this.repo.deepSearchCandidates(current, terms, seen, count),
        current: (current, passage) => this.repo.isDeepSearchPassageCurrent(current, passage),
        frequencies: (current, terms) => this.repo.deepSearchTermFrequencies(current, terms),
      },
    });
  }

  materialRetrievalUsesHybrid(owner?: LibraryOwnerScope | null): boolean {
    if (owner?.type === "project") return resolveMaterialRetrievalScope(this.db, { kind: "project", id: owner.projectId }).effective === "hybrid";
    if (owner?.type === "workspace") return resolveMaterialRetrievalScope(this.db, { kind: "space", id: owner.workspaceId }).effective === "hybrid";
    return getMaterialRetrievalSettings(this.db).mode === "hybrid";
  }

  async semanticCandidates(
    query: string,
    resolveScope: () => LibraryQueryScope,
    limit: number,
    provider: WorkspaceSemanticProvider,
    isEnabled: () => boolean,
  ): Promise<SemanticCandidate[]> {
    const scope = resolveScope();
    if (!isEnabled()) return [];
    const hybrid = new Set(hybridLibrarySpaceIds(this.db));
    const allowedLibrarySpaceIds = [...scope.spaceIds].filter((id) => hybrid.has(id));
    const allowedLibraryCollectionIds = [...scope.collectionIds ?? []].filter((id) => {
      const folder = this.repo.getCollection(id);
      return Boolean(folder && hybrid.has(folder.spaceId));
    });
    const allowedLibraryItemIds = [...scope.itemIds ?? []].filter((id) => {
      const item = this.repo.getItem(id);
      return Boolean(item && hybrid.has(item.spaceId));
    });
    if (!allowedLibrarySpaceIds.length && !allowedLibraryCollectionIds.length && !allowedLibraryItemIds.length) return [];
    const candidates = await provider.search({ query, limit, allowedLibrarySpaceIds, allowedLibraryCollectionIds, allowedLibraryItemIds });
    if (!isEnabled()) return [];
    const currentScope = resolveScope();
    const currentHybrid = new Set(hybridLibrarySpaceIds(this.db));
    return candidates.filter(({ itemId }) => {
      const item = this.repo.getItem(itemId);
      return item && currentHybrid.has(item.spaceId) && this.itemInQueryScope(item, currentScope);
    });
  }

  private itemInQueryScope(item: LibraryItemDto, scope: LibraryQueryScope): boolean {
    return item.trashedAt == null && (scope.spaceIds.has(item.spaceId) || scope.itemIds?.has(item.id) === true
      || (item.collectionId !== null && scope.collectionIds?.has(item.collectionId) === true));
  }

  private readonly searchRouter = new SemanticRouter();
  private queryProvider?: WorkspaceSemanticProvider;

  async searchAsync(request: LibrarySearchRequest): Promise<LibraryListRowDto[]> {
    const { query, owner, reference, filter } = request;
    const scope = () => owner ? this.ownedSearchScope(owner, reference, filter)
      : { spaceIds: new Set(this.repo.listSpaces().map((space) => space.id)) };
    const rows = this.search(query, scope());
    const lexical = rows.flatMap((row) => {
      const item = this.repo.getItem(row.id);
      return item ? [this.resourceHit(item, query, 2)] : [];
    });
    const candidates = await this.normalSemanticSearch(query, lexical, scope, 80, () => this.materialRetrievalUsesHybrid(owner));
    const currentScope = scope();
    if (!candidates.length) return rows.filter((row) => {
      const item = this.repo.getItem(row.id);
      return item && this.itemInQueryScope(item, currentScope);
    });
    const names = new Map(this.repo.listSpaces().map((space) => [space.id, space.name]));
    return fuseHits(lexical, candidates, (id) => this.repo.getItem(id) ?? undefined, 80).flatMap(({ id }) => {
      const item = this.repo.getItem(id);
      return item && this.itemInQueryScope(item, currentScope) ? [this.toRow(item, names.get(item.spaceId) ?? "资料库")] : [];
    });
  }

  async retrieveForTaskAsync(query: string, taskId: string, limit: number, kind?: LibraryItemKind): Promise<LibraryRetrievalHitDto[]> {
    const scope = () => queryScopeForTask(this.resolveTaskScope(taskId));
    const lexical = this.retrieve(query, { ...scope(), limit }).filter((hit) => !kind || hit.kind === kind);
    const resolve = () => {
      const current = scope();
      return kind ? { spaceIds: new Set<string>(), itemIds: new Set(this.repo.listItemsInScope(current)
        .filter((item) => item.kind === kind).map((item) => item.id)) } : current;
    };
    const byId = new Map(lexical.map((hit) => [hit.itemId, hit]));
    const resources = lexical.flatMap((hit) => {
      const item = this.repo.getItem(hit.itemId);
      return item ? [this.resourceHit(item, query, hit.rank, hit.snippet)] : [];
    });
    const candidates = await this.normalSemanticSearch(query, resources, resolve, limit,
      () => this.materialRetrievalUsesHybrid(this.resolveTaskScope(taskId).defaultOwner));
    const current = resolve();
    const hits = candidates.length ? fuseHits(resources, candidates, (id) => this.repo.getItem(id) ?? undefined, limit) : resources;
    return hits.flatMap((hit) => {
      const item = this.repo.getItem(hit.id);
      if (!item || !this.itemInQueryScope(item, current)) return [];
      const existing = byId.get(item.id);
      if (hit.matchedBy !== "semantic" && existing) return [existing];
      return [{
        itemId: item.id, title: item.title, kind: item.kind, spaceId: item.spaceId,
        rank: 4, snippet: hit.preview, favorite: item.favorite, sourceType: item.sourceType,
        sourceTaskId: item.sourceTaskId, updatedAt: item.updatedAt,
      }];
    });
  }

  private resourceHit(item: LibraryItemDto, query: string, rank: number, preview = ""): WorkspaceResourceHit {
    const needle = query.trim().toLowerCase();
    const matchedBy = item.title.toLowerCase().includes(needle) ? "title" : item.filename.toLowerCase().includes(needle) ? "filename"
      : rank <= 2 ? "fts" : "fallback";
    return {
      resourceType: "library", id: item.id, spaceId: item.spaceId, title: item.title, filename: item.filename,
      preview, matchedBy, score: rank, freshness: item.updatedAt, provider: "library", kind: item.kind,
    };
  }

  private async normalSemanticSearch(
    query: string, lexical: WorkspaceResourceHit[], resolveScope: () => LibraryQueryScope, limit: number, enabled: () => boolean,
  ): Promise<SemanticCandidate[]> {
    if (!query.trim() || !enabled() || !this.searchRouter.shouldFallback({ query, lexicalHits: lexical }).shouldFallback) return [];
    try {
      return await this.semanticCandidates(query, resolveScope, limit, this.queryProvider ??= new WorkspaceSemanticProvider(this.db), enabled);
    } catch {
      // The lexical route remains available while a semantic model is absent or unavailable.
      return [];
    }
  }

  retrieveInScope(query: string, scope: LibraryTaskScope, opts?: { limit?: number }): LibraryRetrievalHitDto[] {
    return this.retrieve(query, { ...queryScopeForTask(scope), limit: opts?.limit });
  }

  defaultSpaceForTask(taskId?: string | null, projectFallback?: string | null): LibrarySpaceDto {
    const scope = this.resolveTaskScope(taskId, projectFallback);
    if (!scope.defaultOwner) {
      const task = scope.taskId ? this.db.getTask(scope.taskId) : undefined;
      if (task && !task.projectId && !task.spaceId) throw new Error("独立任务没有长期资料库，请将长期资料归入项目或工作空间");
      throw new Error("无法确定有效任务的资料归属");
    }
    const space = this.ensureOwnedSpace(scope.defaultOwner);
    if (!this.isSpaceWritableInScope(space, this.resolveTaskScope(taskId, projectFallback))) {
      throw new Error("当前任务的资料归属已归档或不可写");
    }
    return space;
  }

  snapshot(): LibrarySnapshotDto {
    const spaces = this.repo.listSpaces().map((space) => this.withOwnerName(space));
    const collections = this.repo.listCollections();
    const items = this.repo.listItems();
    const ownerName = this.ownerName();
    const spaceName = new Map(spaces.map((s) => [s.id, s.name]));
    const recent = this.repo.listRecent().map((item) => this.toRow(item, spaceName.get(item.spaceId) ?? "我的文档"));
    return {
      spaces,
      collections,
      items,
      recent,
      artifacts: this.listLocalArtifacts(ownerName),
      storage: { usedBytes: this.repo.totalBytes() },
      ownerName,
    };
  }

  /**
   * 轻量作用域摘要：只返回该归属可见的空间/集合/条目与最近访问。
   * 刻意不读 listLocalArtifacts / totalBytes：那是全库投影，跨归属，也会阻塞一个只看几篇笔记的页面。
   */
  listScopeSummary(owner: LibraryOwnerScope): LibraryScopeSummaryDto {
    const ownerName = this.ownerName();
    const scope = ownedLibraryQueryScope(this.db, this.repo, owner);
    if (!scope.spaceIds.size) return { spaces: [], collections: [], items: [], recent: [], ownerName };
    // 先回填再读：同一次调用就能看到新摘要，不必等下一次刷新。
    this.backfillExcerpts(scope);
    const spaces = this.repo.listSpaces()
      .filter((space) => scope.spaceIds.has(space.id))
      .map((space) => this.withOwnerName(space));
    const collections = this.repo.listCollections().filter((collection) => scope.spaceIds.has(collection.spaceId));
    const items = this.repo.listItemsInScope(scope);
    const spaceName = new Map(spaces.map((space) => [space.id, space.name]));
    const recent = this.repo.listRecent()
      .filter((item) => scope.spaceIds.has(item.spaceId))
      .map((item) => this.toRow(item, spaceName.get(item.spaceId) ?? "资料库"));
    return { spaces, collections, items, recent, ownerName };
  }

  /**
   * 老条目摘要回填：单次最多 100 条，只读受管文件的头部（不回读整份大文件）。
   * 读不到的文件不再留在候选池（写入空摘要标记“已尝试”），避免同一批永远堵在队首。
   */
  private backfillExcerpts(scope: LibraryQueryScope, limit = LIBRARY_EXCERPT_BACKFILL_LIMIT): number {
    const candidates = this.repo.listMissingExcerptCandidates(scope, limit);
    let filled = 0;
    for (const item of candidates) {
      let excerpt = "";
      try { excerpt = firstExcerpt(this.readContent(item.id, LIBRARY_EXCERPT_READ_CHARS).content); }
      catch { excerpt = ""; }
      this.repo.setExcerpt(item.id, excerpt);
      filled += 1;
    }
    return filled;
  }

  listItems(spaceId: string, collectionId?: string | null): LibraryItemDto[] {
    return this.repo.listItems(spaceId, collectionId);
  }

  /** 全量条目（Agent 工具用；可选按空间过滤） */
  listAllItems(spaceId?: string): LibraryItemDto[] {
    return this.repo.listItems(spaceId);
  }

  getItem(id: string): LibraryItemDto | null {
    return this.repo.getItem(id);
  }

  /** 空间查询（Agent 工具授权与测试共用） */
  getSpace(id: string): LibrarySpaceDto | null {
    return this.repo.getSpace(id);
  }

  /** 集合查询（Agent 工具作用域校验用） */
  getCollection(id: string): LibraryCollectionDto | null {
    return this.repo.getCollection(id);
  }

  /** 资料库文件夹列表（Workspace binding UI / scope resolver 共用）。 */
  listCollections(spaceId?: string): LibraryCollectionDto[] {
    return this.repo.listCollections(spaceId);
  }

  /** 文件夹作用域包含自身 + 全部后代；跨空间移动被 LibraryService 禁止，因此 id 集合稳定归属同一 space。 */
  listCollectionSubtreeIds(collectionId: string): string[] {
    const root = this.repo.getCollection(collectionId);
    if (!root) return [];
    return [root.id, ...this.repo.listCollectionsRecursive(root.spaceId, root.id).map((c) => c.id)];
  }

  /** 项目是否归档（写工具门禁：归档项目只读） */
  isProjectArchived(projectId: string): boolean {
    try {
      const row = this.db.connection
        .prepare(`SELECT archived FROM projects WHERE id = ?`)
        .get(projectId) as { archived: number } | undefined;
      return Boolean(row?.archived);
    } catch {
      return false;
    }
  }

  /** Artifact 来源作用域（Agent save_artifact 校验：本任务或同项目任务的产物才可晋升） */
  getArtifactScope(artifactId: string): { taskId: string | null; projectId: string | null } | null {
    try {
      const row = this.db.connection
        .prepare(
          `SELECT a.task_id, t.project_id
           FROM artifacts a
           LEFT JOIN tasks t ON t.id = a.task_id
           WHERE a.id = ?`,
        )
        .get(artifactId) as { task_id: string | null; project_id: string | null } | undefined;
      return row ? { taskId: row.task_id, projectId: row.project_id } : null;
    } catch {
      return null;
    }
  }

  listSpaces(): LibrarySpaceDto[] {
    return this.repo.listSpaces();
  }

  /* ---------------- Spaces ---------------- */

  createSpace(req: LibraryCreateSpaceRequest): LibrarySpaceDto {
    if (req.projectId && req.workspaceId) throw new Error("资料空间只能归属于一个项目或工作空间");
    if (req.projectId && !this.projectExists(req.projectId)) {
      throw new Error("项目不存在");
    }
    if (req.projectId && this.isProjectArchived(req.projectId)) {
      throw new Error(ARCHIVED_PROJECT_WRITE_GUIDANCE);
    }
    if (req.workspaceId && !this.db.getSpace(req.workspaceId)) throw new Error("工作空间不存在");
    if (req.workspaceId && this.db.isSpaceEffectiveArchived(req.workspaceId)) throw new Error("已归档工作空间的资料只可读取");
    const name = limitText(safeName(req.name), LIBRARY_NAME_MAX_CHARS, "空间名称");
    const now = Date.now();
    const space: LibrarySpaceDto = {
      id: randomUUID(),
      name,
      kind: "team",
      projectId: req.projectId,
      workspaceId: req.workspaceId,
      createdAt: now,
      updatedAt: now,
    };
    const spacePath = this.spaceDir(space.id);
    let rowInserted = false;
    try {
      this.repo.insertSpace(space);
      rowInserted = true;
      mkdirSync(spacePath, { recursive: true });
      return this.withOwnerName(space);
    } catch (error) {
      let retained = false;
      if (rowInserted) {
        try { this.repo.deleteSpace(space.id); rowInserted = false; }
        catch { retained = true; }
      }
      if (!rowInserted) {
        try { rmSync(spacePath, { recursive: true, force: true }); }
        catch { retained = true; }
      }
      if (retained) {
        throw new LibraryMaterializationPartialStateError(
          "space",
          space.id,
          existsSync(spacePath) ? spacePath : undefined,
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    }
  }

  listProjectSpaces(projectId: string): LibrarySpaceDto[] {
    return this.repo.listProjectSpaces(projectId).map((space) => this.withOwnerName(space));
  }

  listWorkspaceSpaces(workspaceId: string): LibrarySpaceDto[] {
    return this.repo.listWorkspaceSpaces(workspaceId).map((space) => this.withOwnerName(space));
  }

  renameSpace(id: string, name: string): LibrarySpaceDto {
    const space = this.repo.getSpace(id);
    if (!space) throw new Error("空间不存在");
    if (space.kind === "personal") throw new Error("个人文档空间不能改名");
    this.assertSpaceWritable(space);
    const next = safeName(name);
    const now = Date.now();
    this.repo.updateSpace(id, next, now);
    return { ...space, name: next, updatedAt: now };
  }

  /**
   * 删除空间：递归删除其全部集合/条目/受管文件后删空间行。
   * 项目资料随项目删除（deleteProjectLibrary）走同一路径，语义一致。
   */
  deleteSpace(id: string): void {
    const space = this.repo.getSpace(id);
    if (!space) throw new Error("空间不存在");
    if (space.kind === "personal") throw new Error("个人文档空间不能删除");
    this.assertSpaceWritable(space);
    this.deleteSpaceUnchecked(space);
  }

  private deleteSpaceUnchecked(space: LibrarySpaceDto): void {
    const items = this.repo.listItems(space.id, undefined, true);
    const collections = this.repo.listCollections(space.id);
    // Durable DB state is the commit point. Files are removed only after the entire hierarchy
    // has been deleted successfully, so a DB failure can never leave live rows pointing at missing files.
    this.db.connection.transaction(() => {
      for (const item of items) this.repo.deleteItem(item.id);
      for (const collection of [...collections].reverse()) {
        this.db.deleteLibraryCollectionLinks(collection.id);
        this.repo.deleteCollection(collection.id);
      }
      this.db.deleteLibrarySpaceLinks(space.id);
      this.repo.deleteSpace(space.id);
    })();
    for (const item of items) this.removeFileAfterDurableDelete(item);
    try { rmSync(this.spaceDir(space.id), { recursive: true, force: true }); }
    catch (error) { console.warn(`[Library] 空间 ${space.id} 已删除，但目录清理失败（orphan）`, error); }
  }
  /** 项目删除语义：级联删除该项目全部资料空间（集合/条目/版本/引用/受管文件）。personal 不受影响。 */
  deleteProjectLibrary(projectId: string): void {
    for (const space of this.repo.listProjectSpaces(projectId)) {
      this.deleteSpaceUnchecked(space);
    }
  }

  /* ---------------- Collections ---------------- */

  createCollection(req: LibraryCreateCollectionRequest): LibraryCollectionDto {
    this.requireWritableSpace(req.spaceId);
    const parentId = req.parentId ?? null;
    if (parentId) this.requireCollectionInSpace(req.spaceId, parentId);
    const now = Date.now();
    const collection: LibraryCollectionDto = {
      id: randomUUID(),
      spaceId: req.spaceId,
      parentId,
      name: limitText(safeName(req.name?.trim() || "未命名文件夹"), LIBRARY_NAME_MAX_CHARS, "集合名称"),
      owner: this.ownerName(),
      createdAt: now,
      updatedAt: now,
    };
    this.repo.insertCollection(collection);
    return collection;
  }

  renameCollection(req: LibraryRenameCollectionRequest): LibraryCollectionDto {
    const collection = this.repo.getCollection(req.id);
    if (!collection) throw new Error("集合不存在");
    this.requireWritableSpace(collection.spaceId);
    const next = { ...collection, name: limitText(safeName(req.name), LIBRARY_NAME_MAX_CHARS, "集合名称"), updatedAt: Date.now() };
    this.repo.updateCollection(next);
    return next;
  }

  /** 移动集合：必须同空间；禁止移入自身/后代（环校验）；禁止跨 scope/project */
  moveCollection(req: LibraryMoveCollectionRequest): LibraryCollectionDto {
    const collection = this.repo.getCollection(req.id);
    if (!collection) throw new Error("集合不存在");
    this.requireWritableSpace(collection.spaceId);
    const targetParentId = req.parentId ?? null;
    if (targetParentId) {
      if (targetParentId === collection.id) throw new Error("不能把集合移入自身");
      const parent = this.repo.getCollection(targetParentId);
      if (!parent || parent.spaceId !== collection.spaceId) {
        throw new Error("目标集合不存在或不属于同一空间（禁止跨项目/跨作用域移动）");
      }
      // 环校验：目标位于本集合子树内（目标祖先链含本集合）→ 拒绝
      if (this.repo.collectionAncestors(targetParentId).includes(collection.id)) {
        throw new Error("不能把集合移入自己的子集合");
      }
    }
    const next = { ...collection, parentId: targetParentId, updatedAt: Date.now() };
    this.repo.updateCollection(next);
    return next;
  }

  /** 删除集合：递归删除子集合 + 全部条目（受管文件） */
  deleteCollection(id: string): void {
    const collection = this.repo.getCollection(id);
    if (!collection) throw new Error("集合不存在");
    this.requireWritableSpace(collection.spaceId);
    this.deleteCollectionRecursive(collection);
  }

  /* ---------------- Items ---------------- */

  private itemTitle(spaceId: string, input: string): string {
    const title = safeName(input);
    return this.repo.getSpace(spaceId)?.projectId ? title : limitText(title, LIBRARY_TITLE_MAX_CHARS, "标题");
  }

  createItem(req: LibraryCreateItemRequest, clipSource?: LibraryClipSource, tags?: string[], scratchpad = false): LibraryItemDto {
    this.requireWritableSpace(req.spaceId);
    if (req.collectionId) this.requireCollectionInSpace(req.spaceId, req.collectionId);
    const title = this.itemTitle(req.spaceId, req.title?.trim() || defaultTitle(req.kind));
    const now = Date.now();
    const id = randomUUID();
    const ext = extForKind(req.kind);
    const filename = `${title}${ext}`;
    const item: LibraryItemDto = {
      id,
      spaceId: req.spaceId,
      collectionId: req.collectionId ?? null,
      kind: req.kind,
      title,
      filename,
      mimeType: mimeForKind(req.kind),
      sizeBytes: 0,
      owner: this.ownerName(),
      favorite: false,
      clipSource,
      scratchpad: scratchpad ? true : undefined,
      chatRef: req.chatRef,
      tags,
      sourceType: "created",
      createdAt: now,
      updatedAt: now,
      lastVisitedAt: now,
    };
    const body = req.content ?? seedContent(req.kind, title);
    this.assertContentLength(req.spaceId, body);
    item.sizeBytes = Buffer.byteLength(body);
    item.contentHash = sha256(body);
    item.excerpt = firstExcerpt(body);
    const created = this.commitNewManagedItem(item, () => this.writeManagedFile(item, body));
    if (req.kind === "markdown") this.mirrorNote({ type: "upsert", id: created.id, title: created.title, content: body, updatedAt: created.updatedAt }, created.spaceId, created.kind);
    return created;
  }

  createUrl(req: LibraryCreateUrlRequest): LibraryItemDto {
    this.requireWritableSpace(req.spaceId);
    if (req.collectionId) this.requireCollectionInSpace(req.spaceId, req.collectionId);
    const raw = req.url.trim();
    if (!raw) throw new Error("URL 不能为空");
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("URL 格式无效");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("仅支持 http(s) 链接");
    }
    const title = this.itemTitle(req.spaceId, req.title?.trim() || url.hostname + url.pathname.replace(/\/+$/, ""));
    const now = Date.now();
    const item: LibraryItemDto = {
      id: randomUUID(),
      spaceId: req.spaceId,
      collectionId: req.collectionId ?? null,
      kind: "url",
      title,
      filename: `${title}.url`,
      mimeType: mimeForKind("url"),
      sizeBytes: 0,
      owner: this.ownerName(),
      favorite: false,
      url: url.href,
      sourceType: "url",
      extractStatus: "pending",
      createdAt: now,
      updatedAt: now,
      lastVisitedAt: now,
    };
    this.repo.insertItem(item);
    return item;
  }

  updateItem(req: LibraryUpdateItemRequest): LibraryItemDto {
    const item = this.repo.getItem(req.id);
    if (!item) throw new Error("条目不存在");
    this.requireWritableSpace(item.spaceId);
    const next = { ...item, updatedAt: Date.now() };
    if (req.title !== undefined) {
      next.title = this.itemTitle(item.spaceId, req.title);
      next.filename = item.kind === "url" ? `${next.title}.url` : `${next.title}${extname(item.filename) || extForKind(item.kind)}`;
    }
    if (req.collectionId !== undefined) {
      const target = req.collectionId ?? null;
      if (target) this.requireCollectionInSpace(item.spaceId, target);
      next.collectionId = target;
    }
    const unchanged = next.title === item.title && next.filename === item.filename && next.collectionId === item.collectionId;
    if (unchanged) return item;
    try {
      this.repo.updateItem(next);
      this.refreshFts(next);
      return next;
    } catch (error) {
      const rollbackErrors: string[] = [];
      try { this.repo.updateItem(item); }
      catch (rollbackError) { rollbackErrors.push(`metadata=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
      try { this.refreshFts(item); }
      catch (rollbackError) { rollbackErrors.push(`fts=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
      if (rollbackErrors.length) {
        throw new LibraryUpdatePartialStateError(
          item.id,
          item.kind === "url" ? undefined : this.absolutePath(item),
          error instanceof Error ? error.message : String(error),
          rollbackErrors.join("; "),
        );
      }
      throw error;
    }
  }
  favorite(req: LibraryFavoriteRequest): LibraryItemDto {
    const item = this.repo.getItem(req.id);
    if (!item) throw new Error("条目不存在");
    this.requireWritableSpace(item.spaceId);
    const next = { ...item, favorite: Boolean(req.favorite), updatedAt: Date.now() };
    this.repo.updateItem(next);
    return next;
  }

  listVersions(itemId: string): import("../../shared/library-ipc").LibraryVersionDto[] {
    return this.repo.listVersions(itemId);
  }

  readVersion(itemId: string, version: number): string {
    if (!this.repo.getItem(itemId)) throw new Error("笔记不存在或已移入回收站");
    const bytes = this.versionBytes(itemId, version, LIBRARY_INLINE_FILE_MAX_BYTES);
    if (!bytes) throw new Error("此旧版本只保留了记录，正文副本已不可用");
    return bytes.toString("utf8");
  }

  private versionBytes(itemId: string, version: number, maxFileBytes?: number): Buffer | null {
    const entry = this.repo.versionContent(itemId, version);
    if (!entry) throw new Error("此版本不存在");
    let bytes: Buffer | null = entry.snapshot;
    if (!bytes && this.isManagedFileSafe(entry.path) && existsSync(entry.path)) {
      if (maxFileBytes !== undefined && statSync(entry.path).size > maxFileBytes) throw new Error("此历史版本过大，无法内联打开");
      bytes = readFileSync(entry.path);
    }
    return bytes && createHash("sha256").update(bytes).digest("hex") === entry.content_hash ? bytes : null;
  }

  createNoteBackup(owner: LibraryOwnerScope): LibraryNotesBackup {
    const { spaceIds } = ownedLibraryQueryScope(this.db, this.repo, owner);
    const folders = [...spaceIds].flatMap((id) => this.repo.listCollections(id));
    const items = [...spaceIds].flatMap((id) => this.repo.listItems(id, undefined, true)).map((item) => {
      const path = this.absolutePath(item);
      if (path) this.assertManagedFile(path);
      return { item, body: path ? readFileSync(path).toString("base64") : null,
        history: this.repo.listVersions(item.id).map((version) => ({
          id: version.id, version: version.version, contentHash: version.contentHash, createdBy: version.createdBy,
          createdAt: version.createdAt, body: this.versionBytes(item.id, version.version)?.toString("base64") ?? null,
        })) };
    });
    return { format: "mybuddy-notes", version: 1, folders, items };
  }

  restoreNoteBackup(owner: LibraryOwnerScope, backup: LibraryNotesBackup): { restored: number; skipped: number } {
    const defaultSpace = this.ensureOwnedSpace(owner).id;
    const spaceIds = ownedLibraryQueryScope(this.db, this.repo, owner).spaceIds;
    const written: LibraryItemDto[] = [];
    let restored = 0, skipped = 0;
    try {
      this.db.connection.transaction(() => {
        const targetSpace = (id: string) => spaceIds.has(id) ? id : defaultSpace;
        const pending = new Map(backup.folders.map((folder) => [folder.id, folder]));
        if (pending.size !== backup.folders.length || new Set(backup.items.map((entry) => entry.item.id)).size !== backup.items.length) {
          throw new Error("备份中存在重复的资料 ID");
        }
        while (pending.size) {
          let progressed = false;
          for (const folder of pending.values()) {
            if (folder.parentId && pending.has(folder.parentId)) continue;
            const spaceId = targetSpace(folder.spaceId);
            this.requireOwnedNoteDestination(owner, spaceId, folder.parentId);
            const existing = this.repo.getCollection(folder.id);
            if (existing && existing.spaceId !== spaceId) throw new Error("备份文件夹 ID 与其他范围的资料冲突");
            if (!existing) this.repo.insertCollection({ ...folder, spaceId });
            pending.delete(folder.id); progressed = true;
          }
          if (!progressed) throw new Error("备份中的文件夹层级无效");
        }
        for (const { item, body, history } of backup.items) {
          const existing = this.repo.getItem(item.id, true);
          if (existing) {
            if (!spaceIds.has(existing.spaceId)) throw new Error("备份笔记 ID 与其他范围的资料冲突");
            skipped++; continue;
          }
          const spaceId = targetSpace(item.spaceId);
          this.requireOwnedNoteDestination(owner, spaceId, item.collectionId);
          const bytes = body === null ? null : Buffer.from(body, "base64");
          if (item.kind === "url" ? bytes !== null || !item.url : bytes === null) throw new Error("备份缺少资料内容");
          const next: LibraryItemDto = { ...item, spaceId, sizeBytes: bytes?.length ?? 0,
            contentHash: bytes ? createHash("sha256").update(bytes).digest("hex") : undefined };
          if (bytes) {
            if (existsSync(this.absolutePath(next))) throw new Error("本地存在同名受管文件，无法安全恢复");
            this.writeManagedFile(next, bytes);
            written.push(next);
          }
          this.repo.insertItem(next);
          for (const { body, ...version } of history) {
            const snapshot = body === null ? undefined : Buffer.from(body, "base64");
            if (snapshot && createHash("sha256").update(snapshot).digest("hex") !== version.contentHash) throw new Error("备份版本校验失败");
            this.repo.insertVersion({ ...version, itemId: item.id, path: this.absolutePath(next) }, snapshot);
          }
          if (!next.trashedAt) this.refreshFts(next);
          restored++;
        }
      })();
      return { restored, skipped };
    } catch (error) {
      for (const item of written) this.removeFileAfterDurableDelete(item);
      throw error;
    }
  }

  listTrashedNotes(owner: LibraryOwnerScope): LibraryItemDto[] {
    const { spaceIds } = ownedLibraryQueryScope(this.db, this.repo, owner);
    return [...spaceIds].flatMap((spaceId) => this.repo.listItems(spaceId, undefined, true).filter((item) => item.trashedAt));
  }

  requireOwnedNoteItems(owner: LibraryOwnerScope, ids: string[], includeTrash = false): LibraryItemDto[] {
    const scope = ownedLibraryQueryScope(this.db, this.repo, owner);
    return [...new Set(ids)].map((id) => {
      const item = this.repo.getItem(id, includeTrash);
      if (!item || !scope.spaceIds.has(item.spaceId)) throw new Error("资料已不属于当前查看范围");
      this.requireWritableSpace(item.spaceId);
      return item;
    });
  }

  requireOwnedNoteDestination(owner: LibraryOwnerScope, spaceId: string, collectionId: string | null): void {
    if (!ownedLibraryQueryScope(this.db, this.repo, owner).spaceIds.has(spaceId)) throw new Error("目标不属于当前查看范围");
    this.requireWritableSpace(spaceId);
    if (collectionId) this.requireCollectionInSpace(spaceId, collectionId);
  }

  resolveOfficeItem(id: string, owner: LibraryOwnerScope, reference?: LibraryOwnerReference, write = false): LibraryItemDto {
    const item = this.repo.getItem(id);
    if (!item || item.kind !== "office" ||
      !this.itemInQueryScope(item, ownedLibraryQueryScope(this.db, this.repo, owner, reference))) {
      throw new Error("办公文档已不属于当前资料范围");
    }
    if (write) {
      if (reference) throw new Error("引用资料只可读取");
      this.requireOwnedNoteDestination(owner, item.spaceId, item.collectionId);
    }
    this.assertManagedFile(this.absolutePath(item));
    return item;
  }

  noteImageUrl(itemId: string, href: string, version?: number): string {
    const source = this.readContent(itemId);
    const body = version === undefined ? source.content : this.readVersion(itemId, version);
    if (!body.includes(href)) throw new Error("图片未关联到此笔记");
    const match = /^mybuddy-library:\/\/local\/([A-Za-z0-9_-]+)\/?$/.exec(href);
    const filename = match ? undefined : decodeURIComponent(href);
    const target = match ? this.repo.getItem(match[1]) : filename && !/[\\/:?#]/.test(filename)
      ? this.repo.findByFilename(source.item.spaceId, filename) : null;
    if (!target || target.spaceId !== source.item.spaceId || target.kind !== "image") throw new Error("图片不在当前笔记的资料位置");
    return this.previewUrl(target.id);
  }

  /** 涂鸦底稿是图片旁边的 sidecar：不进正文、不进索引，图片删除时一起清理。 */
  doodleScenePath(item: LibraryItemDto): string {
    return this.absolutePath(item) + ".doodle.json";
  }

  saveDoodleScene(owner: LibraryOwnerScope, id: string, scene: string): boolean {
    const [item] = this.requireOwnedNoteItems(owner, [id]);
    if (item.kind !== "image") throw new Error("只有图片能带涂鸦底稿");
    if (!scene.trim()) throw new Error("涂鸦底稿为空");
    if (Buffer.byteLength(scene, "utf8") > DOODLE_SCENE_LIMIT) throw new Error("涂鸦底稿超过 4 MiB");
    this.assertManagedFile(this.absolutePath(item));
    writeFileSync(this.doodleScenePath(item), scene, "utf8");
    return true;
  }

  readDoodleScene(owner: LibraryOwnerScope, id: string): string | null {
    const item = this.repo.getItem(id);
    if (!item || !ownedLibraryQueryScope(this.db, this.repo, owner).spaceIds.has(item.spaceId)) {
      throw new Error("涂鸦不在当前查看范围");
    }
    if (item.kind !== "image") return null;
    const path = this.doodleScenePath(item);
    return existsSync(path) ? readFileSync(path, "utf8") : null;
  }

  setNoteMetadata(owner: LibraryOwnerScope, id: string, patch: { tags?: string[]; pinned?: boolean }): LibraryItemDto {
    const [item] = this.requireOwnedNoteItems(owner, [id]);
    const tags = patch.tags === undefined ? item.tags : [...new Set(patch.tags.map((tag) => tag.trim()).filter(Boolean))];
    if (tags && (tags.length > 100 || tags.some((tag) => tag.length > 80))) throw new Error("每篇笔记最多 100 个标签，每个标签最多 80 字");
    const next = { ...item, tags, pinned: patch.pinned ?? item.pinned, updatedAt: Date.now() };
    this.repo.updateItem(next);
    return next;
  }

  setNoteTrashed(owner: LibraryOwnerScope, ids: string[], trash: boolean): void {
    const items = this.requireOwnedNoteItems(owner, ids, true);
    // 受管随手记只有一个落点；进回收站等于让它从固定入口消失，直接拒绝。
    if (trash && items.some((item) => item.scratchpad === true)) throw new Error(SCRATCHPAD_DELETE_ERROR);
    this.db.connection.transaction(() => {
      for (const item of items) {
        if (Boolean(item.trashedAt) === trash) continue;
        const next = { ...item, trashedAt: trash ? Date.now() : undefined, updatedAt: Date.now() };
        this.repo.updateItem(next);
        if (!trash && this.repo.isTextSearchable(item.kind)) this.refreshFts(next);
      }
    })();
    // Trashed notes must leave the evidence pool; restoring one brings its body back.
    for (const item of items) {
      if (trash) this.mirrorNote({ type: "delete", id: item.id }, item.spaceId, item.kind);
      else {
        let content = "";
        try { if (this.repo.isTextReadable(item.kind)) content = this.readContent(item.id).content; } catch { content = ""; }
        if (content) this.mirrorNote({ type: "upsert", id: item.id, title: item.title, content, updatedAt: Date.now() }, item.spaceId, item.kind);
      }
    }
  }

  moveNotes(owner: LibraryOwnerScope, ids: string[], collectionId: string | null): void {
    const items = this.requireOwnedNoteItems(owner, ids);
    const folder = collectionId ? this.repo.getCollection(collectionId) : null;
    if (collectionId && (!folder || items.some((item) => item.spaceId !== folder.spaceId))) throw new Error("只能移动到同一资料位置的文件夹");
    this.db.connection.transaction(() => {
      for (const item of items) this.repo.updateItem({ ...item, collectionId, updatedAt: Date.now() });
    })();
  }

  mergeNotes(owner: LibraryOwnerScope, ids: string[]): LibraryItemDto {
    const items = this.requireOwnedNoteItems(owner, ids);
    if (items.length < 2 || items.some((item) => item.kind !== "markdown" || item.spaceId !== items[0].spaceId)) {
      throw new Error("请选择同一资料位置的至少两篇 Markdown 笔记");
    }
    const [first] = items;
    const content = items.map((item) => {
      const body = this.readContent(item.id);
      if (body.contentTooLarge) throw new Error("大型资料请通过「打开位置」在外部编辑器中合并");
      return body.content;
    }).join("\n\n---\n\n");
    return this.createItem({ spaceId: first.spaceId, collectionId: first.collectionId, kind: "markdown",
      title: `${first.title.slice(0, LIBRARY_TITLE_MAX_CHARS - 7)}（合并）`, content }, undefined,
      [...new Set(items.flatMap((item) => item.tags ?? []))]);
  }

  /** 受管随手记：该空间内幂等唯一（markdown、scratchpad:true、标题固定「随手记」）。 */
  ensureScratchpad(owner: LibraryOwnerScope, spaceId: string): LibraryItemDto {
    if (typeof spaceId !== "string" || !spaceId.trim()) throw new Error("资料空间无效");
    this.requireOwnedNoteDestination(owner, spaceId, null);
    // 查已有 + 创建放在同一事务里，避免并发请求各自查空后建出两份随手记。
    return this.db.connection.transaction(() => {
      const existing = this.repo.listItems(spaceId).find((item) => item.scratchpad === true);
      if (existing) return existing;
      // 空正文：随手记不播模板，让用户直接写；创建时直接带上 scratchpad 标记，不再二次 update。
      return this.createItem({ spaceId, collectionId: null, kind: "markdown", title: SCRATCHPAD_TITLE, content: "" },
        undefined, undefined, true);
    })();
  }

  /**
   * 拆分随手记：正文复制成一篇普通笔记（同空间/同集），随后清空随手记正文。
   * 先建成新笔记再清空：任一步失败原文都还在受管文件里，不会只留丢。
   */
  splitScratchpad(owner: LibraryOwnerScope, id: string): LibraryItemDto {
    const [item] = this.requireOwnedNoteItems(owner, [id]);
    if (item.scratchpad !== true) throw new Error("只能拆分受管随手记");
    const source = this.readContent(item.id);
    if (source.contentTooLarge) throw new Error("随手记太大，请用「打开位置」在外部整理后再拆分");
    const text = source.content;
    if (!text.trim()) throw new Error("随手记是空的，没有可拆分的内容");
    const created = this.createItem({
      spaceId: item.spaceId,
      collectionId: item.collectionId,
      kind: "markdown",
      title: this.splitTitle(text),
      content: text,
    }, undefined, item.tags);
    this.commitTextContent({ id: item.id, content: "" });
    // 随手记正文已清空：证据池里不能再留着旧全文。
    this.mirrorNote({ type: "delete", id: item.id }, item.spaceId, item.kind);
    return created;
  }

  /** 拆分标题：取正文首个非空行（去掉标题井号，≤60 码点），否则「随手记拆分」。 */
  private splitTitle(text: string): string {
    const firstLine = text.split(/\r?\n/u)
      .map((line) => line.replace(/^\s*#+\s*/u, "").trim())
      .find((line) => line.length > 0);
    const shortened = firstLine ? [...firstLine].slice(0, 60).join("").trim() : "";
    return shortened || `${SCRATCHPAD_TITLE}拆分`;
  }

  addNoteImage(owner: LibraryOwnerScope, spaceId: string, collectionId: string | null, name: string, mime: string, bytes: Uint8Array, hidden = false): LibraryItemDto {
    this.requireOwnedNoteDestination(owner, spaceId, collectionId);
    const extension = new Map([["image/png", ".png"], ["image/jpeg", ".jpg"], ["image/webp", ".webp"],
      ["image/gif", ".gif"], ["image/avif", ".avif"], ["image/bmp", ".bmp"]]).get(mime);
    if (!extension || !(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > 20 * 1024 * 1024) {
      throw new Error("无法保存此图片，请使用 20 MiB 以内的 PNG、JPEG、GIF、WebP、AVIF 或 BMP");
    }
    const imageName = safeName(basename(name, extname(name))).slice(0, 125) || "图片";
    const now = Date.now();
    const item: LibraryItemDto = { id: randomUUID(), spaceId, collectionId, kind: "image", title: imageName,
      // 前导点是资料库既有的隐藏约定：正文内联图（白板底图）不该在笔记列表里占一行。
      filename: (hidden ? "." : "") + imageName + extension, mimeType: mime, sizeBytes: bytes.byteLength, owner: this.ownerName(),
      favorite: false, sourceType: "uploaded", createdAt: now, updatedAt: now, lastVisitedAt: null,
      contentHash: createHash("sha256").update(bytes).digest("hex") };
    return this.commitNewManagedItem(item, () => this.writeManagedFile(item, Buffer.from(bytes)));
  }

  deleteItem(id: string): void {
    const item = this.repo.getItem(id);
    if (!item) throw new Error("条目不存在");
    if (item.scratchpad === true) throw new Error(SCRATCHPAD_DELETE_ERROR);
    this.requireWritableSpace(item.spaceId);
    // 正文必须在删行之前读出来：删完之后就取不到了。
    let body = "";
    if (this.repo.isTextReadable(item.kind)) {
      try { body = this.readContent(item.id).content; } catch { body = ""; }
    }
    this.indexMaintenance.forgetItem(id);
    // Durable metadata is the commit point. Never delete the managed file first: a DB failure
    // must not leave a live Library row pointing at a missing file.
    let deletedChunkIds: string[] = [];
    this.db.connection.transaction(() => {
      try { (this.db as any).deleteChunkEmbeddings?.(item.id); } catch {}
      try {
        deletedChunkIds = (this.db.connection.prepare(`SELECT id FROM library_chunks WHERE item_id=?`).all(item.id) as Array<{ id: string }>).map((r) => r.id);
        this.db.connection.prepare(`DELETE FROM library_chunk_embeddings WHERE chunk_id IN (SELECT id FROM library_chunks WHERE item_id=?)`).run(item.id);
      } catch {}
      this.repo.deleteItem(item.id); // repository also removes FTS/chunks before deleting the row
    })();
    if (deletedChunkIds.length > 0) notifyWorkspaceChunksDeleted(this.db, deletedChunkIds);
    this.mirrorNote({ type: "delete", id: item.id }, item.spaceId, item.kind);
    try { this.removeFile(item); }
    catch (error) {
      // DB row is already gone; an orphan file is safer than a dangling durable row and can be reconciled later.
      console.warn(`[Library] 条目 ${item.id} 已删除，但受管文件清理失败（orphan）`, error);
    }
    if (body) this.removeInlineImages(item.spaceId, body);
  }

  /**
   * 删笔记时连带收掉只被它引用的内联图（文件名以 "." 开头的那类）。
   * 仍被同空间其它笔记引用的保留，避免手动复用了链接的图被误删；
   * 文本笔记过多时不做引用扫描，宁可留下图片也不误删。
   */
  private removeInlineImages(spaceId: string, body: string): void {
    const ids = new Set<string>();
    for (const match of body.matchAll(/mybuddy-library:\/\/local\/([A-Za-z0-9_-]+)/g)) ids.add(match[1]);
    if (!ids.size) return;
    const others = this.repo.listItems(spaceId, null, false).filter((entry) => this.repo.isTextReadable(entry.kind));
    if (others.length > 300) return;
    for (const id of ids) {
      const image = this.repo.getItem(id, true);
      if (!image || image.kind !== "image" || !image.filename.startsWith(".")) continue;
      const stillUsed = others.some((entry) => {
        try { return this.readContent(entry.id).content.includes(id); } catch { return true; }
      });
      if (stillUsed) continue;
      try { this.deleteItem(id); }
      catch (error) { console.warn(`[Library] 内联图 ${id} 清理失败`, error); }
    }
  }

  /** 文本类正文；非文本返回受管路径 + requiresFileAccess，禁止 utf8 直读二进制 */
  readContent(id: string, maxChars?: number): LibraryContentDto {
    const item = this.repo.getItem(id);
    if (!item) throw new Error("条目不存在");
    if (item.kind === "url") {
      return { item, content: "", previewUrl: item.url };
    }
    const abs = this.absolutePath(item);
    if (!this.repo.isTextReadable(item.kind)) {
      return {
        item,
        content: "",
        previewUrl: item.kind === "html" ? this.previewUrl(item.id) : undefined,
        managedPath: abs,
        requiresFileAccess: true,
      };
    }
    this.assertManagedFile(abs);
    if (!existsSync(abs)) throw new Error("资料正文文件已遗失");
    if (maxChars !== undefined) {
      return { item, ...readUtf8Prefix(abs, maxChars) };
    }
    if (statSync(abs).size > LIBRARY_INLINE_FILE_MAX_BYTES) {
      return { item, content: "", contentTooLarge: true, managedPath: abs, requiresFileAccess: true };
    }
    const content = readFileSync(abs, "utf8");
    return {
      item: item.contentHash ? item : { ...item, contentHash: sha256(content) },
      content,
      previewUrl: item.kind === "html" ? this.previewUrl(item.id) : undefined,
    };
  }

  /**
   * 写入正文（仅文本类）：版本快照（旧内容 hash）→ 原子写（temp+fsync+rename）→ DB 更新。
   * 崩溃顺序：任一步中断都不会静默不一致（文件为真相源，版本行只增不覆盖）。
   */
  writeContent(req: LibraryWriteContentRequest): LibraryItemDto {
    return this.updateTextContent(req);
  }

  /** Text update commit boundary: version + file + metadata + FTS either converge together or compensate. */
  updateTextContent(req: LibraryWriteContentRequest): LibraryItemDto {
    const next = this.commitTextContent(req);
    this.mirrorNote({ type: "upsert", id: next.id, title: next.title, content: req.content ?? "", updatedAt: next.updatedAt }, next.spaceId, next.kind);
    return next;
  }

  private commitTextContent(req: LibraryWriteContentRequest): LibraryItemDto {
    const item = this.repo.getItem(req.id);
    if (!item) throw new Error("条目不存在");
    this.requireWritableSpace(item.spaceId);
    if (!this.repo.isTextReadable(item.kind)) {
      throw new Error("该类型是受管文件（非文本），资料库内编辑会破坏文件；请用文件/预览工具处理");
    }
    const text = req.content ?? "";
    this.assertContentLength(item.spaceId, text);
    const title = req.title === undefined ? item.title : this.itemTitle(item.spaceId, req.title);
    const abs = this.absolutePath(item);
    let existing: string | null = null;
    if (existsSync(abs)) {
      this.assertManagedFile(abs);
      existing = readFileSync(abs, "utf8");
    }
    if ((req.expectedTitle !== undefined && req.expectedTitle !== item.title)
      || (req.expectedContentHash !== undefined && req.expectedContentHash !== sha256(existing ?? ""))) {
      throw new Error("此笔记已在别处更新。草稿已保留，请核对最新正文后再保存。");
    }
    const excerpt = firstExcerpt(text);
    const contentChanged = existing !== text;
    const titleChanged = title !== item.title;
    // 正文没变但摘要还缺（老条目）也要补一次，否则列表永远没有摘要。
    const excerptChanged = (item.excerpt ?? null) !== excerpt;
    if (!contentChanged && !titleChanged && !excerptChanged) return item;

    const versionId = contentChanged && existing !== null ? randomUUID() : undefined;
    const next: LibraryItemDto = {
      ...item,
      title,
      filename: titleChanged ? `${title}${extname(item.filename) || extForKind(item.kind)}` : item.filename,
      sizeBytes: Buffer.byteLength(text),
      contentHash: sha256(text),
      excerpt,
      updatedAt: Date.now(),
    };
    let fileChanged = false;
    let metadataChanged = false;
    try {
      if (versionId && existing !== null) {
        this.repo.insertVersion({
          id: versionId,
          itemId: item.id,
          version: this.repo.nextVersion(item.id),
          contentHash: sha256(existing),
          path: abs,
          createdBy: this.ownerName(),
          sourceTaskId: item.sourceTaskId,
          createdAt: Date.now(),
        }, Buffer.from(existing, "utf8"));
      }
      if (contentChanged) {
        this.assertManagedWritePath(abs);
        atomicWriteFileSync(abs, text);
        fileChanged = true;
      }
      this.repo.updateItem(next);
      metadataChanged = true;
      this.refreshFts(next);
      return next;
    } catch (error) {
      const rollbackErrors: string[] = [];
      if (fileChanged) {
        try {
          if (existing === null) rmSync(abs, { force: true });
          else atomicWriteFileSync(abs, existing);
        } catch (rollbackError) {
          rollbackErrors.push(`file=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
        }
      }
      if (metadataChanged) {
        try { this.repo.updateItem(item); }
        catch (rollbackError) { rollbackErrors.push(`metadata=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
      }
      if (versionId) {
        try { this.repo.deleteVersion(versionId); }
        catch (rollbackError) { rollbackErrors.push(`version=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
      }
      try { this.refreshFts(item); }
      catch (rollbackError) { rollbackErrors.push(`fts=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
      if (rollbackErrors.length) {
        throw new LibraryUpdatePartialStateError(
          item.id,
          existsSync(abs) ? abs : undefined,
          error instanceof Error ? error.message : String(error),
          rollbackErrors.join("; "),
        );
      }
      throw error;
    }
  }

  private assertContentLength(spaceId: string, text: string): void {
    if (!this.repo.getSpace(spaceId)?.projectId && text.length > LIBRARY_CONTENT_MAX_CHARS) {
      throw new Error(`正文不能超过 ${LIBRARY_CONTENT_MAX_CHARS} 字符`);
    }
  }

  async importFolder(req: LibraryFolderImportTarget & { sourcePath: string }): Promise<LibraryFolderImportResult> {
    if (req.spaceId) this.requireOwnedNoteDestination(req.owner, req.spaceId, req.collectionId);
    else if (req.collectionId) throw new Error("请选择有效的资料位置");
    const plan = await scanLibraryImportFolder(req.sourcePath, this.root);
    const spaceId = req.spaceId ?? this.ensureOwnedSpace(req.owner).id;
    const files = plan.files.map((file) => ({
      ...file, item: this.describeImportedFile(file.path, file.size, { spaceId, collectionId: null }),
    }));
    const urls = new Map(files.map(({ path, item }) => [resolvedPathKey(path), this.previewUrl(item.id)]));
    const staging = await mkdtemp(join(this.root, ".folder-import-"));
    const published: LibraryItemDto[] = [];
    try {
      for (const { path, item } of files) {
        if (!(await lstat(plan.root)).isDirectory()) throw new Error("所选文件夹在导入期间已变化");
        assertManagedPathSafe(plan.root, path);
        const staged = join(staging, item.id);
        if (item.kind === "markdown") {
          if (rewriteImportedFolderLinks(path, staged, urls)) item.contentHash = sha256File(staged);
        } else {
          await copyFile(path, staged);
        }
        const { size } = await stat(staged);
        item.sizeBytes = size;
      }

      return this.db.connection.transaction(() => {
        this.requireOwnedNoteDestination(req.owner, spaceId, req.collectionId);
        const collections = new Map<string, LibraryCollectionDto>();
        for (const folder of plan.folders) {
          const parentId = folder.parent ? collections.get(folder.parent)!.id : req.collectionId;
          collections.set(folder.path, this.createCollection({ spaceId, parentId, name: basename(folder.path) }));
        }
        for (const { item, folder } of files) {
          item.collectionId = collections.get(folder)!.id;
          const target = this.absolutePath(item);
          this.assertManagedWritePath(target);
          mkdirSync(dirname(target), { recursive: true });
          renameSync(join(staging, item.id), target);
          published.push(item);
          this.repo.insertItem(item);
          this.refreshFts(item);
        }
        return { folder: collections.get(plan.root)!, fileCount: files.length, skippedEntries: plan.skippedEntries };
      })();
    } catch (error) {
      for (const item of published) this.removeFileAfterDurableDelete(item);
      throw error;
    } finally {
      await rm(staging, { recursive: true, force: true }).catch((error: unknown) => {
        console.warn("[Library] 无法清理文件夹导入临时目录", error);
      });
    }
  }

  importFile(req: LibraryImportFileRequest): LibraryItemDto {
    const source = req.sourcePath?.trim();
    if (!source || !existsSync(source)) throw new Error("源文件不存在");
    const st = statSync(source);
    if (!st.isFile()) throw new Error("只能导入文件");
    this.requireWritableSpace(req.spaceId);
    if (req.collectionId) this.requireCollectionInSpace(req.spaceId, req.collectionId);
    const item = this.describeImportedFile(source, st.size, req);
    const linked = new Map<string, LibraryItemDto>();
    mkdirSync(this.spaceDir(item.spaceId), { recursive: true });
    try {
      return this.commitNewManagedItem(item, () => {
        const target = this.absolutePath(item);
        this.assertManagedWritePath(target);
        if (item.kind !== "markdown") {
          copyFileSync(source, target);
          item.sizeBytes = statSync(target).size;
          return;
        }
        const root = dirname(resolve(source));
        const changed = copyWithRewrittenNoteLinks(source, target, (href) => {
          let local: string;
          try { local = decodeURIComponent(href); } catch { return; }
          if (/^(?:[a-z][a-z0-9+.-]*:|[\\/]|#)/i.test(local) || local.split(/[\\/]/).includes("..")) return;
          const path = resolve(root, local);
          if (!existsSync(path) || !statSync(path).isFile()) return;
          try { assertManagedPathSafe(root, path); } catch { return; }
          const assetKind = kindFromFilename(path);
          if (!["image", "office", "pdf"].includes(assetKind) && !/\.(txt|zip|mp[34]|wav)$/i.test(path)) return;
          if (!linked.has(path)) linked.set(path, this.importFile({ ...req, sourcePath: path }));
          return this.previewUrl(linked.get(path)!.id);
        });
        item.sizeBytes = statSync(target).size;
        if (changed) item.contentHash = sha256File(target);
      });
    } catch (error) {
      for (const asset of linked.values()) {
        try { this.deleteItem(asset.id); } catch (cleanupError) { console.warn("[Library] 导入附件清理失败", cleanupError); }
      }
      throw error;
    }
  }

  private describeImportedFile(source: string, sizeBytes: number, target: Pick<LibraryImportFileRequest, "spaceId" | "collectionId">): LibraryItemDto {
    const name = basename(source);
    const kind = kindFromFilename(name);
    const now = Date.now();
    return {
      id: randomUUID(),
      spaceId: target.spaceId,
      collectionId: target.collectionId ?? null,
      kind,
      title: name.replace(/\.[^.]+$/, "") || name,
      filename: name,
      mimeType: preciseMimeFromFilename(name) || mimeForKind(kind),
      sizeBytes,
      owner: this.ownerName(),
      favorite: false,
      sourceType: "uploaded",
      originalPath: source,
      createdAt: now,
      updatedAt: now,
      lastVisitedAt: now,
    };
  }

  /**
   * Artifact → 资料库：只 COPY 不删原件；provenance 完整记录。
   *
   * 幂等/一致语义（冻结）：同 sourceArtifactId 保存到同 space 时复用已有条目——
   * 若请求目标 collection 不同则移动该条目到目标 collection；
   * 若源 artifact 内容（文件 hash）已变化，则更新受管副本、记录 LibraryVersion（旧 hash）并刷新检索索引，
   * 绝不静默返回旧副本。
   */
  saveArtifact(req: LibrarySaveArtifactRequest): LibraryItemDto {
    if (req.owner !== undefined) assertArtifactSaveOwner(this.db, this.repo, req.owner, req.spaceId, req.artifactId);
    this.requireWritableSpace(req.spaceId);
    if (req.collectionId) this.requireCollectionInSpace(req.spaceId, req.collectionId);
    const existing = this.repo.findBySourceArtifact(req.spaceId, req.artifactId);
    if (existing) {
      return this.refreshSavedArtifact(existing, req.collectionId ?? null);
    }
    const artifact = this.artifactRow(req.artifactId);
    if (!artifact) throw new Error("产物不存在");
    const sourcePath = this.resolveArtifactFilePath(artifact);
    if (!sourcePath || !existsSync(sourcePath)) throw new Error("产物文件不存在或已被移动");
    const st = statSync(sourcePath);
    if (!st.isFile()) throw new Error("该产物是文件夹，暂不支持整目录保存到资料库");
    const name = basename(sourcePath);
    const kind = kindFromFilename(name);
    const now = Date.now();
    const item: LibraryItemDto = {
      id: randomUUID(),
      spaceId: req.spaceId,
      collectionId: req.collectionId ?? null,
      kind,
      title: artifact.title?.trim() || name.replace(/\.[^.]+$/, "") || name,
      filename: name,
      mimeType: preciseMimeFromFilename(name) || artifact.mime_type || mimeForKind(kind),
      sizeBytes: st.size,
      owner: this.ownerName(),
      favorite: false,
      sourceType: "artifact",
      sourceTaskId: artifact.task_id,
      sourceArtifactId: artifact.id,
      originalPath: sourcePath,
      createdAt: now,
      updatedAt: now,
      lastVisitedAt: now,
    };
    mkdirSync(this.spaceDir(item.spaceId), { recursive: true });
    return this.commitNewManagedItem(item, () => {
      const target = this.absolutePath(item);
      this.assertManagedWritePath(target);
      copyFileSync(sourcePath, target);
      item.sizeBytes = statSync(target).size;
      item.contentHash = sha256File(target);
    });
  }

  /** 复用已有 artifact 条目：内容变化 → 更新副本+版本；collection 变化 → 移动；全不变 → 原样返回（no-op） */
  private refreshSavedArtifact(existing: LibraryItemDto, collectionId: string | null): LibraryItemDto {
    const collectionMoved = collectionId !== null && existing.collectionId !== collectionId;
    const sourcePath = existing.originalPath;
    if (!sourcePath || !existsSync(sourcePath)) {
      throw new Error("源产物文件不存在或已被移动，无法刷新副本（可先删除旧条目再保存）");
    }
    const sourceHash = sha256File(sourcePath);
    const abs = this.absolutePath(existing);
    let managedHash = existing.contentHash ?? null;
    if (!managedHash) {
      try {
        this.assertManagedFile(abs);
        if (existsSync(abs)) managedHash = sha256File(abs);
      } catch {
        managedHash = null;
      }
    }
    const contentChanged = managedHash !== sourceHash;
    if (!collectionMoved && !contentChanged) return existing;

    const next = { ...existing, updatedAt: Date.now() };
    if (collectionMoved) next.collectionId = collectionId;
    const versionId = contentChanged ? randomUUID() : undefined;
    const hasBackup = contentChanged && existsSync(abs);
    const textBackup = hasBackup && this.repo.isTextReadable(existing.kind);
    // Keep large history bodies in managed files so a refresh never materializes one in SQLite.
    const fileBackedVersion = textBackup && statSync(abs).size > 1024 * 1024;
    const backup = !hasBackup ? undefined : fileBackedVersion
      ? join(abs + ".versions", versionId!)
      : `${abs}.rollback-${randomUUID()}`;
    let fileChanged = false;
    let metadataChanged = false;
    try {
      if (contentChanged) {
        this.assertManagedWritePath(abs);
        if (backup) {
          this.assertManagedWritePath(backup);
          mkdirSync(dirname(backup), { recursive: true });
          copyFileSync(abs, backup);
        }
        if (versionId) {
          this.repo.insertVersion({
            id: versionId,
            itemId: existing.id,
            version: this.repo.nextVersion(existing.id),
            contentHash: managedHash ?? sourceHash,
            path: fileBackedVersion ? backup! : abs,
            createdBy: this.ownerName(),
            sourceTaskId: existing.sourceTaskId,
            createdAt: Date.now(),
          }, backup && textBackup && !fileBackedVersion ? readFileSync(backup) : undefined);
        }
        atomicCopyFileSync(sourcePath, abs);
        fileChanged = true;
        if (sha256File(abs) !== sourceHash) throw new Error("源产物在保存期间已变化，请重试");
        next.sizeBytes = statSync(abs).size;
        next.contentHash = sourceHash;
      }
      this.repo.updateItem(next);
      metadataChanged = true;
      this.refreshFts(next);
      if (backup && !fileBackedVersion) rmSync(backup, { force: true });
      return next;
    } catch (error) {
      const rollbackErrors: string[] = [];
      if (fileChanged) {
        try {
          if (backup && existsSync(backup)) atomicCopyFileSync(backup, abs);
          else rmSync(abs, { force: true });
        } catch (rollbackError) {
          rollbackErrors.push(`file=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`);
        }
      }
      if (metadataChanged) {
        try { this.repo.updateItem(existing); }
        catch (rollbackError) { rollbackErrors.push(`metadata=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
      }
      if (versionId) {
        try { this.repo.deleteVersion(versionId); }
        catch (rollbackError) { rollbackErrors.push(`version=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
      }
      try { this.refreshFts(existing); }
      catch (rollbackError) { rollbackErrors.push(`fts=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
      if (backup) {
        try { rmSync(backup, { force: true }); }
        catch (rollbackError) { rollbackErrors.push(`backup=${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`); }
      }
      if (rollbackErrors.length) {
        throw new LibraryUpdatePartialStateError(
          existing.id,
          existsSync(abs) ? abs : undefined,
          error instanceof Error ? error.message : String(error),
          rollbackErrors.join("; "),
        );
      }
      throw error;
    }
  }
  markVisited(id: string): LibraryItemDto {
    const item = this.repo.getItem(id);
    if (!item) throw new Error("条目不存在");
    const next = { ...item, lastVisitedAt: Date.now() };
    this.repo.updateItem(next);
    return next;
  }

  /** 搜索：标题/文件名和完整正文。
   *  opts 缺省 = 用户级全量（UI）；显式 { projectId } 也必须通过统一作用域解析。 */
  search(
    query: string,
    opts?: {
      projectId?: string | null;
      spaceIds?: ReadonlySet<string>;
      collectionIds?: ReadonlySet<string>;
      itemIds?: ReadonlySet<string>;
    },
  ): LibraryListRowDto[] {
    const q = query.trim();
    if (!q) return [];
    const spaces = this.repo.listSpaces();
    const explicitScope = opts?.spaceIds !== undefined || opts?.collectionIds !== undefined || opts?.itemIds !== undefined;
    const queryScope = explicitScope
      ? { spaceIds: new Set(opts?.spaceIds ?? []), collectionIds: opts?.collectionIds, itemIds: opts?.itemIds }
      : opts === undefined
        ? { spaceIds: new Set(spaces.map((space) => space.id)) }
        : queryScopeForTask(this.resolveTaskScope(undefined, opts.projectId));
    const spaceName = new Map(spaces.map((s) => [s.id, s.name]));
    const hits = this.retrieve(q, { ...queryScope, limit: 80 });
    const rows: LibraryListRowDto[] = [];
    const seen = new Set<string>();
    for (const hit of hits) {
      const item = this.repo.getItem(hit.itemId);
      if (!item) continue;
      seen.add(item.id);
      rows.push(this.toRow(item, spaceName.get(item.spaceId) ?? "资料库"));
    }
    // FTS 缺失或历史索引正在补齐时，回读受管正文以维持搜索结果。
    const ftsAvailable = this.repo.ftsAvailable();
    const fullTextFallback = !ftsAvailable;
    const targetedFallbackIds = this.indexMaintenance.pendingTextFtsIds;
    if (fullTextFallback || targetedFallbackIds.size > 0) {
      const needle = q.toLowerCase();
      for (const item of this.repo.listItemsInScope(queryScope)) {
        if (seen.has(item.id)) continue;
        if (!this.repo.isTextSearchable(item.kind)) continue;
        if (!fullTextFallback && !targetedFallbackIds.has(item.id)) continue;
        const abs = this.absolutePath(item);
        if (!existsSync(abs)) continue;
        try {
          this.assertManagedFile(abs);
          const st = statSync(abs);
          if (!st.isFile()) continue;
          if (libraryTextContains(readLibraryTextParts(abs), needle)) {
            seen.add(item.id);
            rows.push(this.toRow(item, spaceName.get(item.spaceId) ?? "资料库"));
          }
        } catch {
          /* 单个文件读取失败不影响其余 */
        }
        if (rows.length >= 80) break;
      }
    }
    return rows.slice(0, 80);
  }

  /**
   * Hybrid-ready retrieval（FTS trigram + 显式排名 + metadata 过滤）：
   * opts 缺省 = 显式管理操作的全量检索；传入 projectId 后使用项目统一作用域；无归属不回落到个人空间。
   */
  retrieve(
    query: string,
    opts?: {
      projectId?: string | null;
      spaceIds?: ReadonlySet<string>;
      collectionIds?: ReadonlySet<string>;
      itemIds?: ReadonlySet<string>;
      limit?: number;
    },
  ): LibraryRetrievalHitDto[] {
    const spaces = this.repo.listSpaces();
    const explicitScope = opts?.spaceIds !== undefined || opts?.collectionIds !== undefined || opts?.itemIds !== undefined;
    const scope = explicitScope
      ? { spaceIds: new Set(opts?.spaceIds ?? []), collectionIds: opts?.collectionIds, itemIds: opts?.itemIds }
      : opts?.projectId === undefined
        ? { spaceIds: new Set(spaces.map((space) => space.id)) }
        : queryScopeForTask(this.resolveTaskScope(undefined, opts.projectId));
    const limit = opts?.limit ?? 10;
    const hits = this.repo.retrieve(query, { ...scope, limit });
    // Exact phrases longer than a chunk's overlap can straddle its boundaries.
    const needle = query.trim().toLowerCase();
    if (needle.length <= LIBRARY_CHUNK_DEFAULTS.overlap || hits.length >= limit) return hits;
    const matched = new Set(hits.map(hit => hit.itemId));
    const prefix = needle.slice(0, LIBRARY_CHUNK_DEFAULTS.overlap - 1).replace(/[\ud800-\udbff]$/u, "");
    for (const id of this.repo.findLargeTextKeywordCandidates(prefix, scope)) {
      if (matched.has(id)) continue;
      const item = this.repo.getItem(id);
      if (!item) continue;
      const path = this.absolutePath(item);
      try {
        this.assertManagedFile(path);
        if (!libraryTextContains(readLibraryTextParts(path), needle)) continue;
      } catch {
        continue;
      }
      hits.push({
        itemId: item.id, title: item.title, kind: item.kind, spaceId: item.spaceId,
        snippet: "", rank: 2, favorite: item.favorite, sourceType: item.sourceType,
        sourceTaskId: item.sourceTaskId, updatedAt: item.updatedAt,
      });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  /** FTS 索引维护：文本类条目同步标题/文件名/正文；Office/PDF 标记 pending 并异步抽取索引；
   *  图片/URL/未知 → 清理 FTS + unsupported（绝不把未抽取的二进制当正文）。
   *  R2：每次 FTS 维护后同步维护 library_chunks + library_chunks_fts（chunk 仅定位辅助）。
   */
  private refreshFts(item: LibraryItemDto): void { this.indexMaintenance.refreshFts(item); }

  recoverTextFtsCoverageV2(opts?: Parameters<LibraryIndexMaintenance["recoverTextFtsCoverageV2"]>[0]) {
    return this.indexMaintenance.recoverTextFtsCoverageV2(opts);
  }

  backfillMissingChunks(opts?: Parameters<LibraryIndexMaintenance["backfillMissingChunks"]>[0]) {
    return this.indexMaintenance.backfillMissingChunks(opts);
  }

  startSemanticIndexing(): void { this.indexMaintenance.startSemanticIndexing(); }
  scheduleSemanticIndex(): void { this.indexMaintenance.scheduleSemanticIndex(); }
  stopSemanticIndexing(): Promise<void> { return this.indexMaintenance.stopSemanticIndexing(); }
  get semanticIndexStats() { return this.indexMaintenance.semanticIndexStats; }

  backfillEmbeddings(opts?: Parameters<LibraryIndexMaintenance["backfillEmbeddings"]>[0]) {
    return this.indexMaintenance.backfillEmbeddings(opts);
  }

  indexExtractedText(itemId: string): Promise<void> { return this.indexMaintenance.indexExtractedText(itemId); }
  getExtractedText(item: LibraryItemDto, textMaxChars?: number): Promise<ExtractionResult> {
    return this.indexMaintenance.getExtractedText(item, textMaxChars);
  }
  flushPendingIndexes(): Promise<void> { return this.indexMaintenance.flushPendingIndexes(); }
  recoverPendingExtractions(): Promise<number> { return this.indexMaintenance.recoverPendingExtractions(); }

  previewUrl(itemId: string): string {
    return `mybuddy-library://local/${encodeURIComponent(itemId)}/`;
  }

  absolutePath(item: LibraryItemDto): string {
    if (item.kind === "url") return "";
    return join(this.spaceDir(item.spaceId), `${item.id}${extname(item.filename)}`);
  }

  resolvePreview(itemId: string, subPath: string): { path: string; mime: string } | null {
    const item = this.repo.getItem(itemId);
    if (!item || item.kind === "url") return null;
    if (!subPath) {
      const path = this.absolutePath(item);
      this.assertManagedFile(path);
      return { path, mime: item.mimeType || guessMime(item.filename) };
    }
    const cleaned = subPath.replace(/^\/+/, "").split(/[\\/]/).filter((p) => p && p !== "." && p !== "..");
    if (cleaned.length !== 1) return null;
    const filename = cleaned[0]!;
    const sibling = this.repo.findByFilename(item.spaceId, filename);
    if (!sibling) return null;
    const path = this.absolutePath(sibling);
    this.assertManagedFile(path);
    return { path, mime: sibling.mimeType || guessMime(sibling.filename) };
  }

  /**
   * 资料库目录摘要（仅标题/类型/位置/id，不含全文）——包括无任务预览在内，
   * 一律按统一任务作用域限域；独立任务不自动获得持久资料，旧资料仅按显式引用可见。
   */
  formatCatalog(limit = 36, opts?: { taskId?: string | null; projectId?: string | null; workspaceId?: string | null; toolsAvailable?: boolean }): string {
    const taskScope = this.resolveTaskScope(opts?.taskId, opts?.projectId, { workspaceFallback: opts?.workspaceId });
    const toolsAvailable = opts?.toolsAvailable ?? true;
    const retrievalHint = toolsAvailable
      ? "需要内容时用 library_search / library_read 按需读取；二进制/办公/图片条目返回受管路径，需要文件工具或预览读取，资料库不提供内联全文。"
      : "本会话不提供资料库工具；如需内容请告知用户或由主任务（在项目上下文中的任务）读取。";
    const spaces = this.repo.listSpaces();
    const items = this.listItemsInScope(taskScope).filter((item) => item.kind !== "url");
    if (items.length === 0) {
      return [
        "## 资料库",
        taskScope.defaultOwner
          ? "当前范围还没有可见资料。用户可在对应项目或工作空间的资料页添加，或显式引用已有资料。"
          : "独立任务没有长期资料库；临时文件和产物放在任务内，需要长期保存的资料请归入项目或工作空间。",
        "三种载体分工：MD 决定内容，CSV 存储数据，HTML 负责表达；同空间可用相对路径互相引用。",
      ].join("\n");
    }
    const spaceName = new Map(spaces.map((s) => [s.id, s.name]));
    const lines = [
      "## 资料库",
      "以下为本任务可使用的资料：归属项目、当前/祖先工作空间，以及显式引用。继承或引用只提供读取权。",
      retrievalHint,
      "",
    ];
    for (const item of items.slice(0, limit)) {
      const loc = spaceName.get(item.spaceId) ?? item.spaceId;
      lines.push(`- [${item.kind}] ${item.title} · ${loc} · id=${item.id}`);
    }
    if (items.length > limit) lines.push(`- …其余 ${items.length - limit} 条未列出，可在当前范围继续搜索`);
    return lines.join("\n");
  }

  showInFolder(id: string): string {
    const item = this.repo.getItem(id);
    if (!item) throw new Error("条目不存在");
    if (item.kind === "url") throw new Error("URL 条目没有本地文件");
    return this.absolutePath(item);
  }

  /* ---------------- TaskLibraryReference ---------------- */

  attachToTask(req: LibraryAttachRequest): LibraryTaskReferenceDto {
    const item = this.repo.getItem(req.itemId);
    if (!item) throw new Error("条目不存在");
    const task = this.db.getTask(req.taskId);
    if (!task) throw new Error("任务不存在");
    const space = this.repo.getSpace(item.spaceId);
    if (!space || !isLibrarySpacePermittedForProject(space, task.projectId ?? null)) {
      throw new Error("资料不属于当前项目，不能跨项目附加");
    }
    if (space.workspaceId && !this.db.getSpace(space.workspaceId)) throw new Error("资料归属工作空间不存在");
    this.assertTaskProjectWritable(req.taskId);
    const ref: LibraryTaskReferenceDto = {
      taskId: req.taskId,
      itemId: item.id,
      projectId: space?.projectId,
      addedAt: Date.now(),
      addedBy: this.ownerName(),
    };
    this.repo.insertReference(ref);
    return ref;
  }

  detachFromTask(req: LibraryDetachRequest): void {
    this.assertTaskProjectWritable(req.taskId);
    this.repo.deleteReference(req.taskId, req.itemId);
  }

  listTaskReferences(taskId: string): LibraryTaskReferencesDto {
    const task = this.db.getTask(taskId);
    if (!task) return { taskId, items: [] };
    const refs = this.repo.listReferencesByTask(taskId);
    const spaces = new Map(this.repo.listSpaces().map((s) => [s.id, s]));
    const items: LibraryListRowDto[] = [];
    for (const ref of refs) {
      const item = this.repo.getItem(ref.itemId);
      const space = item ? spaces.get(item.spaceId) : undefined;
      if (!item || !space || !isLibrarySpacePermittedForProject(space, task.projectId ?? null)) continue;
      if (space.workspaceId && !this.db.getSpace(space.workspaceId)) continue;
      items.push(this.toRow(item, space.name));
    }
    return { taskId, items };
  }

  /** 结构化任务引用上下文（Agent 装配用）：显式附加项，绝不注入整个资料库 */
  formatTaskAttachments(taskId: string): string | null {
    const refs = this.listTaskReferences(taskId);
    const scope = this.resolveTaskScope(taskId);
    const visible = refs.items.filter((row) => {
      const item = this.repo.getItem(row.id);
      return item && this.isItemVisibleInScope(item, scope);
    });
    if (visible.length === 0) return null;
    const lines = visible.map((row) => {
      const item = this.repo.getItem(row.id);
      const path = item ? this.absolutePath(item) : "";
      return `- [${row.kind}] ${row.title} · id=${row.id}${path ? ` · path=${path}` : ""}`;
    });
    return [
      "## 已附加到本任务的资料（显式引用）",
      ...lines,
      "这些资料由用户/任务显式附加。需要内容时用 library_read 读取文本类；二进制/办公类返回受管路径，需要文件工具或预览读取；不要假设可访问任务目录之外的任意路径。",
    ].join("\n");
  }

  /* ---------------- 内部 ---------------- */

  private deleteCollectionRecursive(collection: LibraryCollectionDto): void {
    const descendants = this.repo.listCollectionsRecursive(collection.spaceId, collection.id);
    const collections = [collection, ...descendants];
    const items = this.repo.listItemsInCollectionTree(collection.spaceId, collection.id);
    this.db.connection.transaction(() => {
      for (const item of items) this.repo.deleteItem(item.id);
      for (const current of [...collections].reverse()) {
        this.db.deleteLibraryCollectionLinks(current.id);
        this.repo.deleteCollection(current.id);
      }
    })();
    for (const item of items) this.removeFileAfterDurableDelete(item);
  }
  private seedWelcomeIfEmpty(space: LibrarySpaceDto): void {
    const existing = this.repo.listItems(space.id);
    if (existing.length > 0) return;
    const now = Date.now();
    const item: LibraryItemDto = {
      id: randomUUID(),
      spaceId: space.id,
      collectionId: null,
      kind: "markdown",
      title: WELCOME_TITLE,
      filename: `${WELCOME_TITLE}.md`,
      mimeType: mimeForKind("markdown"),
      sizeBytes: Buffer.byteLength(WELCOME_MD),
      owner: this.ownerName(),
      favorite: false,
      sourceType: "created",
      createdAt: now,
      updatedAt: now,
      lastVisitedAt: now,
    };
    this.writeManagedFile(item, WELCOME_MD);
    this.repo.insertItem(item);
  }

  private listLocalArtifacts(ownerName: string): LibraryArtifactDto[] {
    try {
      const tables = this.db.connection
        .prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'artifacts'`)
        .get() as { found: number } | undefined;
      if (!tables) return [];
      const rows = this.db.connection
        .prepare(
          `SELECT a.id, a.task_id, a.space_id, a.kind, a.title, a.updated_at, t.title AS task_title, s.name AS space_name
           FROM artifacts a
           LEFT JOIN tasks t ON t.id = a.task_id
           LEFT JOIN spaces s ON s.id = a.space_id
           ORDER BY a.updated_at DESC
           LIMIT 200`,
        )
        .all() as Array<{
        id: string;
        task_id: string;
        space_id: string | null;
        kind: string;
        title: string | null;
        updated_at: number;
        task_title: string | null;
        space_name: string | null;
      }>;
      return rows.map((row) => ({
        id: row.id,
        taskId: row.task_id,
        spaceId: row.space_id ?? undefined,
        kind: row.kind,
        title: row.title?.trim() || "未命名产物",
        owner: ownerName,
        location: row.space_name ? `${row.space_name} · ${row.task_title ?? "任务"}` : (row.task_title ?? "本地产物"),
        updatedAt: row.updated_at,
      }));
    } catch {
      return [];
    }
  }

  private artifactRow(artifactId: string): {
    id: string;
    task_id: string;
    kind: string;
    title: string | null;
    mime_type: string | null;
    source_type: string;
    entry_file: string | null;
    root_dir: string | null;
    storage_path: string | null;
  } | null {
    try {
      const row = this.db.connection
        .prepare(
          `SELECT id, task_id, kind, title, mime_type, source_type, entry_file, root_dir, storage_path
           FROM artifacts WHERE id = ?`,
        )
        .get(artifactId) as
        | {
            id: string;
            task_id: string;
            kind: string;
            title: string | null;
            mime_type: string | null;
            source_type: string;
            entry_file: string | null;
            root_dir: string | null;
            storage_path: string | null;
          }
        | undefined;
      return row ?? null;
    } catch {
      return null;
    }
  }

  private resolveArtifactFilePath(row: NonNullable<ReturnType<LibraryService["artifactRow"]>>): string | null {
    if (row.source_type === "managed-content") {
      if (!row.storage_path || !row.root_dir) return null;
      return join(row.root_dir, row.storage_path);
    }
    if (row.entry_file) {
      return isAbsolute(row.entry_file) ? row.entry_file : row.root_dir ? join(row.root_dir, row.entry_file) : row.entry_file;
    }
    return null;
  }

  private toRow(item: LibraryItemDto, location: string): LibraryListRowDto {
    return {
      id: item.id,
      source: "library",
      kind: item.kind,
      title: item.title,
      owner: item.owner,
      location,
      spaceId: item.spaceId,
      collectionId: item.collectionId,
      lastVisitedAt: item.lastVisitedAt,
      updatedAt: item.updatedAt,
      filename: item.filename,
      favorite: item.favorite,
      excerpt: item.excerpt ?? null,
    };
  }

  private withOwnerName(space: LibrarySpaceDto): LibrarySpaceDto {
    if (space.workspaceId) {
      const workspace = this.db.getSpace(space.workspaceId);
      return workspace ? { ...space, workspaceName: workspace.name ?? undefined } : space;
    }
    if (!space.projectId) return space;
    const row = this.db.connection
      .prepare(`SELECT name FROM projects WHERE id = ?`)
      .get(space.projectId) as { name: string } | undefined;
    return row ? { ...space, projectName: row.name } : space;
  }

  private projectExists(projectId: string): boolean {
    try {
      const row = this.db.connection
        .prepare(`SELECT 1 AS found FROM projects WHERE id = ?`)
        .get(projectId) as { found: number } | undefined;
      return Boolean(row);
    } catch {
      return false;
    }
  }

  private requireWritableSpace(spaceId: string): LibrarySpaceDto {
    const space = this.repo.getSpace(spaceId);
    if (!space) throw new Error("空间不存在");
    this.assertSpaceWritable(space);
    return space;
  }

  private assertSpaceWritable(space: LibrarySpaceDto): void {
    if (space.projectId && this.isProjectArchived(space.projectId)) {
      throw new Error(ARCHIVED_PROJECT_WRITE_GUIDANCE);
    }
    if (space.workspaceId && (!this.db.getSpace(space.workspaceId) || this.db.isSpaceEffectiveArchived(space.workspaceId))) {
      throw new Error("已归档或已删除工作空间的资料只可读取");
    }
  }

  private assertTaskProjectWritable(taskId: string): void {
    const row = this.db.connection
      .prepare(`SELECT p.archived FROM tasks t LEFT JOIN projects p ON p.id = t.project_id WHERE t.id = ?`)
      .get(taskId) as { archived: number | null } | undefined;
    if (row?.archived) throw new Error(ARCHIVED_PROJECT_WRITE_GUIDANCE);
  }

  private requireCollectionInSpace(spaceId: string, collectionId: string): void {
    const collection = this.repo.getCollection(collectionId);
    if (!collection || collection.spaceId !== spaceId) {
      throw new Error("目标集合不存在或不属于同一空间（禁止跨项目/跨作用域移动）");
    }
  }

  /** 受管文件读取/预览前置校验：词法边界 + 逐组件 symlink/junction 拒绝 */
  /** 受管路径安全校验（供检索/抽取层复用；false = 越界/symlink，不得读取） */
  isManagedFileSafe(abs: string): boolean {
    if (!abs) return false;
    try {
      assertManagedPathSafe(this.root, abs);
      return true;
    } catch {
      return false;
    }
  }

  private assertManagedFile(abs: string): void {
    if (!abs) throw new Error("条目没有受管文件");
    assertManagedPathSafe(this.root, abs);
  }

  /** 受管文件写入前置校验：目标位于 root 内、父链无 symlink/junction（最终组件不存在合法） */
  private assertManagedWritePath(abs: string): void {
    if (!abs) throw new Error("条目没有受管文件");
    assertManagedWritePathSafe(this.root, abs);
  }

  private ownerName(): string {
    try {
      return this.db.getSoul().name?.trim() || "我";
    } catch {
      return "我";
    }
  }

  private spaceDir(spaceId: string): string {
    return join(this.root, spaceId);
  }

  /** New managed item is one logical commit across filesystem + SQLite + FTS. */
  private commitNewManagedItem(item: LibraryItemDto, materialize: () => void): LibraryItemDto {
    const target = this.absolutePath(item);
    let rowInserted = false;
    try {
      materialize();
      this.repo.insertItem(item);
      rowInserted = true;
      this.refreshFts(item);
      return item;
    } catch (error) {
      let retained = false;
      if (rowInserted) {
        try { this.repo.deleteItem(item.id); rowInserted = false; }
        catch { retained = true; }
      }
      if (!rowInserted) {
        try { this.removeFile(item); }
        catch { retained = true; }
      }
      if (retained) {
        throw new LibraryMaterializationPartialStateError(
          "item",
          item.id,
          existsSync(target) ? target : undefined,
          error instanceof Error ? error.message : String(error),
        );
      }
      throw error;
    }
  }
  private removeFileAfterDurableDelete(item: LibraryItemDto): void {
    try { this.removeFile(item); }
    catch (error) { console.warn(`[Library] 条目 ${item.id} 已从 DB 删除，但受管文件清理失败（orphan）`, error); }
  }
  private writeManagedFile(item: LibraryItemDto, content: string | Uint8Array): void {
    const abs = this.absolutePath(item);
    this.assertManagedWritePath(abs);
    atomicWriteFileSync(abs, content);
  }

  private removeFile(item: LibraryItemDto): void {
    const abs = this.absolutePath(item);
    if (abs) {
      if (this.isManagedFileSafe(abs) && existsSync(abs)) rmSync(abs, { force: true });
      const sidecar = this.doodleScenePath(item);
      if (this.isManagedFileSafe(sidecar) && existsSync(sidecar)) rmSync(sidecar, { force: true });
      const versions = abs + ".versions";
      if (this.isManagedFileSafe(versions) && existsSync(versions)) {
        rmSync(versions, { recursive: true, force: true });
      }
    }
  }
}
