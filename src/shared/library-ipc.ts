/**
 * 资料库 IPC 契约。
 *
 * 资料库是独立于任务产物的知识空间：
 * - 项目资料 / 工作空间资料：持久化在 ~/.mybuddy/library + SQLite；旧个人空间只为数据兼容保留
 * - 本地产物：只读投影任务 Artifact（不拷贝）
 * - MD / CSV / HTML 三种载体可互相引用（相对路径或 mybuddy-library://）
 */

export const LibraryIpc = {
  note: "library:note",
  snapshot: "library:snapshot",
  scopeSummary: "library:scopeSummary",
  ensureScratchpad: "library:ensureScratchpad",
  splitScratchpad: "library:splitScratchpad",
  listItems: "library:listItems",
  getItem: "library:getItem",
  createSpace: "library:createSpace",
  ensureOwnedSpace: "library:ensureOwnedSpace",
  renameSpace: "library:renameSpace",
  deleteSpace: "library:deleteSpace",
  createCollection: "library:createCollection",
  renameCollection: "library:renameCollection",
  moveCollection: "library:moveCollection",
  deleteCollection: "library:deleteCollection",
  createItem: "library:createItem",
  updateItem: "library:updateItem",
  deleteItem: "library:deleteItem",
  readContent: "library:readContent",
  writeContent: "library:writeContent",
  importFile: "library:importFile",
  pickAndImport: "library:pickAndImport",
  markVisited: "library:markVisited",
  search: "library:search",
  scopedDeepSearch: "library:scopedDeepSearch",
  readScopedEvidence: "library:readScopedEvidence",
  previewUrl: "library:previewUrl",
  showInFolder: "library:showInFolder",
  createUrl: "library:createUrl",
  saveArtifact: "library:saveArtifact",
  favorite: "library:favorite",
  attachToTask: "library:attachToTask",
  detachFromTask: "library:detachFromTask",
  listTaskReferences: "library:listTaskReferences",
} as const;

/** 旧版本个人资料空间的固定 ID：用于迁移与只读兼容，不再是独立任务的默认资料位置。 */
export const LIBRARY_PERSONAL_SPACE_ID = "personal";

/* ---------------- 数据边界常量（单一事实源：Service/工具/IPC/UI 共用，禁止重复魔数） ---------------- */

/** 条目标题上限（create/update/createUrl 服务层强制，超限抛错） */
export const LIBRARY_TITLE_MAX_CHARS = 200;
/** 空间/集合名称上限 */
export const LIBRARY_NAME_MAX_CHARS = 100;
/** 文本正文上限（writeContent/工具 content 统一；1M 字符 ≈ 2MB UTF-8） */
export const LIBRARY_CONTENT_MAX_CHARS = 1_000_000;
/** Content larger than this is opened from its managed file instead of the inline reader or editor. */
export const LIBRARY_INLINE_FILE_MAX_BYTES = 256 * 1024 * 1024;

export type LibrarySpaceKind = "personal" | "team";

/** 资料的唯一归属；绑定、任务附加与固定引用只共享读取范围，不改变归属。 */
export type LibraryOwnerScope =
  | { type: "personal" }
  | { type: "project"; projectId: string }
  | { type: "workspace"; workspaceId: string };

/** 内容资产类型（不含 folder：组织节点由 LibraryCollection 承担） */
export type LibraryItemKind =
  | "markdown"
  | "html"
  | "csv"
  | "office"
  | "pdf"
  | "image"
  | "file"
  | "url";

/** 资料来源（provenance）：created=本库新建；uploaded=导入本地文件；artifact=由任务产物保存；url=添加的链接 */
export type LibrarySourceType = "created" | "uploaded" | "artifact" | "url";

export interface LibrarySpaceDto {
  id: string;
  name: string;
  kind: LibrarySpaceKind;
  /** 项目资料作用域：team 空间绑定 projectId 后即为「项目资料」（全局与项目页读同一份数据） */
  projectId?: string;
  /** 绑定的项目名（snapshot 计算，仅展示用） */
  projectName?: string;
  /** 工作空间自有资料；与 projectId 互斥，不等同于 workspace-library binding。 */
  workspaceId?: string;
  /** 归属工作空间名称（snapshot 计算，仅展示用）。 */
  workspaceName?: string;
  createdAt: number;
  updatedAt: number;
}

