import type { LibraryCreateItemRequest, LibraryOwnerScope, LibraryContentDto, LibraryListRowDto, LibrarySnapshotDto, LibraryNoteOperation, LibraryNoteOperationResults, LibrarySearchRequest } from "@shared/library-ipc";
import {
  isLibrarySpaceOwnedBy, libraryCollectionSubtree, requireLibraryDestination, requireLibraryFolder,
  requireLibraryItem, resolveScopedLibraryLink, scopedLibrarySearchRows, scopedLibrarySnapshot,
  type LibraryLocation, type LibraryReferenceScope,
} from "./scopedLibrary";

export type ScopedLibraryApi = NonNullable<Window["api"]>["library"];

function value<T>(result: { ok: true; value: T } | { ok: false; error: string }): T {
  if (!result.ok) throw new Error(result.error);
  return result.value;
}

/** UI operations revalidate fresh metadata before reads and writes; backend remains authoritative. */
export class ScopedLibraryOperations {
  readonly readOnly: boolean;
  constructor(
    private readonly getApi: () => ScopedLibraryApi,
    readonly scope: LibraryOwnerScope,
    readonly reference?: LibraryReferenceScope,
    readOnly = false,
    private readonly artifactTaskIds: () => ReadonlySet<string> | Promise<ReadonlySet<string>> = () => new Set(),
  ) { this.readOnly = readOnly || Boolean(reference); }

  async snapshot() { return scopedLibrarySnapshot(await this.getApi().snapshot(), this.scope, this.reference); }

  private writable(): void {
    if (this.readOnly) throw new Error("这里只能阅读资料，请到资料所属位置修改");
  }

  private async item(id: string, write = false) {
    if (write) this.writable();
    return requireLibraryItem(await this.snapshot(), id);
  }

  async destination(location: LibraryLocation): Promise<{ spaceId: string; collectionId: string | null }> {
    this.writable();
    if (!location.spaceId) {
      if (location.collectionId) throw new Error("请选择有效的资料位置");
      const space = value(await this.getApi().ensureOwnedSpace(this.scope));
      if (!isLibrarySpaceOwnedBy(space, this.scope)) throw new Error("创建的资料位置不属于当前范围");
      location = { spaceId: space.id, collectionId: null };
    }
    requireLibraryDestination(await this.snapshot(), location);
    return { spaceId: location.spaceId, collectionId: location.collectionId };
  }

  async read(id: string): Promise<LibraryContentDto> {
    // 读取前先按范围校验：范围外的条目绝不做内容 IO。
    // 读取后再校验一次位置：读取期间被移走的条目不能把内容写回旧位置。
    await this.item(id);
    const payload = value(await this.getApi().readContent(id));
    const current = await this.item(id);
    if (payload.item.id !== current.id || payload.item.spaceId !== current.spaceId
      || payload.item.collectionId !== current.collectionId) throw new Error("资料位置已改变，请重新打开");
    if (!this.readOnly) void this.getApi().markVisited(id).catch(() => {});
    return payload;
  }

  /**
   * 轻量作用域摘要：列表/导航只需要空间、集合、条目与最近访问，不拉全库 artifacts 与 totalBytes。
   * 仍然过同一个 scopedLibrarySnapshot，归属与引用范围校验不变。
   */
  async summary(): Promise<LibrarySnapshotDto> {
    const summary = await this.getApi().scopeSummary(this.scope);
    // 摘要把体积省掉了：已用量仍由范围内的条目现算，别拿 0 冒充。
    return scopedLibrarySnapshot({ ...summary, artifacts: [],
      storage: { usedBytes: summary.items.reduce((bytes, item) => bytes + item.sizeBytes, 0) } }, this.scope, this.reference);
  }

  /** 受管随手记：每个资料空间幂等唯一，可清空/拆分但不可删除。 */
  async ensureScratchpad(spaceId: string) {
    this.writable();
    return value(await this.getApi().ensureScratchpad({ owner: this.scope, spaceId }));
  }

  async splitScratchpad(id: string) {
    await this.item(id, true);
    return value(await this.getApi().splitScratchpad({ owner: this.scope, id }));
  }

  async search(query: string, filter?: LibrarySearchRequest["filter"]): Promise<{ snapshot: LibrarySnapshotDto; rows: LibraryListRowDto[] }> {
    const hits = await this.getApi().search({ query, owner: this.scope, reference: this.reference, filter });
    // A search may finish after documents were deleted, moved, or created.
    // Return one fresh projection for both the result rows and their navigation.
    const snapshot = await this.snapshot();
    return { snapshot, rows: scopedLibrarySearchRows(snapshot, query, hits) };
  }

  async resolveLink(sourceItemId: string, href: string): Promise<string> {
    return resolveScopedLibraryLink(await this.snapshot(), sourceItemId, href);
  }

