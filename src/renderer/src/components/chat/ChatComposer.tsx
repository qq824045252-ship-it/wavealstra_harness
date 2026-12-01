import { forwardRef, useCallback, useLayoutEffect, useRef, type ReactNode, type TextareaHTMLAttributes } from "react";

export interface ChatComposerProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  /** Presentation only. The owning adapter keeps its own identity, draft and send semantics. */
  toolbar: ReactNode;
  toolbarClassName?: string;
  maxHeight?: number;
  /** Optional inline ghost-text suggestion rendered seamlessly after `value`. */
  ghostText?: string;
  /** Short keycap hint shown beside the ghost text (default: "Tab"). */
  ghostHint?: string;
}

/** The same controlled editor and toolbar surface for task chat and Bot conversation. */
const ChatComposer = forwardRef<HTMLTextAreaElement, ChatComposerProps>(function ChatComposer({
  toolbar, toolbarClassName = "input-toolbar", maxHeight = 180,
  ghostText, ghostHint = "Tab",
  onKeyDown, onChange, onScroll, className = "input-textarea", ...textareaProps
}, forwardedRef) {
  const editor = useRef<HTMLTextAreaElement | null>(null);
  const mirror = useRef<HTMLDivElement | null>(null);
  const composing = useRef(false);
  const syncMirrorScroll = useCallback(() => {
    if (editor.current && mirror.current) {
      mirror.current.scrollTop = editor.current.scrollTop;
    }
  }, []);
  const resize = useCallback(() => {
    const node = editor.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(node.scrollHeight, maxHeight)}px`;
    syncMirrorScroll();
  }, [maxHeight, syncMirrorScroll]);
  useLayoutEffect(resize, [resize, textareaProps.value, ghostText]);
  const currentValue = typeof textareaProps.value === "string" ? textareaProps.value : "";
  const showGhost = Boolean(ghostText);
  return <>
    <div className="input-ghost-wrap">
      {showGhost && (
        <div ref={mirror} className={`${className} input-ghost-mirror`} aria-hidden="true">
          <span className="input-ghost-prefix">{currentValue}</span>
          <span className="input-ghost-suffix">{ghostText}</span>
          {ghostHint && <kbd className="input-ghost-kbd">{ghostHint}</kbd>}
        </div>
      )}
      <textarea {...textareaProps}
        placeholder={showGhost && !currentValue ? "" : textareaProps.placeholder}
        className={className}
        aria-label={textareaProps["aria-label"] ?? "输入消息"}
        ref={node => {
          editor.current = node;
          if (typeof forwardedRef === "function") forwardedRef(node);
          else if (forwardedRef) forwardedRef.current = node;
        }}
        onCompositionStart={event => { composing.current = true; textareaProps.onCompositionStart?.(event); }}
        onCompositionEnd={event => { composing.current = false; textareaProps.onCompositionEnd?.(event); }}
        onScroll={event => { syncMirrorScroll(); onScroll?.(event); }}
        onKeyDown={event => {
          // Enter confirms IME candidates, not a message. 229 covers older Chromium IMEs.
          if (event.key === "Enter" && (composing.current || event.nativeEvent.isComposing || event.keyCode === 229)) return;
          onKeyDown?.(event);
        }}
        onChange={event => { onChange?.(event); resize(); }}
      />
    </div>
    <div className={toolbarClassName}>{toolbar}</div>
  </>;
});
export default ChatComposer;