/** 组织节点：树形集合（项目/工作空间或旧数据范围内），与内容资产 LibraryItem 严格分层 */
export interface LibraryCollectionDto {
  id: string;
  spaceId: string;
  parentId: string | null;
  name: string;
  owner: string;
  createdAt: number;
  updatedAt: number;
}

export interface LibraryItemDto {
  id: string;
  spaceId: string;
  /** 所属集合（null = 空间根） */
  collectionId: string | null;
  kind: LibraryItemKind;
  title: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  owner: string;
  favorite: boolean;
  pinned?: boolean;
  tags?: string[];
  trashedAt?: number;
  clipSource?: LibraryClipSource;
  /** 来自对话的笔记在这条静默回链上记录任务与消息，笔记界面只显示灰字。 */
  chatRef?: LibraryChatRef;
  /** 轻量摘要：正文前 100 个码点（折叠空白）；NULL = 尚未生成（由 listScopeSummary 有上限回填） */
  excerpt?: string | null;
  /** 受管随手记（每个空间唯一，可清空/拆分但不可删除） */
  scratchpad?: boolean;
  /** url 条目的目标地址 */
  url?: string;
  sourceType?: LibrarySourceType;
  sourceTaskId?: string;
  sourceArtifactId?: string;
  originalPath?: string;
  contentHash?: string;
  extractStatus?: string;
  createdAt: number;
  updatedAt: number;
  lastVisitedAt: number | null;
}

export interface LibraryVersionDto {
  id: string;
  itemId: string;
  version: number;
  contentHash: string;
  path: string;
  createdBy: string;
  sourceTaskId?: string;
  createdAt: number;
}

export interface LibraryTaskReferenceDto {
  itemId: string;
  taskId: string;
  projectId?: string;
  addedAt: number;
  addedBy: string;
}

export interface LibraryArtifactDto {
  id: string;
  taskId: string;
  spaceId?: string;
  kind: string;
  title: string;
  owner: string;
  location: string;
  updatedAt: number;
}

export interface LibraryListRowDto {
  id: string;
  source: "library" | "artifact";
  kind: string;
  title: string;
  owner: string;
  location: string;
  spaceId?: string;
  parentId?: string | null;
  collectionId?: string | null;
  taskId?: string;
  lastVisitedAt?: number | null;
  updatedAt: number;
  filename?: string;
  favorite?: boolean;
  excerpt?: string | null;
}

export interface LibraryStorageDto {
  usedBytes: number;
}

export interface LibrarySnapshotDto {
  spaces: LibrarySpaceDto[];
  collections: LibraryCollectionDto[];
  items: LibraryItemDto[];
  recent: LibraryListRowDto[];
  artifacts: LibraryArtifactDto[];
  storage: LibraryStorageDto;
  ownerName: string;
}

/**
 * 轻量作用域摘要：只含该归属可见的空间/集合/条目/最近访问与归属名称。
 * 刻意不含 artifacts 与 storage：那是全库投影，不属于某一归属，也不能被它放大。
 */
export interface LibraryScopeSummaryDto {
  spaces: LibrarySpaceDto[];
  collections: LibraryCollectionDto[];
  items: LibraryItemDto[];
  recent: LibraryListRowDto[];
  ownerName: string;
}

export interface LibraryScopeSummaryRequest {
  owner: LibraryOwnerScope;
}

/** 受管随手记请求：空间必须属于 owner，随手记在该空间内幂等唯一。 */
export interface LibraryScratchpadRequest {
  owner: LibraryOwnerScope;
  spaceId: string;
}

export interface LibraryScratchpadSplitRequest {
  owner: LibraryOwnerScope;
  id: string;
}

export interface LibraryListItemsRequest {
  spaceId: string;
  collectionId?: string | null;
}

export interface LibraryCreateSpaceRequest {
  name: string;
  /** 绑定项目（项目资料作用域）；缺省 = 无项目（UI 不再提供无项目团队空间创建入口） */
  projectId?: string;
  /** 工作空间归属，与 projectId 互斥；通常通过 ensureOwnedSpace 惰性创建。 */
  workspaceId?: string;
}

