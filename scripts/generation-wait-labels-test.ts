/**
 * generation-wait-labels —— 「等待」时长只能算本进程观察到的那一段。
 *
 * 现场：重启后界面显示「等待 52m 55s」，可这一轮在新进程里才开始几十秒。
 * 复原出来的回复带着上一个进程写的 `startedAt`/`updatedAt`，直接做
 * `now - startedAt` 就把「重启前已经过去的时间」记成了「这一轮等了多久」。
 *
 * 这条用例把边界钉住：早于本进程开始观察的时间戳一律视为未知——只显示状态，
 * 不显示时长。
 */
import assert from "node:assert/strict";
import { generationSpeedView, type GenerationSpeedInput } from "../src/renderer/src/lib/generationSpeed";

let passed = 0;
const ok = (label: string, check: () => void): void => {
  try { check(); } catch (error) { throw new Error(`断言失败：${label}`, { cause: error }); }
  passed += 1;
  console.log(`  ✓ ${label}`);
};

const NOW = 1_800_000_000_000;
const OBSERVING_SINCE = NOW - 60_000; // 本进程 60 秒前开始观察

const stats = (over: Partial<NonNullable<GenerationSpeedInput["stats"]>>) => ({
  phase: "waiting" as const, startedAt: NOW - 5_000, updatedAt: NOW - 5_000,
  tps: null, estimated: false, outputTokens: null, ttftMs: null, ...over,
});

// 1) 本进程内的新请求：正常显示等了多少。
const fresh: GenerationSpeedInput = { stats: stats({}), streaming: true, createdAt: NOW - 5_000, approval: false };
ok("本进程内发出的请求显示等待时长",
  () => assert.equal(generationSpeedView(fresh, NOW, OBSERVING_SINCE)?.label, "等待 5.0s"));

// 2) 复原出来的回复：startedAt 早于本进程启动 → 不能说「等了 52 分钟」。
const restored: GenerationSpeedInput = {
  stats: stats({ startedAt: NOW - 3_175_000, updatedAt: NOW - 3_175_000 }),
  streaming: true, createdAt: NOW - 3_175_000, approval: false,
};
ok("重启前后的请求不再伪造「等待 52m」",
  () => assert.equal(generationSpeedView(restored, NOW, OBSERVING_SINCE)?.label, "等待输出"));

// 3) 生成中但没有本进程内的更新：不报「等待输出 52m」，也不报速度。
const restoredGenerating: GenerationSpeedInput = {
  stats: stats({ phase: "generating", updatedAt: NOW - 3_175_000 }),
  streaming: true, createdAt: NOW - 3_175_000, approval: false,
};
const generatingView = generationSpeedView(restoredGenerating, NOW, OBSERVING_SINCE);
ok("复原的生成中状态不报停顿时长", () => assert.equal(generatingView?.label, "正在生成"));
ok("复原的生成中状态说明没有本进程观测",
  () => assert.match(generatingView?.detail ?? "", /历史快照/));

// 4) 本进程内真的卡住：仍然要说清楚停了多久（这是有用的信息）。
const liveStall: GenerationSpeedInput = {
  stats: stats({ phase: "generating", updatedAt: NOW - 8_000 }), streaming: true, createdAt: NOW - 20_000, approval: false,
};
ok("本进程内的停顿仍显示时长",
  () => assert.equal(generationSpeedView(liveStall, NOW, OBSERVING_SINCE)?.label, "等待输出 8.0s"));

// 5) 新请求还没到首个增量：用 createdAt 兜底也有意义（它就是本进程发的）。
const noStats: GenerationSpeedInput = { streaming: true, createdAt: NOW - 2_000, approval: false };
ok("没有 stats 的新请求按消息创建时间计时",
  () => assert.equal(generationSpeedView(noStats, NOW, OBSERVING_SINCE)?.label, "等待 2.0s"));

// 6) 时间戳未知：绝不按 0 算（会得到 epoch 至今）。
const unknown: GenerationSpeedInput = { stats: stats({ startedAt: 0, updatedAt: 0 }), streaming: true, approval: false };
ok("时间戳未知时只说状态",
  () => assert.equal(generationSpeedView(unknown, NOW, OBSERVING_SINCE)?.label, "等待输出"));

// 7) 已结束的回复仍走结算文案，不受本规则影响。
const settled: GenerationSpeedInput = {
  stats: stats({ phase: "complete", tps: 42.5, outputTokens: 120 }), streaming: false, createdAt: NOW - 9_000, approval: false,
};
ok("已结束的回复显示平均速度",
  () => assert.equal(generationSpeedView(settled, NOW, OBSERVING_SINCE)?.label, "平均 42.5 tok/s"));

console.log(`generation-wait-labels: passed=${passed}`);
