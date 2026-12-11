import {
  LIBRARY_CONTENT_MAX_CHARS,
  LIBRARY_TITLE_MAX_CHARS,
  type LibraryContentDto,
  type LibraryCreateItemRequest,
  type LibraryItemDto,
  type LibraryListRowDto,
  type LibraryOwnerScope,
  type LibrarySpaceDto,
  type LibraryWriteContentRequest,
} from "../../shared/library-ipc";

/**
 * Dots 写「我的笔记」的最小能力层。
 *
 * 只碰个人资料库（渲染层「我的笔记」= owner personal），不越界到项目/工作空间资料；
 * 写入仍走 LibraryService 的 createItem / updateTextContent，文件、版本、FTS 索引由服务层维护。
 * 依赖收成结构接口，测试用内存替身即可，不需要起数据库。
 */
export interface DotsNotesLibrary {
  ensureOwnedSpace(owner: LibraryOwnerScope): LibrarySpaceDto;
  getItem(id: string): LibraryItemDto | null | undefined;
  createItem(req: LibraryCreateItemRequest): LibraryItemDto;
  updateTextContent(req: LibraryWriteContentRequest): LibraryItemDto;
  readContent(id: string, maxChars?: number): LibraryContentDto;
  listItems(spaceId: string, collectionId?: string | null): LibraryItemDto[];
  searchOwnedScope(query: string, owner: LibraryOwnerScope): LibraryListRowDto[];
}

export const PERSONAL_NOTES_OWNER: LibraryOwnerScope = { type: "personal" };

/** 笔记入口：和资料库协议一致，聊天里可以直接点。 */
export function dotsNoteUri(itemId: string): string {
  return `mybuddy-library://local/${encodeURIComponent(itemId)}/`;
}

export interface DotsNoteSummary {
  id: string;
  title: string;
  updatedAt: number;
  uri: string;
}

export interface DotsNoteCreated extends DotsNoteSummary {
  spaceId: string;
  chars: number;
}

export interface DotsNoteRead extends DotsNoteSummary {
  content: string;
  truncated: boolean;
}

const readLimitDefault = 20_000;

function personalSpace(library: DotsNotesLibrary): LibrarySpaceDto {
  return library.ensureOwnedSpace(PERSONAL_NOTES_OWNER);
}

function cleanTitle(raw: string): string {
  const title = raw.trim();
  if (!title) throw new Error("笔记标题不能为空");
  if (title.length > LIBRARY_TITLE_MAX_CHARS) throw new Error(`笔记标题不能超过 ${LIBRARY_TITLE_MAX_CHARS} 字符`);
  return title;
}

function noteOf(item: LibraryItemDto, space: LibrarySpaceDto): DotsNoteSummary {
  if (item.spaceId !== space.id) throw new Error("这条笔记不在「我的笔记」里，Dots 只写个人笔记");
  if (item.trashedAt) throw new Error("这条笔记在回收站里");
  if (item.kind !== "markdown") throw new Error("只能写入 markdown 笔记");
  return { id: item.id, title: item.title, updatedAt: item.updatedAt, uri: dotsNoteUri(item.id) };
}

/** 按 id 或标题精确定位一篇个人笔记；同名多篇时要求改用 id，避免写错对象。 */
export function resolvePersonalNote(library: DotsNotesLibrary, input: { noteId?: string; title?: string }): { item: LibraryItemDto; space: LibrarySpaceDto } {
  const space = personalSpace(library);
  const noteId = input.noteId?.trim();
  if (noteId) {
    const item = library.getItem(noteId);
    if (!item) throw new Error(`笔记不存在：${noteId}`);
    noteOf(item, space);
    return { item, space };
  }
  const title = input.title?.trim();
  if (!title) throw new Error("请给出 noteId，或用标题精确匹配一篇笔记");
  const matches = library.listItems(space.id).filter(item => !item.trashedAt && item.kind === "markdown" && item.title === title);
  if (!matches.length) throw new Error(`「我的笔记」里没有标题为「${title}」的笔记，请先 list 查询或改用 create 新建`);
  if (matches.length > 1) throw new Error(`标题「${title}」对应多篇笔记，请改用 noteId 指定`);
  return { item: matches[0]!, space };
}

export function createPersonalNote(library: DotsNotesLibrary, input: { title: string; content: string }): DotsNoteCreated {
  const title = cleanTitle(input.title);
  const content = input.content ?? "";
  if (!content.trim()) throw new Error("新建笔记需要正文");
  if (content.length > LIBRARY_CONTENT_MAX_CHARS) throw new Error(`笔记正文不能超过 ${LIBRARY_CONTENT_MAX_CHARS} 字符`);
  const space = personalSpace(library);
  const item = library.createItem({ spaceId: space.id, collectionId: null, kind: "markdown", title, content });
  return { ...noteOf(item, space), spaceId: space.id, chars: content.length };
}

export function appendPersonalNote(library: DotsNotesLibrary, input: { noteId?: string; title?: string; content: string }): DotsNoteCreated {
  const addition = input.content ?? "";
  if (!addition.trim()) throw new Error("追加内容不能为空");
  const { item, space } = resolvePersonalNote(library, input);
  const current = library.readContent(item.id, LIBRARY_CONTENT_MAX_CHARS);
  // 读不全就不能追加：截断的正文再写回去会丢掉尾部内容。
  if (current.contentTooLarge || current.contentTruncated)
    throw new Error("这篇笔记太大，无法在对话里完整读取，不能安全追加；请在笔记里手动编辑");
  const next = `${current.content.replace(/\s+$/u, "")}\n\n${addition.trim()}`;
  if (next.length > LIBRARY_CONTENT_MAX_CHARS) throw new Error(`追加后超过 ${LIBRARY_CONTENT_MAX_CHARS} 字符上限`);
  const updated = library.updateTextContent({ id: item.id, content: next, expectedContentHash: item.contentHash });
  return { ...noteOf(updated, space), spaceId: space.id, chars: addition.length };
}

export function listPersonalNotes(library: DotsNotesLibrary, input: { query?: string; limit?: number } = {}): DotsNoteSummary[] {
  const space = personalSpace(library);
  const limit = Math.min(Math.max(Math.floor(input.limit ?? 10), 1), 30);
  const query = input.query?.trim();
  if (query) {
    return library.searchOwnedScope(query, PERSONAL_NOTES_OWNER)
      .filter(row => row.source === "library" && (row.kind === "markdown"))
      .slice(0, limit)
      .flatMap(row => {
        const item = library.getItem(row.id);
        return item ? [noteOf(item, space)] : [];
      });
  }
  return library.listItems(space.id)
    .filter(item => !item.trashedAt && item.kind === "markdown")
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit)
    .map(item => noteOf(item, space));
}

export function readPersonalNote(library: DotsNotesLibrary, input: { noteId?: string; title?: string; maxChars?: number }): DotsNoteRead {
  const { item, space } = resolvePersonalNote(library, input);
  const maxChars = Math.min(Math.max(Math.floor(input.maxChars ?? readLimitDefault), 200), LIBRARY_CONTENT_MAX_CHARS);
  const content = library.readContent(item.id, maxChars);
  if (content.requiresFileAccess) throw new Error("这篇笔记需要文件访问，不能在对话里直接读取");
  const text = content.content ?? "";
  return { ...noteOf(content.item ?? item, space), content: text, truncated: text.length >= maxChars || Boolean(content.contentTruncated) };
}