export interface LibraryRenameSpaceRequest {
  id: string;
  name: string;
}

export interface LibraryCreateItemRequest {
  spaceId: string;
  collectionId?: string | null;
  kind: Extract<LibraryItemKind, "markdown" | "html" | "csv">;
  title?: string;
  content?: string;
  /** 对话回链：笔记只存一份静默引用，不在笔记界面暴露聊天入口。 */
  chatRef?: LibraryChatRef;
}

/** 「收到笔记」的来源：任务与消息 id 只用于跳回去，不参与笔记正文。 */
export interface LibraryChatRef {
  taskId: string;
  messageId?: string;
  title: string;
}

export interface LibraryCreateCollectionRequest {
  spaceId: string;
  parentId?: string | null;
  name?: string;
}

export interface LibraryRenameCollectionRequest {
  id: string;
  name: string;
}

export interface LibraryMoveCollectionRequest {
  id: string;
  parentId: string | null;
}

export interface LibraryUpdateItemRequest {
  id: string;
  title?: string;
  collectionId?: string | null;
}

export interface LibraryWriteContentRequest {
  id: string;
  content: string;
  title?: string;
  expectedContentHash?: string;
  expectedTitle?: string;
}

export interface LibraryClipSource {
  title: string;
  url: string;
  capturedAt: number;
  failedImages?: string[];
}

export interface LibraryFolderImportTarget {
  owner: LibraryOwnerScope;
  spaceId: string | null;
  collectionId: string | null;
}

export interface LibraryFolderImportResult {
  folder: LibraryCollectionDto;
  fileCount: number;
  skippedEntries: number;
}

export type LibraryNoteOperation =
  | { type: "trashList"; owner: LibraryOwnerScope }
  | { type: "metadata"; owner: LibraryOwnerScope; id: string; tags?: string[]; pinned?: boolean }
  | { type: "move"; owner: LibraryOwnerScope; ids: string[]; collectionId: string | null }
  | { type: "trash"; owner: LibraryOwnerScope; ids: string[] }
  | { type: "restore"; owner: LibraryOwnerScope; ids: string[] }
  | { type: "merge"; owner: LibraryOwnerScope; ids: string[] }
  | { type: "versions"; id: string }
  | { type: "readVersion"; id: string; version: number }
  | { type: "restoreVersion"; owner: LibraryOwnerScope; id: string; version: number; expectedContentHash?: string }
  /** hidden：正文内联用图（如白板），文件名以 "." 开头，不进列表，但按 id 照常可读。 */
  | { type: "addImage"; owner: LibraryOwnerScope; id: string; name: string; mime: string; bytes: Uint8Array; hidden?: boolean }
  | { type: "doodleScene"; owner: LibraryOwnerScope; id: string }
  | { type: "saveDoodleScene"; owner: LibraryOwnerScope; id: string; scene: string }
  | { type: "pickImages"; owner: LibraryOwnerScope; id: string }
  | { type: "openLink"; url: string }
  | { type: "attachment"; id: string }
  | { type: "noteImage"; id: string; href: string; version?: number }
  | { type: "backup"; owner: LibraryOwnerScope }
  | { type: "restoreBackup"; owner: LibraryOwnerScope }
  | ({ type: "importFolder" } & LibraryFolderImportTarget)
  | { type: "export"; ids: string[]; format: "markdown" | "html" | "pdf"; html?: string }
  | { type: "clip"; owner: LibraryOwnerScope; spaceId: string; collectionId: string | null; tags: string[]; tabId: string; selection: boolean };

export interface LibraryNoteOperationResults {
  trashList: LibraryItemDto[];
  metadata: LibraryItemDto;
  move: void;
  trash: void;
  restore: void;
  merge: LibraryItemDto;
  versions: LibraryVersionDto[];
  readVersion: string;
  restoreVersion: LibraryItemDto;
  addImage: string;
  doodleScene: string | null;
  saveDoodleScene: boolean;
  pickImages: { images: Array<{ url: string; name: string }>; errors: string[] };
  openLink: void;
  attachment: string;
  noteImage: string;
  backup: boolean;
  restoreBackup: { restored: number; skipped: number } | null;
  importFolder: LibraryFolderImportResult | null;
  export: boolean;
  clip: { item: LibraryItemDto; failedImages: string[] };
}

