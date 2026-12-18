import { useAppStore } from "@/store/appStore";
import {
  sendCardPromptTo,
  type SendCardPromptOptions,
  type SendCardPromptResult,
} from "./sendCardPromptCore";

export {
  CARD_PROMPT_MAX_LENGTH,
  resetCardPromptState,
} from "./sendCardPromptCore";
export type {
  CardPromptHost,
  SendCardPromptErrorCode,
  SendCardPromptOptions,
  SendCardPromptResult,
} from "./sendCardPromptCore";

/**
 * 卡片「一键发消息」的 store 绑定入口。校验与节流逻辑在 sendCardPromptCore，
 * 这里只把当前 store 交给它；所有卡片都必须走这条通道，而不是各自直连 sendMessage。
 */
export function sendCardPrompt(rawText: string, options: SendCardPromptOptions = {}): Promise<SendCardPromptResult> {
  return sendCardPromptTo(useAppStore.getState(), rawText, options);
}
