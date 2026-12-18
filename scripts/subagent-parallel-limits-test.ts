/**
 * subagent 并行上限 + 回执预算回归测试。
 *
 * 真机背景：
 *  - 原实现硬编码 MAX_PARALLEL_TASKS = 8、MAX_CONCURRENCY = 4，用户派 9 个以上会被整体拒绝。
 *  - 原回执预算 400KB，但宿主一次 tool result 只有 50KB（Pi 的 DEFAULT_MAX_BYTES，保留开头、
 *    丢弃尾部）：8 份 194k 字符的报告回传时丢掉 829 行 / 80,298 字节，#3–#8 连标题一起消失。
 *
 * 断言：
 *  1/2. 单次 parallel 允许 200 条，同时存活 100 个 worker（其余排队）
 *  3. 回执预算：总量 40KB（外层 50KB × 0.8），按份额均分，且每份保底 512B
 *  4. 预算随任务数单调不增、有下界；份额生效时总量不超预算
 *  5. 回归：1×150KB + 7×12KB —— 8 份标题与 subagentId 全部保留、总字节 ≤ 预算、
 *     大分片给出溢写文件的绝对路径，且该文件真的装着完整正文
 *  6. 模型来源：显式角色别名 output 里能读到 role-map:fast，索引表同源
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_CONCURRENCY,
  MAX_PARALLEL_TASKS,
  MIN_SHARD_BODY_BYTES,
  OUTER_TOOL_RESULT_BYTES_CAP,
  SUBAGENT_RESULT_TOTAL_BUDGET,
  getResultOutput,
  parallelPerTaskOutputCap,
  truncateParallelOutput,
  resolveParallelLimits,
  type SingleResult,
} from "../src/main/capabilities/subagent/shared";
import { assembleSubagentResult, type ResultShard } from "../src/main/capabilities/subagent/result-text";

const KB = 1024;
let passed = 0;
function ok(label: string): void { passed += 1; console.log(`  ✓ ${label}`); }
const bytes = (text: string): number => Buffer.byteLength(text, "utf8");

// ---------- 1/2. 上限数值 ----------
assert.equal(MAX_PARALLEL_TASKS, 200, "单次 parallel 的 tasks 上限必须是 200");
assert.equal(MAX_CONCURRENCY, 100, "同时运行的 worker 上限必须是 100");
ok("上限 = 200 总数 / 100 并发（其余排队）");

// ---------- 3. 回执预算 ----------
assert.equal(OUTER_TOOL_RESULT_BYTES_CAP, 50 * KB, "外层上限锚定 Pi 的 DEFAULT_MAX_BYTES");
assert.equal(SUBAGENT_RESULT_TOTAL_BUDGET, Math.floor(50 * KB * 0.8), "总计自留 20% 余量给 header/索引/标题");
assert.equal(parallelPerTaskOutputCap(1), SUBAGENT_RESULT_TOTAL_BUDGET, "单任务用满总预算");
assert.equal(parallelPerTaskOutputCap(4), 10 * KB, "4 份时每份约 10KB");
assert.equal(parallelPerTaskOutputCap(8), 5 * KB, "8 份时每份约 5KB（原先是 50KB/份 → 必然被外层砍）");
assert.equal(parallelPerTaskOutputCap(100), 512, "100 份时触到下界");
assert.equal(parallelPerTaskOutputCap(200), MIN_SHARD_BODY_BYTES, "200 份同样回收到底");
assert.equal(parallelPerTaskOutputCap(0), SUBAGENT_RESULT_TOTAL_BUDGET, "非法任务数回退单任务预算");
assert.equal(parallelPerTaskOutputCap(Number.NaN), SUBAGENT_RESULT_TOTAL_BUDGET, "NaN 回退单任务预算");
ok("回执预算：总量 40KB 均分，每份保底 512B");

// ---------- 4. 单调性 + 份额生效时总量不超标 ----------
let previous = Number.POSITIVE_INFINITY;
for (let count = 1; count <= 400; count += 1) {
  const cap = parallelPerTaskOutputCap(count);
  assert.ok(cap <= previous, `任务数增加时每任务预算不得变大（${count}）`);
  assert.ok(cap >= MIN_SHARD_BODY_BYTES, `每任务预算不得低于下界（${count}）`);
  // 下界会把总量顶起来，只对下界未生效的区间断言「份额总和 ≤ 总预算」。
  if (count * MIN_SHARD_BODY_BYTES <= SUBAGENT_RESULT_TOTAL_BUDGET) {
    assert.ok(cap * count <= SUBAGENT_RESULT_TOTAL_BUDGET, `份额总和不得超过总预算（${count}）`);
  }
  previous = cap;
}
ok("预算随任务数单调不增，份额生效时总量不超预算");

// ---------- 5. 生效上限：默认 200/100，subagent.json 只能往下调 ----------
assert.deepEqual(resolveParallelLimits(), { maxParallelTasks: 200, maxConcurrency: 100 }, "无配置 = 200/100");
assert.deepEqual(resolveParallelLimits({}), { maxParallelTasks: 200, maxConcurrency: 100 });
assert.deepEqual(resolveParallelLimits({ maxConcurrency: 20 }), { maxParallelTasks: 200, maxConcurrency: 20 }, "只调并发");
assert.deepEqual(resolveParallelLimits({ maxParallelTasks: 5 }), { maxParallelTasks: 5, maxConcurrency: 5 }, "只调总数时并发被总任务数收紧");
assert.deepEqual(resolveParallelLimits({ maxParallelTasks: 500, maxConcurrency: 500 }), { maxParallelTasks: 200, maxConcurrency: 100 },
  "只能往下调，不能放大");
ok("生效上限默认 200/100，配置只许收紧");

// ---------- 6. 回归：1×150KB + 7×12KB 不能丢标题 ----------
const BIG_ASSERTION = "BIG-ASSERTION-LINE";
// 真实分片正文开头是 getResultOutput 的证据行，所以这里也带上，验证证据行不会被截断吃掉。
const bigEvidence = "Resolved model: native/effort\nModel source: role-map:fast\n\n";
const bigBody = `${bigEvidence}${BIG_ASSERTION}\n${"B".repeat(99)}\n`.repeat(1_500); // ≈150KB
const smallBody = `${"s".repeat(99)}\n`.repeat(120); // 120 行 × 100B ≈ 12KB
const shards: ResultShard[] = Array.from({ length: 8 }, (_, index) => ({
  agent: "worker",
  status: "completed",
  subagentId: `sub-${index + 1}`,
  displayName: `小助手${index + 1}`,
  nativeConversationId: 100 + index,
  resolvedModel: "native/effort",
  modelSource: index === 0 ? "role-map" : "role",
  modelRole: index === 0 ? "fast" : undefined,
  body: index === 0 ? bigBody : smallBody,
}));

const scratch = mkdtempSync(join(tmpdir(), "subagent-result-"));
try {
  const written: Array<{ name: string; path: string }> = [];
  const text = assembleSubagentResult(shards, {
    header: "Parallel: 8/8 succeeded\nConcurrency: 8 workers, no queue (maxConcurrency 8)\n\n",
    taskId: "task-result-text",
    writeOverflow: (name, full) => {
      const path = join(scratch, name);
      // 测试注入点也要真的写盘：回执里的路径必须能读回完整正文。
      assert.ok(full.length > 0, "溢写内容不能为空");
      writeFileSync(path, full, "utf8");
      written.push({ name, path });
      return path;
    },
  });

  // 总字节必须自封在外层上限之内，否则宿主还会从尾部整块砍掉。
  assert.ok(bytes(text) <= SUBAGENT_RESULT_TOTAL_BUDGET, `总字节 ${bytes(text)} 不得超过 ${SUBAGENT_RESULT_TOTAL_BUDGET}`);
  ok(`总字节自封在预算内（${bytes(text)}B ≤ ${SUBAGENT_RESULT_TOTAL_BUDGET}B）`);

  // 8 份标题与 id 全部保留 —— 这正是旧实现丢掉 #3–#8 的部分。
  for (let index = 1; index <= 8; index += 1) {
    assert.ok(text.includes(`### [worker] completed (id: sub-${index})`), `第 ${index} 份标题必须保留`);
    assert.ok(text.includes(`> subagent-name: 小助手${index}`), `第 ${index} 份显示名必须保留`);
  }
  ok("8 份标题、id 与显示名全部保留");

  // 索引表在前、正文在后：即使正文再度被外层砍掉，身份与结果也已到账。
  const indexAt = text.indexOf("| # | agent | status | subagent |");
  const firstHeadingAt = text.indexOf("### [worker]");
  assert.ok(indexAt >= 0, "必须有索引表");
  assert.ok(indexAt < firstHeadingAt, "索引表必须在分片正文之前");
  for (let index = 1; index <= 8; index += 1) {
    assert.ok(text.indexOf(`sub-${index}`) < firstHeadingAt, `sub-${index} 必须出现在索引表（正文之前）`);
    assert.ok(text.includes(`| ${100 + index - 1} |`), `第 ${index} 份的 nativeConversationId 必须进索引`);
  }
  ok("索引表在正文之前，8 份身份与 conv id 均已到账");

  // 来源溯源：显式角色别名写入索引与证据行。
  assert.ok(text.includes("role-map:fast"), "索引表要显示 role-map:fast");
  assert.ok(text.includes("Model source: role-map:fast"), "大分片的证据行（截断保留的开头）要显示 role-map:fast");
  assert.ok(text.includes("| role |"), "未命中角色的分片显示 role");
  ok("模型来源写进索引表与证据行");

  // 大分片被截断 → 给出溢写路径，且路径真实可读、内容完整。
  assert.match(text, /\[Output truncated: \d+ bytes omitted\. Full output preserved in tool details\.\]/);
  const bigPath = /Full text: (.+)$/m.exec(text)?.[1]?.trim();
  assert.ok(bigPath, `大分片必须给出溢写路径（收到：${text.slice(0, 400)}）`);
  const restored = readFileSync(bigPath, "utf8");
  assert.equal(restored, bigBody, "溢写文件必须装着完整正文");
  assert.ok(restored.includes(BIG_ASSERTION), "溢写文件保留正文开头");
  ok("大分片截断后给出可读的完整正文路径");

  // 小分片也被压缩到份额内，但不会退化成「只剩标题」。
  const smallest = Math.min(...shards.map(shard => shard.body.length));
  assert.ok(smallest > 0);
  const bodyRegion = text.slice(firstHeadingAt);
  assert.ok(bodyRegion.length > 8 * 1_000, `分片正文区不能为空壳（实际 ${bodyRegion.length} 字符）`);
  ok("分片正文仍保留有效内容");

  // 中文正文（3B/字符）走同一条字节路径，不能因为字符算错而顶穿预算。
  const cjkShards: ResultShard[] = Array.from({ length: 8 }, (_, index) => ({
    agent: "worker", status: "completed", subagentId: `cjk-${index + 1}`,
    body: `${"中".repeat(200)}\n`.repeat(40),
  }));
  const cjkText = assembleSubagentResult(cjkShards, { taskId: "task-result-text" });
  assert.ok(bytes(cjkText) <= SUBAGENT_RESULT_TOTAL_BUDGET, `中文回执同样不得超预算（${bytes(cjkText)}）`);
  for (let index = 1; index <= 8; index += 1) assert.ok(cjkText.includes(`id: cjk-${index}`), `中文场景第 ${index} 份标题保留`);
  ok("中文正文按字节计预算，标题同样全保留");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

// ---------- 7. 200 路：紧凑回执不得顶穿外层上限 ----------
{
  const many: ResultShard[] = Array.from({ length: 200 }, (_, index) => ({
    agent: "worker",
    status: "completed",
    subagentId: `7c1f4a2b-${String(index).padStart(4, "0")}-4d5e-8f90-abcdef123456`,
    displayName: `子代理${index + 1}`,
    nativeConversationId: 500000 + index,
    resolvedModel: "anthropic/claude-sonnet-4",
    modelSource: "role-map" as const,
    modelRole: "fast",
    body: `Model source: role-map:fast\n\n${"报告正文段落。".repeat(1500)}`,
  }));
  const text = assembleSubagentResult(many, { header: "200 个子代理已完成", taskId: undefined });
  // 修前实测 66,503B：索引 25,791B + 200 份标题与空段落，越顶 15,303B。
  assert.ok(bytes(text) <= OUTER_TOOL_RESULT_BYTES_CAP, `200 路总字节必须 ≤ 外层上限（实际 ${bytes(text)}）`);
  assert.ok(bytes(text) <= SUBAGENT_RESULT_TOTAL_BUDGET, `200 路总字节必须 ≤ 回执预算（实际 ${bytes(text)}）`);
  for (let index = 1; index <= 200; index += 1) {
    assert.ok(text.includes(`| ${index} | worker |`), `第 ${index} 份必须留在索引表里`);
  }
  assert.ok(!text.includes("正文超出本次回执预算"), "紧凑回执不得再堆 200 份空段落");
  assert.match(text, /共 200 份回执/, "说明行要交代总数");
  assert.ok(!text.includes("### [worker]"), "预算耗尽时不展开逐份标题（它们只占字节）");
  ok("200 路 → 只回索引与说明，总字节不越上限且 200 份身份全在");
}

// ---------- 8. 多字节截断：不切代理对 ----------
{
  const loneSurrogate = (text: string): boolean => {
    for (let index = 0; index < text.length; index += 1) {
      const code = text.charCodeAt(index);
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : -1;
      const isHigh = code >= 0xd800 && code <= 0xdbff;
      const isLow = code >= 0xdc00 && code <= 0xdfff;
      if (isHigh && next >= 0xdc00 && next <= 0xdfff) { index += 1; continue; }
      if (isHigh || isLow) return true;
    }
    return false;
  };
  const bodyOf = (text: string): string => {
    const at = text.indexOf("\n\n[Output truncated");
    return at < 0 ? text : text.slice(0, at);
  };

  // 旧实现是逐码元回退：cap 越小越容易正好切在一个 emoji 的中间。
  const emoji = "😀".repeat(20000);
  let broken = 0;
  for (let cap = 4; cap <= 400; cap += 1) {
    if (loneSurrogate(bodyOf(truncateParallelOutput(emoji, cap, [])))) broken += 1;
  }
  assert.equal(broken, 0, `任何 cap 都不得切出孤立代理对（仍坏 ${broken} 个）`);
  ok("emoji 正文在任意 cap 下都不会切出孤立代理对");

  // 中文长文本：二分定位，且仍不超 cap。
  const cjk = "中文正文段落".repeat(30000);
  const started = Date.now();
  const out = truncateParallelOutput(cjk, 40960, []);
  const elapsedMs = Date.now() - started;
  const body = bodyOf(out);
  assert.ok(bytes(body) <= 40960, `正文必须 ≤ cap（实际 ${bytes(body)}）`);
  assert.ok(body.length > 0);
  assert.ok(!loneSurrogate(body));
  assert.ok(elapsedMs < 1000, `540KB 中文截断应在毫秒级（实际 ${elapsedMs}ms）`);
  ok(`中文正文按字节切准且不拖慢（${elapsedMs}ms）`);

  // 短于 cap 的内容原样返回，不加任何通知。
  assert.equal(truncateParallelOutput("短文本", 40960, []), "短文本");
  ok("未超 cap 时原样返回");
}

// ---------- 9. 单任务证据行不伪造来源 ----------
const baseResult = {
  agent: "worker", agentSource: "user", task: "t", subagentId: "sub-1", status: "completed", exitCode: 0,
  messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }], stderr: "",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
} as unknown as SingleResult;
assert.ok(!getResultOutput(baseResult).includes("Model source"), "没有 modelSource 时不输出来源行");
const withSource = { ...baseResult, resolvedModel: "native/effort", modelSource: "role-map", modelRole: "fast" } as SingleResult;
assert.match(getResultOutput(withSource), /Model source: role-map:fast/);
const withoutRole = { ...baseResult, resolvedModel: "native/plain", modelSource: "default" } as SingleResult;
assert.match(getResultOutput(withoutRole), /Model source: default$/m);
ok("证据行按 modelSource 如实标注来源");

console.log(`\nsubagent-parallel-limits: ${passed} checks PASS`);
