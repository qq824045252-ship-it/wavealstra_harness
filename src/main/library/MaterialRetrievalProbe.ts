/**
 * 资料检索的只读自检（设置页「立即测试」）。
 *
 * 硬约束：**只读**。这里不写设置、不动索引、不重建 embedding，也不把任何用户资料片段发给模型。
 * 依赖以参数注入（deps），而不是直接抓单例：测试可以断言"一次写入都没发生"，
 * 主进程也只需要把现有服务接上，不必在 index.ts 里堆探测逻辑。
 */
import type {
  MaterialRetrievalSettings,
  MaterialRetrievalTestDetail,
  MaterialRetrievalTestResult,
  MaterialRetrievalTestTarget,
} from "../../shared/materialRetrieval";

/** 探针文本：固定短句，不含任何用户内容。 */
export const MATERIAL_PROBE_QUERY = "MyBuddy readiness probe";
export const MATERIAL_PROBE_DECISION_TEXT = "reply with OK only";

export interface EmbeddingProbeOutcome {
  status: string;
  dimension?: number;
  loadMs?: number | null;
  embedMs?: number;
  error?: string;
}

export interface DecisionProbeOutcome {
  model: string | null;
  replied?: string;
  error?: string;
}

export interface MaterialRetrievalProbeDeps {
  settings: () => MaterialRetrievalSettings;
  /** 当前可读的资料空间 id（语义检索必须先有 scope，不能全库检索后过滤）。 */
  spaceIds: () => string[];
  /** 关键词/全文命中数（只读查询）。 */
  keywordHits: (query: string) => number;
  /** 语义命中数；模型不可用时抛出可读错误。 */
  semanticHits: (query: string, spaceIds: string[]) => Promise<number>;
  embedProbe: () => Promise<EmbeddingProbeOutcome>;
  decisionProbe: () => Promise<DecisionProbeOutcome>;
}

const detail = (label: string, ok: boolean, text: string): MaterialRetrievalTestDetail => ({ label, ok, detail: text });

/** 把异常收敛成一句可读原因，永远不让裸错冒到渲染层。 */
function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runEmbedding(deps: MaterialRetrievalProbeDeps): Promise<{ ok: boolean; summary: string; details: MaterialRetrievalTestDetail[] }> {
  let outcome: EmbeddingProbeOutcome;
  try {
    outcome = await deps.embedProbe();
  } catch (error) {
    return { ok: false, summary: "本地向量化不可用", details: [detail("BGE-M3 本地向量化", false, reason(error))] };
  }
  const ok = outcome.dimension !== undefined && !outcome.error;
  const details = [
    detail("模型状态", outcome.status === "ready", outcome.status),
    detail("向量维度", ok, outcome.dimension ? `${outcome.dimension} 维` : "未返回向量"),
    detail("模型加载", true, outcome.loadMs === null || outcome.loadMs === undefined ? "已缓存" : `${outcome.loadMs}ms`),
    detail("探针推理", ok, outcome.embedMs === undefined ? "未执行" : `${outcome.embedMs}ms`),
  ];
  if (outcome.error) details.push(detail("错误", false, outcome.error));
  return { ok, summary: ok ? "本地向量化可用" : "本地向量化不可用", details };
}

async function runHybrid(deps: MaterialRetrievalProbeDeps): Promise<{ ok: boolean; summary: string; details: MaterialRetrievalTestDetail[] }> {
  const settings = deps.settings();
  const spaces = deps.spaceIds();
  const started = Date.now();
  let keyword = 0;
  let keywordError: string | undefined;
  try {
    keyword = deps.keywordHits(MATERIAL_PROBE_QUERY);
  } catch (error) {
    keywordError = reason(error);
  }

  let semantic: number | undefined;
  let semanticError: string | undefined;
  try {
    semantic = await deps.semanticHits(MATERIAL_PROBE_QUERY, spaces);
  } catch (error) {
    semanticError = reason(error);
  }

  const semanticOk = semantic !== undefined;
  const details = [
    detail("有效模式", true, settings.mode === "hybrid" ? "混合检索（关键词 + 语义）" : "仅关键词"),
    // 空库不是失败：它只决定命中数（必然为 0），不决定「链路是否通」，所以这里不画红叉。
    detail("可检索范围", true, spaces.length > 0 ? `${spaces.length} 个资料空间` : "当前为空库（尚未添加资料空间），命中数为 0 属正常"),
    detail("关键词命中", keywordError === undefined, keywordError ?? `${keyword} 条`),
    detail("语义命中", semanticOk, semanticError ?? `${semantic} 条`),
    detail("本次探针耗时", true, `${Date.now() - started}ms`),
  ];
  // 混合模式下语义链路是核心；仅关键词模式下只要关键词可用就算通过。
  const ok = keywordError === undefined && (settings.mode === "keyword" || semanticOk);
  const summary = settings.mode === "keyword"
    ? (keywordError ? "关键词检索不可用" : "关键词检索可用（当前未启用混合检索）")
    : (ok ? "混合检索可用" : "混合检索不可用");
  return { ok, summary, details };
}

