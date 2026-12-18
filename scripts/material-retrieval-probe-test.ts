/**
 * 资料检索只读自检：三种探针的回执形状与失败语义。
 *
 * 关键断言：
 *  - 探针依赖里没有任何写入口（只有 settings() 读取、查询、embed、decision 四类只读动作）；
 *  - 没配决策模型时**不会**发起任何模型请求；
 *  - 「仅关键词」模式下语义链路不可用不算失败，「混合」模式才算；
 *  - 未知 target 明确报错，不返回空回执。
 */
import assert from "node:assert/strict";
import {
  MATERIAL_PROBE_DECISION_TEXT,
  MATERIAL_PROBE_QUERY,
  probeMaterialRetrieval,
  type MaterialRetrievalProbeDeps,
} from "../src/main/library/MaterialRetrievalProbe";
import type { MaterialRetrievalSettings } from "../src/shared/materialRetrieval";

let passed = 0;
const ok = (label: string): void => { passed += 1; console.log(`  ✓ ${label}`); };

interface Calls { keyword: string[]; semantic: Array<{ query: string; spaces: string[] }>; embed: number; decision: number }

function deps(options: {
  settings?: Partial<MaterialRetrievalSettings>;
  keyword?: number | Error;
  semantic?: number | Error;
  embed?: { status: string; dimension?: number; loadMs?: number | null; embedMs?: number; error?: string } | Error;
  decision?: { model: string | null; replied?: string; error?: string } | Error;
} = {}): { deps: MaterialRetrievalProbeDeps; calls: Calls } {
  const calls: Calls = { keyword: [], semantic: [], embed: 0, decision: 0 };
  const settings: MaterialRetrievalSettings = { mode: "hybrid", decisionModel: null, ...options.settings };
  return {
    calls,
    deps: {
      settings: () => settings,
      spaceIds: () => ["space-1", "space-2"],
      keywordHits: (query) => {
        calls.keyword.push(query);
        if (options.keyword instanceof Error) throw options.keyword;
        return options.keyword ?? 0;
      },
      semanticHits: async (query, spaces) => {
        calls.semantic.push({ query, spaces });
        if (options.semantic instanceof Error) throw options.semantic;
        return options.semantic ?? 0;
      },
      embedProbe: async () => {
        calls.embed += 1;
        if (options.embed instanceof Error) throw options.embed;
        return options.embed ?? { status: "ready", dimension: 1024, loadMs: 120, embedMs: 18 };
      },
      decisionProbe: async () => {
        calls.decision += 1;
        if (options.decision instanceof Error) throw options.decision;
        return options.decision ?? { model: null, error: "未选择决策模型" };
      },
    },
  };
}

// ---------- 1. 只读边界：依赖里没有写入口 ----------
const shape = deps().deps;
// 键集合就是契约本身：只有「读设置 + 查询 + embed + decision」四个只读动作，
// 没有任何 setSettings / scheduleSemanticIndex / backfill 之类写入口可被误调。
assert.deepEqual(Object.keys(shape).sort(), ["decisionProbe", "embedProbe", "keywordHits", "semanticHits", "settings", "spaceIds"]);
ok("探针依赖只有只读动作（键集合固定，无写入口）");

// ---------- 2. 向量化探针 ----------
const embedRun = await probeMaterialRetrieval(deps().deps, "embedding");
assert.equal(embedRun.target, "embedding");
assert.equal(embedRun.ok, true);
assert.match(embedRun.summary, /可用/);
assert.ok(embedRun.details.some(d => d.label === "向量维度" && d.detail.includes("1024")), "维度写进明细");
assert.ok(embedRun.details.some(d => d.label === "探针推理" && d.detail.endsWith("ms")), "推理耗时写进明细");
assert.equal(embedRun.details.find(d => d.label === "模型状态")?.ok, true);
ok("向量化探针：维度、加载与推理耗时都回执");

const embedDown = await probeMaterialRetrieval(deps({ embed: new Error("未找到 BGE-M3 INT8 模型包") }).deps, "embedding");
assert.equal(embedDown.ok, false);
assert.match(embedDown.details[0]!.detail, /未找到 BGE-M3/, "失败原因原样返回");
ok("向量化不可用：把模型缺失原因如实带回");

