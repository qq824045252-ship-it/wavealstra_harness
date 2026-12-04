export type InputPredictionMode = "next_turn" | "inline";

export interface InputPredictionMessageDto {
  role: "user" | "assistant";
  text: string;
}

export interface InputPredictionRequest {
  taskId: string;
  mode: InputPredictionMode;
  /** Current composer text (empty string for next_turn prefetch). */
  draft: string;
  /** Last few turns of plain text context, already truncated on the renderer side. */
  recentMessages: InputPredictionMessageDto[];
  welcomeMode?: string;
  modelId?: string;
}

export interface InputPredictionResult {
  /** Suggested text to append after `draft` (or full next prompt when `draft` is empty). */
  suggestion: string;
}
