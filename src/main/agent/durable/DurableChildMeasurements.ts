import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SubagentUsage } from "../../../shared/subagent-model-config";

export function addChildResponse(usage: SubagentUsage, message: AssistantMessage): void {
  usage.input += message.usage.input;
  usage.output += message.usage.output;
  usage.cacheRead += message.usage.cacheRead;
  usage.cacheWrite += message.usage.cacheWrite;
  usage.cost += message.usage.cost.total;
  usage.contextTokens = message.usage.totalTokens;
  usage.turns++;
}