  async createItem(location: LibraryLocation, kind: LibraryCreateItemRequest["kind"], title: string, content?: string,
    chatRef?: LibraryCreateItemRequest["chatRef"]) {
    const target = await this.destination(location);
    return value(await this.getApi().createItem({ ...target, kind, title, content, chatRef }));
  }

  async createFolder(location: LibraryLocation, name: string) {
    const target = await this.destination(location);
    return value(await this.getApi().createCollection({ spaceId: target.spaceId, parentId: target.collectionId, name }));
  }

  async createUrl(location: LibraryLocation, url: string, title?: string) {
    const target = await this.destination(location);
    return value(await this.getApi().createUrl({ ...target, url, title: title?.trim() || undefined }));
  }

  async importFiles(location: LibraryLocation, paths?: readonly string[]) {
    const target = await this.destination(location);
    if (!paths) return value(await this.getApi().pickAndImport(target));
    const items: Awaited<ReturnType<ScopedLibraryApi["listItems"]>> = [];
    for (const sourcePath of paths) {
      // A folder may be removed while a multi-file import is running.
      await this.destination(target);
      items.push(value(await this.getApi().importFile({ ...target, sourcePath })));
    }
    return items;
  }

  async importFolder(location: LibraryLocation) {
    this.writable();
    if (location.spaceId) requireLibraryDestination(await this.snapshot(), location);
    return this.note({ type: "importFolder", owner: this.scope, ...location });
  }

  async renameItem(id: string, title: string) {
    await this.item(id, true);
    return value(await this.getApi().updateItem({ id, title }));
  }

  async writeContent(id: string, content: string) {
    await this.item(id, true);
    return value(await this.getApi().writeContent({ id, content }));
  }

  async saveNote(base: LibraryContentDto, title: string, content: string) {
    await this.item(base.item.id, true);
    return value(await this.getApi().writeContent({
      id: base.item.id, title, content, expectedContentHash: base.item.contentHash, expectedTitle: base.item.title,
    }));
  }

  async note<T extends LibraryNoteOperation>(request: T): Promise<LibraryNoteOperationResults[T["type"]]> {
    if ("owner" in request && request.type !== "trashList") this.writable();
    if ("id" in request) await this.item(request.id);
    if ("ids" in request && request.type !== "restore") {
      const snapshot = await this.snapshot();
      for (const id of request.ids) requireLibraryItem(snapshot, id);
    }
    return value(await this.getApi().note(request));
  }

  async deleteItem(id: string): Promise<void> {
    await this.item(id, true);
    value(await this.getApi().deleteItem(id));
  }

  async renameFolder(id: string, name: string) {
    this.writable();
    requireLibraryFolder(await this.snapshot(), id);
    return value(await this.getApi().renameCollection({ id, name }));
  }

  async deleteFolder(id: string): Promise<void> {
    this.writable();
    requireLibraryFolder(await this.snapshot(), id);
    value(await this.getApi().deleteCollection(id));
  }

  async move(row: Pick<LibraryListRowDto, "id" | "kind">, collectionId: string | null): Promise<void> {
    this.writable();
    const snapshot = await this.snapshot();
    const source = row.kind === "folder" ? requireLibraryFolder(snapshot, row.id) : requireLibraryItem(snapshot, row.id);
    requireLibraryDestination(snapshot, { spaceId: source.spaceId, collectionId });
    if (row.kind === "folder") {
      if (collectionId && libraryCollectionSubtree(snapshot.collections, row.id).has(collectionId)) {
        throw new Error("不能把文件夹移入自身或自己的子文件夹");
      }
      value(await this.getApi().moveCollection({ id: row.id, parentId: collectionId }));
    } else value(await this.getApi().updateItem({ id: row.id, collectionId }));
  }

  async favorite(id: string, favorite: boolean) {
    await this.item(id, true);
    return value(await this.getApi().favorite({ id, favorite }));
  }

  async artifacts() {
    const [snapshot, allowed] = await Promise.all([this.getApi().snapshot(), this.artifactTaskIds()]);
    return snapshot.artifacts.filter((artifact) => allowed.has(artifact.taskId));
  }

  async saveArtifact(location: LibraryLocation, artifactId: string) {
    this.writable();
    if (!(await this.artifacts()).some((artifact) => artifact.id === artifactId)) {
      throw new Error("任务成果已不属于当前项目或工作区");
    }
    const target = await this.destination(location);
    return value(await this.getApi().saveArtifact({ ...target, artifactId, owner: this.scope }));
  }

  async showInFolder(id: string): Promise<void> {
    await this.item(id);
    const result = await this.getApi().showInFolder(id);
    if (!result.ok) throw new Error(result.error);
  }

  async attach(id: string, taskId: string, attached: boolean): Promise<void> {
    await this.item(id, true);
    const result = attached ? await this.getApi().detachFromTask({ itemId: id, taskId })
      : await this.getApi().attachToTask({ itemId: id, taskId });
    if (!result.ok) throw new Error(result.error);
  }
}
