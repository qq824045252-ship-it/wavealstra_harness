import { pstackEffortIsBudgetDerived, resolvePstackRole, type PstackSettings } from "../../../shared/pstack";
import { observedModelFamily } from "./PstackAttention";
import { canonicalSubagentModelReference } from "../../capabilities/subagent/config";
import { DEFAULT_SUBAGENT_MODEL } from "../../capabilities/subagent/selection";

export interface ContestScope { available: string[]; pools: Record<string, string[]>; parent?: string; defaultModel?: string;
  supportsEffort?: (id: string, effort: string) => boolean }

function eligible(model: string, effort: string, scope: ContestScope, preferEffort = false): string[] {
  const canonical = (id: string | undefined) => id?.trim() ? canonicalSubagentModelReference(id.trim()) : undefined;
  const available = new Set(scope.available.map(id => canonical(id)).filter((id): id is string => !!id));
  // default 走 subagent 原生默认链的可用子集：scope.defaultModel 优先，其次 scope.parent。
  // 它和 auto/inherit-parent 一样是保留字，绝不查 scope.pools（roles.default 不算别名）。
  const choices = model === DEFAULT_SUBAGENT_MODEL
    ? [[scope.defaultModel, scope.parent].map(canonical).find(id => !!id && available.has(id))]
    : model === "auto" || model === "inherit-parent"
      ? [canonical(scope.parent)]
      : Object.hasOwn(scope.pools, model) ? scope.pools[model] : [model];
  const seen = new Set<string>();
  return choices.map(canonical).filter((id): id is string => {
    // budget 派生的 effort 只是偏好：目标模型不支持时交给子代理选择层降级为模型默认，
    // 不能在这里把候选全部过滤掉；显式 effort 仍然严格过滤。
    if (!id || !available.has(id) || (!preferEffort && scope.supportsEffort?.(id, effort) === false)) return false;
    const identity = id.split("/").at(-1)!.toLowerCase();
    if (seen.has(identity)) return false;
    seen.add(identity); return true;
  });
}

export function chooseDecisionReviewers(settings: PstackSettings, scope: ContestScope, authors: string[]) {
  const writerFamilies = new Set(authors.map(observedModelFamily));
  if (!writerFamilies.size || writerFamilies.has(undefined)) throw Error("Cannot establish all decision author families from the execution receipts.");
  const role = resolvePstackRole(settings, "judgment");
  const pool = eligible(role.model, role.effort, scope, pstackEffortIsBudgetDerived(settings, "judgment"));
  const independent = pool.filter(id => {
    const family = observedModelFamily(id);
    return family && !writerFamilies.has(family);
  });
  if (!independent.length || (role.model === "diverse" && independent.length < role.count)) {
    throw Error("Decision audit requires an independent model family. Authors: " + [...writerFamilies].join(", ") +
      ". Available configured judgment candidates: " + (pool.join(", ") || "none") + ". No reviewer was dispatched.");
  }
  return Array.from({length:role.count}, (_,i) => independent[i % independent.length]!);
}
/** A cross-judge pool supplies one juror. Reserve its family before picking authors. */
export function chooseContestModels(settings: PstackSettings, scope: ContestScope, isEval: boolean, previous?: string[]) {
  const authors = resolvePstackRole(settings, "arena-runners"), judge = resolvePstackRole(settings, "arena-cross-judge");
  const pool = eligible(authors.model, authors.effort, scope, pstackEffortIsBudgetDerived(settings, "arena-runners"));
  const jurors = eligible(judge.model, judge.effort, scope, pstackEffortIsBudgetDerived(settings, "arena-cross-judge")).slice(0, judge.count);
  if (!isEval) {
    if (!jurors.length) throw Error("The configured cross-judge pool has no enabled and available model.");
    if (previous) {
      const family = scope.parent && observedModelFamily(scope.parent);
      return [jurors.find(id => family && observedModelFamily(id) && observedModelFamily(id) !== family) ?? jurors[0]];
    }
    if (pool.length >= authors.count) return pool.slice(0, authors.count);
    if (authors.model !== "diverse" && pool.length) return Array.from({ length: authors.count }, () => pool[0]);
    throw Error("The configured Arena author pool cannot supply the requested authors: " + pool.join(", "));
  }
  if (previous) {
    const writerFamilies = previous.map(observedModelFamily);
    const selected = jurors.find(id => observedModelFamily(id) && writerFamilies.every(f => f && f !== observedModelFamily(id)));
    if (!selected) throw Error("The configured cross-judge pool has no available model family independent of the observed authors: " + previous.join(", "));
    return [selected];
  }
  if (isEval && authors.count < 2) throw Error("A blind comparison requires at least two independent author models.");
  for (const juror of jurors) {
    const family = observedModelFamily(juror);
    if (!family) continue;
    const choices = pool.filter(id => observedModelFamily(id) && observedModelFamily(id) !== family);
    if (choices.length >= authors.count) return choices.slice(0, authors.count);
  }
  throw Error("The configured available author and cross-judge pools cannot provide the requested author count and an independent judge family. Eligible authors (" + authors.effort + "): " + pool.join(", ") + ". Eligible judges (" + judge.effort + "): " + jurors.join(", "));
}
