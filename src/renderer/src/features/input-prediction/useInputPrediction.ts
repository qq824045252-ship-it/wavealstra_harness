import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage } from "@/types";
import type { InputPredictionMessageDto } from "@shared/input-prediction";

export interface UseInputPredictionOptions {
  enabled: boolean;
  taskId: string | null;
  messages: ChatMessage[];
  draft: string;
  caretAtEnd: boolean;
  composing: boolean;
  blocked: boolean;
  welcomeMode?: string;
  modelId?: string;
}

export interface UseInputPredictionResult {
  /** Ghost text suffix to display right after `draft`. */
  ghostText: string;
  /** Accept full ghost text; returns the resulting full draft text, or null if none. */
  acceptAll: () => string | null;
  /** Accept the next word/clause segment (for Ctrl+Right / Alt+Right); returns new draft text, or null. */
  acceptNextSegment: () => string | null;
  /** Dismiss the current suggestion for this (task, message, draft) state. */
  dismiss: () => void;
}

const INLINE_DEBOUNCE_MS = 400;
const NEXT_TURN_DELAY_MS = 180;
const MAX_NEXT_TURN_CACHE = 32;

function extractMessageText(message: ChatMessage): string {
  const parts: string[] = [];
  for (const block of message.blocks ?? []) {
    if (block.type === "text" && block.text) parts.push(block.text);
  }
  return parts.join("\n").trim();
}

function buildRecentContext(messages: ChatMessage[]): InputPredictionMessageDto[] {
  const result: InputPredictionMessageDto[] = [];
  for (let i = messages.length - 1; i >= 0 && result.length < 6; i--) {
    const msg = messages[i]!;
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = extractMessageText(msg);
    if (!text) continue;
    result.unshift({ role: msg.role, text: text.slice(-600) });
  }
  return result;
}

/** Extracts the next natural Chinese clause or English word from ghost text. */
function takeNextSegment(text: string): string {
  if (!text) return "";
  const asciiWord = /^\s*[A-Za-z0-9_./:-]+/.exec(text);
  if (asciiWord && asciiWord[0].length > 0) return asciiWord[0];
  const punctIdx = text.search(/[，。！？、；：,.!?;:\s]/);
  if (punctIdx >= 0 && punctIdx < 12) return text.slice(0, punctIdx + 1);
  return text.slice(0, Math.min(4, text.length));
}

export function useInputPrediction(options: UseInputPredictionOptions): UseInputPredictionResult {
  const { enabled, taskId, messages, draft, caretAtEnd, composing, blocked, welcomeMode, modelId } = options;
  const [state, setState] = useState<{ baseDraft: string; suffix: string; anchorKey: string } | null>(null);
  const dismissedKeyRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const nextTurnCacheRef = useRef<Map<string, string>>(new Map());
  const prevDraftRef = useRef(draft);

  const lastMessage = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const lastMessageId = lastMessage?.id ?? "";
  const lastMessageRole = lastMessage?.role ?? "";
  const anchorKey = `${taskId ?? ""}::${lastMessageId}`;

  const recentMessages = useMemo(() => buildRecentContext(messages), [messages]);

  // Smooth prefix consumption when the user types characters matching the current ghost text
  useEffect(() => {
    const prevDraft = prevDraftRef.current;
    prevDraftRef.current = draft;
    if (draft === prevDraft) return;
    setState((current) => {
      if (!current || current.anchorKey !== anchorKey) return null;
      const full = current.baseDraft + current.suffix;
      if (draft.length > current.baseDraft.length && full.startsWith(draft)) {
        const remaining = full.slice(draft.length);
        return remaining ? { baseDraft: draft, suffix: remaining, anchorKey } : null;
      }
      return null;
    });
  }, [draft, anchorKey]);

  // Clear immediately whenever gates block prediction
  useEffect(() => {
    if (!enabled || blocked || composing || !caretAtEnd) {
      seqRef.current += 1;
      setState(null);
    }
  }, [enabled, blocked, composing, caretAtEnd]);

  // Trigger Phase 1 (next_turn prefetch on empty input) and Phase 2 (inline debounced continuation)
  useEffect(() => {
    if (!enabled || blocked || composing || !caretAtEnd || !taskId) return;
    const predictApi = window.api?.agent?.predictInput;
    if (!predictApi) return;

    const fingerprint = `${anchorKey}::${draft}`;
    if (dismissedKeyRef.current === fingerprint) return;

    if (state && state.anchorKey === anchorKey && state.baseDraft === draft && state.suffix) {
      return;
    }

    const isNextTurn = draft.length === 0;
    if (isNextTurn) {
      if (lastMessageRole !== "assistant" || recentMessages.length === 0) return;
      const cached = nextTurnCacheRef.current.get(anchorKey);
      if (cached !== undefined) {
        if (cached) setState({ baseDraft: "", suffix: cached, anchorKey });
        return;
      }
    } else {
      if (draft.trim().length < 2) return;
    }

    const seq = ++seqRef.current;
    const timer = window.setTimeout(() => {
      void predictApi({
        taskId,
        mode: isNextTurn ? "next_turn" : "inline",
        draft,
        recentMessages,
        welcomeMode,
        modelId,
      })
        .then((res) => {
          if (seqRef.current !== seq) return;
          const suggestion = typeof res?.suggestion === "string" ? res.suggestion : "";
          if (isNextTurn) {
            const cache = nextTurnCacheRef.current;
            if (cache.size >= MAX_NEXT_TURN_CACHE) {
              const oldest = cache.keys().next().value;
              if (oldest !== undefined) cache.delete(oldest);
            }
            cache.set(anchorKey, suggestion);
          }
          if (!suggestion) return;
          setState({ baseDraft: draft, suffix: suggestion, anchorKey });
        })
        .catch(() => undefined);
    }, isNextTurn ? NEXT_TURN_DELAY_MS : INLINE_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
    };
  }, [
    enabled,
    blocked,
    composing,
    caretAtEnd,
    taskId,
    anchorKey,
    draft,
    lastMessageRole,
    recentMessages,
    welcomeMode,
    modelId,
    state,
  ]);

  const ghostText =
    enabled &&
    !blocked &&
    !composing &&
    caretAtEnd &&
    state &&
    state.anchorKey === anchorKey &&
    state.baseDraft === draft
      ? state.suffix
      : "";

  const acceptAll = useCallback((): string | null => {
    if (!ghostText) return null;
    const next = draft + ghostText;
    seqRef.current += 1;
    setState(null);
    return next;
  }, [draft, ghostText]);

  const acceptNextSegment = useCallback((): string | null => {
    if (!ghostText) return null;
    const seg = takeNextSegment(ghostText);
    if (!seg) return null;
    const next = draft + seg;
    const remaining = ghostText.slice(seg.length);
    setState(remaining ? { baseDraft: next, suffix: remaining, anchorKey } : null);
    return next;
  }, [draft, ghostText, anchorKey]);

  const dismiss = useCallback(() => {
    seqRef.current += 1;
    dismissedKeyRef.current = `${anchorKey}::${draft}`;
    setState(null);
  }, [anchorKey, draft]);

  return { ghostText, acceptAll, acceptNextSegment, dismiss };
}