async function runSag2(deps: MaterialRetrievalProbeDeps): Promise<{ ok: boolean; summary: string; details: MaterialRetrievalTestDetail[] }> {
  const settings = deps.settings();
  if (!settings.decisionModel) {
    return {
      ok: false,
      summary: "未选择决策模型",
      details: [
        detail("决策模型", false, "未配置：深搜会直接报错，请在上方选择已启用的模型"),
        detail("本次请求", true, "未发起任何模型调用"),
      ],
    };
  }
  let outcome: DecisionProbeOutcome;
  try {
    outcome = await deps.decisionProbe();
  } catch (error) {
    return {
      ok: false,
      summary: "决策模型不可用",
      details: [detail("决策模型", false, `${settings.decisionModel}：${reason(error)}`), detail("本次请求", true, "调用失败，未读取任何资料")],
    };
  }
  const ok = Boolean(outcome.replied) && !outcome.error;
  const details = [
    detail("决策模型", ok, outcome.model ?? settings.decisionModel),
    detail("探针回复", ok, outcome.replied ? outcome.replied.slice(0, 40) : (outcome.error ?? "无回复")),
    detail("发送内容", true, `固定探针文本「${MATERIAL_PROBE_DECISION_TEXT}」，不含任何资料片段`),
  ];
  return { ok, summary: ok ? "决策模型可连通" : "决策模型调用失败", details };
}

/**
 * 执行一个只读探针。`target` 由 IPC 参数决定；未知 target 直接报错，不静默返回空结果。
 */
export async function probeMaterialRetrieval(
  deps: MaterialRetrievalProbeDeps,
  target: MaterialRetrievalTestTarget,
): Promise<MaterialRetrievalTestResult> {
  const started = Date.now();
  const run = target === "embedding" ? runEmbedding : target === "hybrid" ? runHybrid : target === "sag2" ? runSag2 : undefined;
  if (!run) throw new Error(`未知的资料检索自检项：${String(target)}`);
  const outcome = await run(deps);
  return { target, ok: outcome.ok, durationMs: Date.now() - started, summary: outcome.summary, details: outcome.details };
}

/**
 * 进行中的探针。同一 `target` 并发点击不该同时压本地 BGE-M3、也不该并发烧远程决策模型额度：
 * 第二次调用直接复用第一次的结果，并在回执上标 `reused`，UI 据此说明「这是复用」。
 * 只按 target 去重（不同 target 互相独立，本来就不抢同一份资源）。
 */
const inflight = new Map<MaterialRetrievalTestTarget, Promise<MaterialRetrievalTestResult>>();

export function resetMaterialProbeLocks(): void {
  inflight.clear();
}

export async function probeMaterialRetrievalOnce(
  deps: MaterialRetrievalProbeDeps,
  target: MaterialRetrievalTestTarget,
): Promise<MaterialRetrievalTestResult> {
  const pending = inflight.get(target);
  if (pending) return { ...(await pending), reused: true };
  const tracked = probeMaterialRetrieval(deps, target).finally(() => {
    // 失败也要释放，否则一次异常会把该 target 永久锁死。
    if (inflight.get(target) === tracked) inflight.delete(target);
  });
  inflight.set(target, tracked);
  return tracked;
}
