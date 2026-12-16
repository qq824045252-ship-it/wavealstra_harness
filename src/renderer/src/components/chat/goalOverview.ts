import type { ConversationGoalDto, ConversationGoalEvidenceDto } from "@shared/conversation-goal";

export function goalWaitingSummary(goal: ConversationGoalDto): string | undefined {
  if (goal.closedAt != null || goal.status === "achieved" || goal.status === "cancelled") return undefined;
  return goal.waitingReason?.trim() || undefined;
}

/** Overview counters describe recorded activity. They do not infer task completion. */
export function goalProgressFacts(details?: ConversationGoalEvidenceDto): string {
  if (!details) return "";
  const facts: string[] = [];
  const files = details.savedArtifacts ?? [];
  const latest = files[0];
  const reviewed = files.filter(file => file.verification?.kind === "user").length;
  if (latest) {
    const count = files.length === 1 ? "已登记 1 个文件版本" : `已登记 ${files.length} 个文件版本`;
    facts.push(`${count}，已核验 ${reviewed} 个；最新 ${latest.request.name}（${latest.verification ? "已核验" : "待核验"}）`);
  }
  const deliveries = details.deliverables.filter(item => item.status === "accepted" || item.status === "proposed").length;
  const returned = new Set((details.activity?.runs ?? []).filter(run => run.child && run.returned)
    .map(run => JSON.stringify([run.taskId, run.child?.id]))).size;
  if (deliveries) facts.push(`${deliveries} 项交付已返回`);
  if (returned) facts.push(`${returned} 个子代理已返回`);
  const verifiedCriteria = details.verification.filter(item => item.evidence.length > 0).length;
  if (verifiedCriteria) facts.push(`${verifiedCriteria} 项验收有核验证据`);
  const checks = (details.activity?.nativeEvidence ?? []).filter(record => record.kind === "check" && record.passed).length;
  if (!facts.length && checks) facts.push(`${checks} 次检查通过`);
  const completed = (details.activity?.runs ?? []).filter(run => !run.child && run.status === "completed").length;
  if (!facts.length && completed) facts.push(`${completed} 次主代理执行已完成`);
  return facts.join(" · ");
}
