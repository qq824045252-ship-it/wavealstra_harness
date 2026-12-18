/**
 * 溢写临时文件的权限与保留期（Batch 2.2 的守卫）。
 *
 * 修前：`mkdirSync(dir, { recursive: true })` + `writeFileSync(path, text, "utf8")` 都没有 mode，
 * 多用户机器上 `/tmp/mybuddy-subagent-output/<taskId>/` 的子代理报告原文按默认 umask 落成 0644；
 * 而且没有任何清理，长跑进程会把临时目录堆成垃圾场（`<taskId>` 目录本身永不回收）。
 *
 * 断言：目录 0700 / 文件 0600（含「旧文件已存在」时的收紧）、文件级与目录级 TTL、
 * 当前任务目录不被误删、无 taskId 不落盘、不可写时静默降级。
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SUBAGENT_OVERFLOW_TTL_MS, defaultOverflowWriter } from "../src/main/capabilities/subagent/result-text";

let passed = 0;
const ok = (label: string): void => { passed += 1; console.log(`  ✓ ${label}`); };
const DAY = 24 * 60 * 60 * 1000;
// Windows 上没有 POSIX 权限位；权限断言只在类 Unix 上做。
const posix = process.platform !== "win32";
const age = (path: string, ms: number): void => {
  const at = (Date.now() - ms) / 1000;
  utimesSync(path, at, at);
};

const scratch = mkdtempSync(join(tmpdir(), "subagent-overflow-"));
try {
  const base = join(scratch, "mybuddy-subagent-output");
  const now = (): number => Date.now();

  // ---------- 1. 目录与文件权限 ----------
  const write = defaultOverflowWriter("task-perm", { baseDir: base, now });
  assert.ok(write, "有 taskId 时必须返回写入器");
  const filePath = write!("01-worker-sub-1.md", "完整正文");
  assert.ok(filePath, "写入必须返回可回查路径");
  assert.equal(readFileSync(filePath!, "utf8"), "完整正文");
  if (posix) {
    assert.equal(statSync(base).mode & 0o777, 0o700, "基目录必须是 0700");
    assert.equal(statSync(join(base, "task-perm")).mode & 0o777, 0o700, "任务目录必须是 0700");
    assert.equal(statSync(filePath!).mode & 0o777, 0o600, "正文文件必须是 0600");
  }
  ok("溢写目录 0700、正文文件 0600");

  // ---------- 2. 已存在的宽松权限文件必须被收紧 ----------
  const legacyDir = join(base, "task-legacy");
  const legacyPath = join(legacyDir, "01-worker-sub-1.md");
  mkdirSync(legacyDir, { recursive: true, mode: 0o755 });
  writeFileSync(legacyPath, "旧内容");
  if (posix) chmodSync(legacyPath, 0o644);
  const rewrite = defaultOverflowWriter("task-legacy", { baseDir: base, now })!;
  assert.ok(rewrite("01-worker-sub-1.md", "新内容"), "重写必须成功");
  assert.equal(readFileSync(legacyPath, "utf8"), "新内容", "重跑覆盖同一份文件");
  if (posix) {
    assert.equal(statSync(legacyPath).mode & 0o777, 0o600, "mode 只在创建时生效，旧文件的 0644 必须被收紧到 0600");
    assert.equal(statSync(legacyDir).mode & 0o777, 0o700, "旧目录的 0755 必须被收紧到 0700");
  }
  ok("旧版 0644/0755 的残留被收紧（mode 只对新建生效，所以先删再写 + chmod）");

  // ---------- 3. 文件级 TTL ----------
  const ttlDir = join(base, "task-ttl");
  mkdirSync(ttlDir, { recursive: true });
  const staleFile = join(ttlDir, "00-stale.md");
  const freshFile = join(ttlDir, "01-fresh.md");
  writeFileSync(staleFile, "过期正文");
  writeFileSync(freshFile, "新任正文");
  age(staleFile, 2 * DAY);
  const ttlWrite = defaultOverflowWriter("task-ttl", { baseDir: base, now })!;
  assert.ok(ttlWrite("02-new.md", "新增正文"));
  assert.equal(existsSync(staleFile), false, "超过 24h 的文件必须被清掉");
  assert.equal(existsSync(freshFile), true, "未过期的文件必须保留");
  assert.equal(existsSync(join(ttlDir, "02-new.md")), true);
  ok("文件级 TTL：超过 24h 的清掉，未过期的保留");

  // ---------- 4. 目录级 TTL（旧实现只清文件，任务目录无限堆积） ----------
  const oldTaskDir = join(base, "task-old");
  mkdirSync(oldTaskDir, { recursive: true });
  writeFileSync(join(oldTaskDir, "01-a.md"), "很久以前");
  age(join(oldTaskDir, "01-a.md"), 3 * DAY);
  age(oldTaskDir, 3 * DAY);
  const dirWrite = defaultOverflowWriter("task-current", { baseDir: base, now })!;
  assert.ok(dirWrite("01-a.md", "当前任务"));
  assert.equal(existsSync(oldTaskDir), false, "过期任务目录必须整目录回收");
  assert.equal(existsSync(join(base, "task-current")), true, "当前任务目录不得被误删");
  assert.equal(existsSync(join(base, "task-perm")), true, "尚未过期的任务目录必须保留");
  ok("目录级 TTL：过期任务目录整目录回收，当前目录与未过期目录保留");

  // ---------- 5. 无 taskId / 不可写时静默降级 ----------
  assert.equal(defaultOverflowWriter(undefined), undefined, "无 taskId 时不得落盘");
  assert.equal(defaultOverflowWriter(""), undefined);
  const readonlyBase = join(scratch, "readonly");
  mkdirSync(readonlyBase, { recursive: true });
  const readonlyDir = join(readonlyBase, "task-ro");
  mkdirSync(readonlyDir, { recursive: true });
  if (posix) chmodSync(readonlyDir, 0o500);
  const roWrite = defaultOverflowWriter("task-ro", { baseDir: readonlyBase, now });
  const roResult = roWrite!("01-a.md", "写不进去");
  if (posix) assert.equal(roResult, undefined, "不可写时必须返回 undefined 而不是抛错");
  if (posix) chmodSync(readonlyDir, 0o700);
  ok("无 taskId 不落盘；不可写时静默降级（回执改走 conv 提示）");

  // ---------- 6. 任务 id 归一化，不逃出基目录 ----------
  const traversal = defaultOverflowWriter("../../etc/passwd", { baseDir: base, now })!;
  const traversalPath = traversal("01-a.md", "x");
  assert.ok(traversalPath, "非法 id 也要有个安全落点");
  assert.ok(!traversalPath!.includes("etc/passwd"), `非法 taskId 必须被归一化（收到 ${traversalPath}）`);
  assert.equal(readdirSync(base).some(entry => entry.includes("..")), false, "不得在基目录里造出 ../ 名字");
  ok("taskId 里的路径分隔符被归一化");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\nsubagent-overflow-writer: ${passed} checks PASS (ttl=${SUBAGENT_OVERFLOW_TTL_MS / DAY}d)`);
