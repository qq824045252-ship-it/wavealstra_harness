/**
 * 命令静默超时（shell inactivity）的运行时回归测试。
 *
 * 覆盖：数字策略（默认/关闭/钳制）、旧文案与识别（DurableToolPolicy 依赖）、看门狗本身
 * （静默中止 / 有输出续期 / 关闭后不布置 deadline），以及 AppSettingsStore 的往返持久化。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  DEFAULT_SHELL_INACTIVITY_MS,
  MAX_SHELL_INACTIVITY_MS,
  MIN_SHELL_INACTIVITY_MS,
  normalizeShellInactivityMs,
  shellInactivityMsToSeconds,
  shellInactivitySecondsToMs,
} from "../src/shared/shell-inactivity";
import {
  BASH_INACTIVITY_MESSAGE,
  BashInactivityError,
  bashInactivityMessage,
  isBashInactivityMessage,
  runBashWithInactivityTimeout,
} from "../src/main/platform/bash-inactivity";
import { AppSettingsStore } from "../src/main/AppSettingsStore";

let passed = 0;
async function check(name: string, body: () => void | Promise<void>): Promise<void> {
  await body();
  passed += 1;
  console.log(`PASS ${name}`);
}

await check("default stays 120s, 0 means off, other values clamp", () => {
  assert.equal(DEFAULT_SHELL_INACTIVITY_MS, 120_000);
  for (const missing of [undefined, null, "300", Number.NaN, Number.POSITIVE_INFINITY, {}]) {
    assert.equal(normalizeShellInactivityMs(missing), DEFAULT_SHELL_INACTIVITY_MS, `missing/invalid ${String(missing)}`);
  }
  assert.equal(normalizeShellInactivityMs(0), 0, "0 是显式关闭，必须原样保留");
  assert.equal(normalizeShellInactivityMs(-5), MIN_SHELL_INACTIVITY_MS);
  assert.equal(normalizeShellInactivityMs(1), MIN_SHELL_INACTIVITY_MS);
  assert.equal(normalizeShellInactivityMs(99_999_999), MAX_SHELL_INACTIVITY_MS);
  assert.equal(normalizeShellInactivityMs(59_999.6), 60_000);
  assert.equal(shellInactivitySecondsToMs(300), 300_000);
  assert.equal(shellInactivityMsToSeconds(300_000), 300);
  assert.equal(shellInactivitySecondsToMs(0), 0);
});

await check("legacy wording survives and recognition is duration-agnostic", () => {
  assert.equal(BASH_INACTIVITY_MESSAGE, "Bash produced no stdout or stderr for 120 seconds");
  assert.equal(bashInactivityMessage(DEFAULT_SHELL_INACTIVITY_MS), BASH_INACTIVITY_MESSAGE);
  assert.equal(new BashInactivityError().message, BASH_INACTIVITY_MESSAGE);
  assert.equal(new BashInactivityError(30_000).message, "Bash produced no stdout or stderr for 30 seconds");
  assert.equal(isBashInactivityMessage(BASH_INACTIVITY_MESSAGE), true);
  assert.equal(isBashInactivityMessage(bashInactivityMessage(300_000)), true);
  assert.equal(isBashInactivityMessage("Command timed out after 120 seconds"), false, "Pi 自己的超时是另一条路径");
  assert.equal(isBashInactivityMessage(`${BASH_INACTIVITY_MESSAGE} (tail)`), false);
  assert.equal(isBashInactivityMessage("Bash produced no stdout or stderr"), false);
});

await check("silence aborts, streaming output keeps the deadline alive", async () => {
  const silent = await runBashWithInactivityTimeout(undefined, async () => {
    await delay(400);
    return "late";
  }, 60).then(() => undefined, (error: unknown) => error);
  assert(silent instanceof BashInactivityError, "静默命令必须以 BashInactivityError 中止");
  assert.equal((silent as BashInactivityError).message, bashInactivityMessage(60));

  const streamed = await runBashWithInactivityTimeout(undefined, async (signal, onOutput) => {
    for (let index = 0; index < 6; index += 1) {
      assert.equal(signal.aborted, false);
      onOutput();
      await delay(40);
    }
    return "kept";
  }, 120);
  assert.equal(streamed, "kept", "每次输出都要重新计时，总时长超过窗口也不该中止");
});

await check("zero disables the watchdog and still forwards the caller signal", async () => {
  const slow = await runBashWithInactivityTimeout(undefined, async () => {
    await delay(150);
    return "no deadline";
  }, 0);
  assert.equal(slow, "no deadline");

  const controller = new AbortController();
  const pending = runBashWithInactivityTimeout(controller.signal, async signal => {
    await delay(200);
    return signal.aborted ? "cancelled" : "not cancelled";
  }, 0);
  controller.abort();
  assert.equal(await pending, "cancelled", "关闭看门狗不等于关闭取消");
});

const root = mkdtempSync(join(tmpdir(), "mybuddy-shell-inactivity-"));
const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
try {
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  mkdirSync(join(root, ".mybuddy"), { recursive: true });

  await check("settings default, persist, off and clamp round-trip", () => {
    const store = new AppSettingsStore();
    assert.equal(store.read().shellInactivityMs, DEFAULT_SHELL_INACTIVITY_MS, "全新配置必须保持 120 秒默认值");
    store.write({ shellInactivityMs: 300_000 });
    assert.equal(new AppSettingsStore().read().shellInactivityMs, 300_000, "设置必须落盘");
    store.write({ shellInactivityMs: 0 });
    assert.equal(new AppSettingsStore().read().shellInactivityMs, 0, "0 表示不限制，不能被当成缺失重置成默认");
    store.write({ shellInactivityMs: 250 });
    assert.equal(store.read().shellInactivityMs, MIN_SHELL_INACTIVITY_MS, "过小的值按 10 秒钳制");
  });

  await check("a hand-edited invalid value falls back to the default", () => {
    writeFileSync(join(root, ".mybuddy", "settings.json"), JSON.stringify({ shellInactivityMs: "not-a-number" }));
    assert.equal(new AppSettingsStore().read().shellInactivityMs, DEFAULT_SHELL_INACTIVITY_MS);
  });
} finally {
  process.env.HOME = previous.HOME;
  process.env.USERPROFILE = previous.USERPROFILE;
  rmSync(root, { recursive: true, force: true });
}

console.log(`PASS ${passed} shell inactivity checks`);