// ---------- 3. 混合检索探针 ----------
const hybridRun = await probeMaterialRetrieval(deps({ keyword: 2, semantic: 1 }).deps, "hybrid");
assert.equal(hybridRun.ok, true);
assert.ok(hybridRun.details.some(d => d.label === "关键词命中" && d.detail === "2 条"));
assert.ok(hybridRun.details.some(d => d.label === "语义命中" && d.detail === "1 条"));
assert.ok(hybridRun.details.some(d => d.label === "有效模式" && d.detail.includes("混合")));
ok("混合检索：关键词与语义命中分别回执");

// 语义链路挂了但用户只选了关键词模式 → 不算失败（只是说明）
const keywordOnly = await probeMaterialRetrieval(deps({ settings: { mode: "keyword" }, keyword: 3, semantic: new Error("模型未就绪") }).deps, "hybrid");
assert.equal(keywordOnly.ok, true);
assert.match(keywordOnly.summary, /关键词/);
assert.ok(keywordOnly.details.some(d => d.label === "语义命中" && !d.ok && d.detail.includes("模型未就绪")));
ok("仅关键词模式：语义不可用只记录，不判失败");

// 混合模式语义挂了 → 失败
const hybridDown = await probeMaterialRetrieval(deps({ settings: { mode: "hybrid" }, semantic: new Error("模型未就绪") }).deps, "hybrid");
assert.equal(hybridDown.ok, false);
ok("混合模式：语义不可用即判定失败");

// 探针查询串固定、不含用户内容，且把可检索范围交给语义侧（不能全库检索后过滤）
const scopeRun = deps({ keyword: 1, semantic: 2 });
const scopeResult = await probeMaterialRetrieval(scopeRun.deps, "hybrid");
assert.equal(scopeResult.ok, true);
assert.equal(scopeRun.calls.keyword[0], MATERIAL_PROBE_QUERY);
assert.deepEqual(scopeRun.calls.semantic[0], { query: MATERIAL_PROBE_QUERY, spaces: ["space-1", "space-2"] });
ok(`探针查询固定为「${MATERIAL_PROBE_QUERY}」，并把可检索空间显式传给语义侧`);

// ---------- 4. 决策模型探针 ----------
const sagNoCall = deps();
const sagMissingRun = await probeMaterialRetrieval(sagNoCall.deps, "sag2");
assert.equal(sagMissingRun.ok, false);
assert.equal(sagNoCall.calls.decision, 0, "未配置模型时绝不发起模型调用");
assert.ok(sagMissingRun.details.some(d => d.label === "本次请求" && d.detail.includes("未发起")));
ok("未配置决策模型：直接说明且不发请求");

const sagOk = await probeMaterialRetrieval(deps({ settings: { decisionModel: "vendor/judge" }, decision: { model: "vendor/judge", replied: "OK" } }).deps, "sag2");
assert.equal(sagOk.ok, true);
assert.ok(sagOk.details.some(d => d.label === "决策模型" && d.detail === "vendor/judge"));
assert.ok(sagOk.details.some(d => d.label === "探针回复" && d.detail === "OK"));
assert.ok(sagOk.details.some(d => d.label === "发送内容" && d.detail.includes(MATERIAL_PROBE_DECISION_TEXT)), "回执要写明只发了固定探针文本");
ok("决策模型可连通：模型名、回复与「只发固定文本」都可见");

const sagFail = await probeMaterialRetrieval(deps({ settings: { decisionModel: "vendor/judge" }, decision: new Error("provider 401") }).deps, "sag2");
assert.equal(sagFail.ok, false);
assert.match(sagFail.summary, /不可用/);
assert.ok(sagFail.details.some(d => d.detail.includes("provider 401")));
ok("决策模型调用失败：原因透出，不抛裸错");

// ---------- 5. 未知 target ----------
await assert.rejects(() => probeMaterialRetrieval(deps().deps, "unknown" as never), /未知的资料检索自检项/);
ok("未知自检项明确报错");

// 回执恒带耗时
assert.ok(embedRun.durationMs >= 0 && hybridRun.durationMs >= 0);
ok("回执带耗时");

console.log(`\nmaterial-retrieval-probe: ${passed} checks PASS`);
