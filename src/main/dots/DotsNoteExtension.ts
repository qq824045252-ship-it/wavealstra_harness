import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { dotsOperationEnabled, type DotsSettings } from "../../shared/dots-settings";
import { LIBRARY_CONTENT_MAX_CHARS } from "../../shared/library-ipc";
import {
  appendPersonalNote,
  createPersonalNote,
  dotsNoteUri,
  listPersonalNotes,
  readPersonalNote,
  type DotsNotesLibrary,
  type DotsNoteRead,
  type DotsNoteSummary,
} from "./DotsNotes";

export const DOTS_NOTE = "dots_note";

type NoteAction = "create" | "append" | "list" | "read";

interface NoteInput {
  action: NoteAction;
  title?: string;
  content?: string;
  noteId?: string;
  query?: string;
  limit?: number;
}

const instructions = [
  "在用户的「我的笔记」（个人资料库）里新建、追加、查找和读取 markdown 笔记。",
  "用户说「记到我的笔记 / 写进笔记 / 更新那篇笔记」时直接用它，不要委派普通任务，也不要去改数据库或猜笔记的文件格式。",
  "create 需要 title 和 content；append 需要 content，并用 noteId（推荐）或标题精确定位；list 可用 query 按标题/正文检索，返回可直接用的 noteId；read 取原文。",
  "写入成功后的 mybuddy-library://local/<id>/ 链接就是笔记入口，回复用户时给出标题和这个链接。",
  "随手记待办（todo_create / 待办收件箱）和写笔记是两件事：用户要的是资料正文时写笔记，只是提醒自己时记待办。",
].join("");

function textResult(text: string, details: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text }], details };
}

function describe(note: DotsNoteSummary): string {
  return `${note.title}\n${note.uri}\nid=${note.id}`;
}

function allowed(settings: () => Partial<DotsSettings> | undefined, action: NoteAction): void {
  const key = action === "create" || action === "append" ? "note_write" : "note_read";
  if (!dotsOperationEnabled(settings(), key)) throw new Error(key === "note_write" ? "Dots 设置已关闭「写入笔记」" : "Dots 设置已关闭「检索笔记」");
}

/**
 * 谁能看到 dots_note：读或写任一开着即可，具体动作由 allowed() 再细分。
 * 助手会话和 Dots 交办的后台任务共用这一条，免得两处判定漂移。
 */
export function dotsNoteToolAllowed(settings: Partial<DotsSettings> | undefined): boolean {
  return dotsOperationEnabled(settings, "note_read") || dotsOperationEnabled(settings, "note_write");
}

/**
 * Dots 的笔记工具。
 *
 * 只写个人「我的笔记」：项目/工作空间资料仍按任务归属管理，不在对话里越界。
 * 读写都走 LibraryService 的正式入口，版本快照、FTS 索引和文件落盘由服务层负责。
 */
export function dotsNoteExtension(
  settings: () => Partial<DotsSettings> | undefined,
  library: () => DotsNotesLibrary,
  /** Best-effort mirror into the SAG evidence pool; never allowed to fail the note write. */
  onWritten?: (note: { id: string; title: string; content: string; updatedAt?: number }) => void,
): ExtensionFactory {
  return pi => pi.registerTool({
    name: DOTS_NOTE,
    label: "Dots · 我的笔记",
    description: instructions,
    parameters: Type.Object({
      action: Type.Union((["create", "append", "list", "read"] as const).map(value => Type.Literal(value))),
      title: Type.Optional(Type.String({ minLength: 1, maxLength: 200, description: "create 的笔记标题；append/read 也可按标题精确定位。" })),
      content: Type.Optional(Type.String({ maxLength: LIBRARY_CONTENT_MAX_CHARS, description: "create 的正文或 append 的追加内容（markdown）。" })),
      noteId: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "list 返回的笔记 id；append/read 优先用它。" })),
      query: Type.Optional(Type.String({ maxLength: 200, description: "list 时按标题/正文检索的关键词。" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, description: "list 返回条数，默认 10。" })),
    }, { additionalProperties: false }),
    execute: async (_id, input: NoteInput) => {
      allowed(settings, input.action);
      const notes = library();
      if (input.action === "create") {
        if (!input.title) throw new Error("create 需要 title");
        const created = createPersonalNote(notes, { title: input.title, content: input.content ?? "" });
        try { onWritten?.({ id: created.id, title: created.title, content: input.content ?? "", updatedAt: created.updatedAt }); }
        catch { /* memory bookkeeping must not fail the note write */ }
        return textResult(`已写入「我的笔记」：\n${describe(created)}\n${created.chars} 字符`, { note: created });
      }
      if (input.action === "append") {
        const appended = appendPersonalNote(notes, {
          ...(input.noteId ? { noteId: input.noteId } : {}),
          ...(input.title ? { title: input.title } : {}),
          content: input.content ?? "",
        });
        try {
          // append 只带回增量，SAG 需要整篇正文才能重建块；读不出来就跳过本次镜像。
          const full = notes.readContent(appended.id, 200_000);
          if (typeof full.content === "string") onWritten?.({ id: appended.id, title: appended.title, content: full.content, updatedAt: appended.updatedAt });
        } catch { /* memory bookkeeping must not fail the note write */ }
        return textResult(`已追加到笔记「${appended.title}」（+${appended.chars} 字符）：\n${dotsNoteUri(appended.id)}`, { note: appended });
      }
      if (input.action === "list") {
        const found = listPersonalNotes(notes, { ...(input.query ? { query: input.query } : {}), ...(input.limit ? { limit: input.limit } : {}) });
        if (!found.length) return textResult("「我的笔记」里没有匹配的笔记。", { notes: [] });
        return textResult(`「我的笔记」共 ${found.length} 条：\n${found.map(note => `- ${note.title} · id=${note.id}\n  ${note.uri}`).join("\n")}`,
          { notes: found });
      }
      const note: DotsNoteRead = readPersonalNote(notes, {
        ...(input.noteId ? { noteId: input.noteId } : {}),
        ...(input.title ? { title: input.title } : {}),
      });
      const body = note.content || "（空笔记）";
      return textResult(`# ${note.title}\n${note.uri}\n\n${body}${note.truncated ? "\n\n[正文已截断，完整内容请打开笔记]" : ""}`,
        { note: { ...note, content: undefined } });
    },
  });
}
