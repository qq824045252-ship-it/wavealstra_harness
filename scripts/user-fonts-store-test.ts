/**
 * UserFontsStore 系统字体枚举缓存的运行时回归测试。
 *
 * 背景：Windows 上系统字体枚举要起 PowerShell（约 600ms）。旧实现是同步 spawn，
 * 打开终端面板/字体设置页会把主线程按住；而且失败（返回空）时没有负缓存，
 * 每次打开都重新 spawn。修复后必须满足：
 *  - 异步：返回 Promise，不阻塞调用方；
 *  - 成功结果只枚举一次；
 *  - 空结果/异常按 TTL 负缓存，过期后才重试；
 *  - 并发调用共享同一轮枚举（不多开子进程）。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "mybuddy-user-fonts-"));
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.MYBUDDY_HOME = home;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const results: string[] = [];
async function test(name: string, run: () => Promise<void>): Promise<void> {
  await run();
  results.push(name);
  console.log("PASS " + name);
}

try {
  const { UserFontsStore } = await import("../src/main/UserFontsStore");

  await test("返回 Promise 而不是同步数组（不阻塞主线程）", async () => {
    let enumerations = 0;
    const store = new UserFontsStore({
      enumerateSystemFonts: async () => {
        enumerations += 1;
        return ["Arial"];
      },
    });
    const pending = store.listSystemFonts();
    assert.equal(typeof pending?.then, "function", "listSystemFonts 必须返回 Promise");
    assert.deepEqual(await pending, ["Arial"]);
    assert.equal(enumerations, 1);
  });

  await test("成功结果只枚举一次（重复打开面板不重复 spawn）", async () => {
    let enumerations = 0;
    const store = new UserFontsStore({
      enumerateSystemFonts: async () => {
        enumerations += 1;
        return ["Arial", "Segoe UI"];
      },
    });
    const first = await store.listSystemFonts();
    const second = await store.listSystemFonts();
    assert.deepEqual(first, ["Arial", "Segoe UI"]);
    assert.deepEqual(second, first);
    assert.equal(enumerations, 1, "第二次调用必须命中缓存");
    assert.notEqual(first, second, "每次返回独立数组，调用方改写不能污染缓存");
    first.push("Polluted");
    assert.deepEqual(await store.listSystemFonts(), ["Arial", "Segoe UI"]);
  });

  await test("空结果负缓存：TTL 内不重试，过期后重试", async () => {
    let enumerations = 0;
    const store = new UserFontsStore({
      missTtlMs: 40,
      enumerateSystemFonts: async () => {
        enumerations += 1;
        return [];
      },
    });
    assert.deepEqual(await store.listSystemFonts(), []);
    assert.deepEqual(await store.listSystemFonts(), []);
    assert.equal(enumerations, 1, "负缓存期内不应重新枚举");
    await sleep(60);
    assert.deepEqual(await store.listSystemFonts(), []);
    assert.equal(enumerations, 2, "负缓存过期后必须重试");
  });

  await test("负缓存过期后枚举成功则立刻改用真实结果", async () => {
    let enumerations = 0;
    const store = new UserFontsStore({
      missTtlMs: 30,
      enumerateSystemFonts: async () => {
        enumerations += 1;
        return enumerations === 1 ? [] : ["Inter"];
      },
    });
    assert.deepEqual(await store.listSystemFonts(), []);
    await sleep(50);
    assert.deepEqual(await store.listSystemFonts(), ["Inter"]);
    assert.deepEqual(await store.listSystemFonts(), ["Inter"]);
    assert.equal(enumerations, 2, "成功结果应代替负缓存驻留");
  });

  await test("并发调用共享同一轮枚举", async () => {
    let enumerations = 0;
    const store = new UserFontsStore({
      enumerateSystemFonts: async () => {
        enumerations += 1;
        await sleep(25);
        return ["Noto Sans"];
      },
    });
    const [a, b, c] = await Promise.all([
      store.listSystemFonts(),
      store.listSystemFonts(),
      store.listSystemFonts(),
    ]);
    assert.deepEqual(a, ["Noto Sans"]);
    assert.deepEqual(b, a);
    assert.deepEqual(c, a);
    assert.equal(enumerations, 1, "并发调用只能 spawn 一轮");
  });

  await test("枚举抛错时返回空列表且不冒泡", async () => {
    let enumerations = 0;
    const store = new UserFontsStore({
      missTtlMs: 40,
      enumerateSystemFonts: async () => {
        enumerations += 1;
        throw new Error("powershell unavailable");
      },
    });
    assert.deepEqual(await store.listSystemFonts(), [], "失败应降级为空列表");
    assert.deepEqual(await store.listSystemFonts(), [], "失败也要负缓存，避免反复 spawn");
    assert.equal(enumerations, 1);
    await sleep(60);
    assert.deepEqual(await store.listSystemFonts(), []);
    assert.equal(enumerations, 2, "负缓存过期后应允许重试");
  });
} finally {
  rmSync(home, { recursive: true, force: true });
}

console.log(`\n${results.length} 项全部通过`);
