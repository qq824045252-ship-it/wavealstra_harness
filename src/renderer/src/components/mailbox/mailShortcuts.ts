/**
 * 邮箱列表的快捷键解析（纯函数）。
 *
 * 抽出来的原因：这里有四类容易被写错的条件——弹窗打开时要让位、中文输入法组字期间
 * 不能抢键、输入框/按钮里有焦点时不能抢键、列表为空时的边界。抽成纯函数才能被测住。
 */
export type MailShortcut =
  | "next"
  | "prev"
  | "open"
  | "clear"
  | "search"
  | "prevMessage"
  | "nextMessage";

export interface MailShortcutEvent {
  key: string;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  target?: EventTarget | null;
}

export interface MailShortcutContext {
  /** 有弹窗（添加账号 / 写邮件 / 分组 / OAuth 引导）时，列表键一律不响应。 */
  modalOpen: boolean;
  messageCount: number;
  selectedIndex: number;
  hasSelection: boolean;
}

const INTERACTIVE_TAGS = new Set(["input", "textarea", "select", "button", "a"]);

export function resolveMailShortcut(
  event: MailShortcutEvent,
  context: MailShortcutContext,
): MailShortcut | null {
  if (context.modalOpen) return null;
  if (event.defaultPrevented || event.isComposing) return null;
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  const target = (event.target ?? null) as (HTMLElement & { isContentEditable?: boolean }) | null;
  const tagName = target?.tagName?.toLowerCase() ?? "";
  if (INTERACTIVE_TAGS.has(tagName)) return null;
  if (target?.isContentEditable) return null;

  switch (event.key) {
    case "j":
      if (context.messageCount === 0) return null;
      return context.selectedIndex < 0 || context.selectedIndex < context.messageCount - 1 ? "next" : null;
    case "k":
      if (context.messageCount === 0) return null;
      return context.selectedIndex > 0 ? "prev" : null;
    case "Enter":
      return context.selectedIndex < 0 && context.messageCount > 0 ? "open" : null;
    case "Escape":
      return context.hasSelection ? "clear" : null;
    case "r":
      return "search";
    case "ArrowLeft":
      return context.hasSelection ? "prevMessage" : null;
    case "ArrowRight":
      return context.hasSelection ? "nextMessage" : null;
    default:
      return null;
  }
}