export type LibraryNoteOperationResult<T extends LibraryNoteOperation["type"]> =
  { ok: true; value: LibraryNoteOperationResults[T] } | { ok: false; error: string };

export interface LibraryImportFileRequest {
  spaceId: string;
  collectionId?: string | null;
  sourcePath: string;
}

export interface LibraryCreateUrlRequest {
  spaceId: string;
  collectionId?: string | null;
  url: string;
  title?: string;
}

export interface LibrarySaveArtifactRequest {
  artifactId: string;
  spaceId: string;
  collectionId?: string | null;
  /** 人类资料页当前归属；保存前必须以数据库中的实时任务归属再次核对来源和目标。 */
  owner?: LibraryOwnerScope;
}

export interface LibraryFavoriteRequest {
  id: string;
  favorite: boolean;
}

export interface LibraryAttachRequest {
  itemId: string;
  taskId: string;
}

export interface LibraryDetachRequest {
  itemId: string;
  taskId: string;
}

export interface LibraryTaskReferencesDto {
  taskId: string;
  items: LibraryListRowDto[];
}

export interface LibrarySearchRequest {
  query: string;
  /** 被查看资料的真实归属；缺省仍为人类全局查找。 */
  owner?: LibraryOwnerScope;
  /** 同一归属内进一步收窄为整个空间或文件夹子树。 */
  reference?: { spaceId: string; collectionId?: string | null; itemId?: string };
  filter?: { spaceId?: string; collectionIds?: Array<string | null>; tag?: string; favorite?: boolean; hideDotfiles?: boolean };
}

export const LIBRARY_DEEP_SEARCH_QUERY_MAX_CHARS = 500;
export const LIBRARY_DEEP_SEARCH_HIT_MAX = 12;

export interface LibraryScopedDeepSearchRequest extends LibrarySearchRequest {
  owner: LibraryOwnerScope;
  limit?: number;
}

export interface LibraryDeepSearchHit {
  itemId: string;
  spaceId: string;
  title: string;
  text: string;
  score: number;
  round: number;
  /** UTF-16 offsets into the indexed text (extracted text for PDF/Office). End is exclusive. */
  source: { startOffset: number; endOffset: number; chunkHash: string };
}

export interface LibraryDeepSearchResult {
  hits: LibraryDeepSearchHit[];
  rounds: number;
}

export interface LibraryScopedEvidenceRequest extends Omit<LibraryScopedDeepSearchRequest, "query" | "limit"> {
  itemId: string;
  source: LibraryDeepSearchHit["source"];
}

export interface LibraryContentDto {
  item: LibraryItemDto;
  content: string;
  contentTruncated?: boolean;
  contentTooLarge?: boolean;
  previewUrl?: string;
  /** 受管文件绝对路径（非文本条目返回；需文件/预览工具读取） */
  managedPath?: string;
  /** true = 非文本资产，正文不可内联，须经文件工具读取 */
  requiresFileAccess?: boolean;
}

/** 检索命中（hybrid-ready：metadata 过滤 + FTS 相关性 + 显式排名；snippet 非全文） */
export interface LibraryRetrievalHitDto {
  itemId: string;
  title: string;
  kind: LibraryItemKind;
  spaceId: string;
  /** 文本类命中片段；非文本 = 空（metadata-only，绝不伪造已理解） */
  snippet: string;
  /** 排名键：exact=0 < prefix=1 < fts=2 < recency=3 */
  rank: number;
  favorite: boolean;
  sourceType?: LibrarySourceType;
  sourceTaskId?: string;
  updatedAt: number;
}

export interface LibraryRetrieveRequest {
  query: string;
  /** 检索范围：spaceId 白名单（服务端按 task scope 再次过滤） */
  limit?: number;
}

export const LIBRARY_KIND_LABEL: Record<string, string> = {
  folder: "文件夹",
  markdown: "文档",
  html: "页面",
  csv: "表格",
  office: "办公",
  pdf: "PDF",
  image: "图片",
  file: "文件",
  code: "文档",
  svg: "图片",
  cad: "模型",
  table: "表格",
};
