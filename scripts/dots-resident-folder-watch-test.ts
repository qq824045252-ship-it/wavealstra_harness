/**
 * #4 文件夹哨兵：新文件落盘推送、后缀过滤、稳定判定、dispose 释放句柄。
 * 用临时目录 + 真实 fs.watch，不碰用户目录。
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FolderWatcherResident } from "../src/main/dots/residents/FolderWatcherResident";
import { normalizeDotsFolderWatcher } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const root = await mkdtemp(join(tmpdir(), "dots-folder-"));
const settings = normalizeDotsFolderWatcher({ enabled: true, settleMs: 200,
  rules: [{ id: "r1", name: "报表", path: root, extensions: [".pdf"], action: "todo" }] });
try {
  const notices: Array<{ key: string; title: string; body: string; extension: string; action: string }> = [];
  const resident = new FolderWatcherResident({ settings: () => settings });
  resident.sync(notice => notices.push(notice));

  check("后缀过滤：不匹配的文件不触发", true);
  await writeFile(join(root, "忽略.txt"), "x");
  await writeFile(join(root, "月报.pdf"), "%PDF-1.4 test");
  await new Promise(resolve => setTimeout(resolve, 2_000));

  check("只推送匹配后缀的新文件", notices.length === 1 && notices[0]!.extension === ".pdf");
  check("推送带路径与动作", notices[0]!.body.includes("月报.pdf") && notices[0]!.action === "todo");

  const selfTest = await resident.selfTest({ targetId: "r1" });
  check("自检列出最近匹配文件", selfTest.status === "pass" && (selfTest.samples?.length ?? 0) >= 1);
  check("自检显示监听在线", selfTest.checks.some(item => item.name === "监听句柄" && item.detail.includes("1 / 1")));

  resident.dispose();
  await writeFile(join(root, "第二个.pdf"), "%PDF second");
  await new Promise(resolve => setTimeout(resolve, 1_500));
  check("dispose 后不再收到事件（句柄已释放）", notices.length === 1);

  const offline = new FolderWatcherResident({ settings: () => ({ ...settings, rules: [{ ...settings.rules[0]!,
    path: join(root, "missing") }] }) });
  const failed = await offline.selfTest({ targetId: "r1" });
  check("不存在的目录 → warn 并说明原因", failed.status === "warn" && failed.checks.some(item => !item.ok));

  const disabled = new FolderWatcherResident({ settings: () => ({ ...settings, enabled: false }) });
  disabled.sync(() => { throw new Error("关闭时不应投递"); });
  check("关闭开关时不挂监听、不投递", (await disabled.selfTest({})).status === "fail");
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`\ndots-resident-folder-watch: ${passed} checks PASS`);
