/**
 * #24 日志哨兵：增量尾读、截断重读、冷却合并、自检不推进偏移。
 * 用临时日志文件，不碰真实日志。
 */
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LogWatchResident } from "../src/main/dots/residents/LogWatchResident";
import { normalizeDotsLogWatch } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const root = await mkdtemp(join(tmpdir(), "dots-log-"));
const logPath = join(root, "app.log");
const settings = normalizeDotsLogWatch({ enabled: true, checkMinutes: 1,
  files: [{ id: "app", name: "app.log", path: logPath, pattern: "ERROR|FATAL", cooldownMinutes: 10 }] });
const clock = { now: Date.parse("2026-12-05T12:00:00Z") };
const resident = () => new LogWatchResident({ settings: () => settings, now: () => clock.now });

try {
  await writeFile(logPath, "INFO boot ok\nINFO ready\n");
  const notices: Array<{ key: string; title: string; body: string }> = [];
  const cycle = resident();
  await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
  check("没有异常行时不推送", notices.length === 0);

  await appendFile(logPath, "ERROR connect refused\n");
  await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
  check("追加异常行后推送一次", notices.length === 1 && notices[0]!.body.includes("connect refused"));

  await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
  check("已读内容不重复推送", notices.length === 1);

  const selfTest = await resident().selfTest({ targetId: "app" });
  check("自检报告命中行数", selfTest.status === "pass" && selfTest.checks.some(item => item.detail.includes("命中 1 行")));
  check("自检声明没有推进偏移", selfTest.checks.some(item => item.name === "只读" && item.ok));

  clock.now += 11 * 60_000;
  await appendFile(logPath, "FATAL database locked\n");
  await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
  check("冷却窗口过后新的命中会再推送", notices.length === 2 && notices[1]!.body.includes("database locked"));

  clock.now += 11 * 60_000;
  await writeFile(logPath, "ERROR restarted\n");
  await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
  check("文件被截断后从头重读", notices.length === 3 && notices[2]!.body.includes("restarted"));

  const missing = new LogWatchResident({ settings: () => ({ ...settings,
    files: [{ ...settings.files[0]!, path: join(root, "nope.log") }] }) });
  const failed = await missing.selfTest({ targetId: "app" });
  check("文件不存在 → warn 并说明", failed.status === "warn" && failed.checks.some(item => !item.ok));

  const disabled = new LogWatchResident({ settings: () => ({ ...settings, enabled: false }) });
  await disabled.runCycle(new AbortController().signal, () => { throw new Error("关闭时不应投递"); });
  check("能力关闭时不读取也不投递", (await disabled.selfTest({})).status === "fail");
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`\ndots-resident-log-watch: ${passed} checks PASS`);
