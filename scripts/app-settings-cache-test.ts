/**
 * AppSettingsStore 快照缓存的运行时回归测试。
 *
 * 背景：主进程每秒会调用 read() 上百次（压缩策略、记忆门控、Dots 偏好都是同步 getter）。
 * 旧实现每次 read() 都做 mkdir + readFileSync + JSON.parse + SettingsManager 建锁读，
 * 结果主线程长期压在同步磁盘 I/O 上，界面整体发卡。修复后必须同时满足：
 *  - 同一份文件（mtime,size 未变）只解析一次；
 *  - 文件真变了（含外部改写）立即重读，运行中改设置仍然即时生效；
 *  - write() 之后立刻生效，不受同一毫秒内 (mtime,size) 相同的影响；
 *  - 每次返回独立的顶层对象，调用方写返回值不能污染缓存。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "mybuddy-settings-cache-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.MYBUDDY_HOME = home;

const results: string[] = [];
async function test(name: string, run: () => Promise<void> | void): Promise<void> {
  await run();
  results.push(name);
  console.log("PASS " + name);
}

try {
  // 必须在 home 指向临时目录之后再加载 store（路径在调用时解析，但保持顺序更明确）。
  const { AppSettingsStore } = await import("../src/main/AppSettingsStore");

  const dir = join(home, ".mybuddy");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "settings.json");
  const store = new AppSettingsStore();
  // 用整秒时间戳钉住 mtime，避免 utimesSync 把亚毫秒部分取整导致 stamp 自己变化。
  const pinned = new Date(Math.floor(Date.now() / 1000) * 1000);

  await test("首次读取按文件内容生效（非默认值）", () => {
    writeFileSync(file, `${JSON.stringify({ language: "en-US", permissionMode: "plan" }, null, 2)}\n`);
    utimesSync(file, pinned, pinned);
    const settings = store.read();
    assert.equal(settings.language, "en-US");
    assert.equal(settings.permissionMode, "plan");
  });

  await test("(mtime,size) 未变时不重读文件：同尺寸改写仍返回缓存值", () => {
    const before = statSync(file);
    assert.equal(store.read().language, "en-US");
    writeFileSync(file, "x".repeat(before.size));
    utimesSync(file, pinned, pinned);
    const after = statSync(file);
    assert.equal(after.size, before.size, "测试前提：改写后尺寸一致");
    assert.equal(after.mtimeMs, before.mtimeMs, "测试前提：改写后 mtime 一致");
    assert.equal(store.read().language, "en-US", "文件未变就不应重新解析（命中快照）");
  });

  await test("mtime 变化后重新解析：损坏 JSON 回退默认值且不抛错", () => {
    utimesSync(file, new Date(pinned.getTime() + 5_000), new Date(pinned.getTime() + 5_000));
    const settings = store.read();
    assert.equal(settings.language, "zh-CN", "损坏文件应回退默认语言");
  });

  await test("文件恢复正常后重读拿到新内容", () => {
    writeFileSync(file, `${JSON.stringify({ language: "fr-FR" }, null, 2)}\n`);
    const next = new Date(pinned.getTime() + 10_000);
    utimesSync(file, next, next);
    assert.equal(store.read().language, "fr-FR");
  });

  await test("write() 之后立刻生效（不依赖 mtime 变化）", () => {
    const written = store.write({ language: "ja-JP" });
    assert.equal(written.language, "ja-JP");
    // 原子写会留下亚毫秒 mtime；钉成整秒，供后续「同 stamp 不重读」断言使用。
    const pinnedWrite = new Date(Math.floor(Date.now() / 1000) * 1000 + 20_000);
    utimesSync(file, pinnedWrite, pinnedWrite);
    assert.equal(store.read().language, "ja-JP");
  });

  await test("每次返回独立的顶层对象：改写返回值不污染缓存", () => {
    const first = store.read();
    const second = store.read();
    assert.notEqual(first, second, "两次 read 不能返回同一个对象");
    first.language = "corrupted-by-caller";
    assert.equal(store.read().language, "ja-JP", "调用方改写返回值不能影响后续读取");
  });

  await test("多个 store 实例共享同一份快照（不会各自重复读盘）", () => {
    const before = statSync(file);
    const other = new AppSettingsStore();
    writeFileSync(file, "z".repeat(before.size));
    utimesSync(file, before.atime, before.mtime);
    assert.equal(statSync(file).mtimeMs, before.mtimeMs, "测试前提：改写后 mtime 一致");
    assert.equal(other.read().language, "ja-JP", "同进程内应复用快照");
  });
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log(`\n${results.length} 项全部通过`);
