/**
 * dots-protocol-test —— Rust Core 线格式契约的快速门禁。
 *
 * 背景：Dots 动作查询曾把动作名写在 `kind` 上，Core 回 `INVALID_REQUEST` 后被
 * `RuntimeAuditReader` 当成「查无数据」静默 resolve(undefined)，于是「所有动作读取
 * 一起失效」要到实机上才被发现。这里把三件事钉死：
 *
 *  1. `dotsActionDataQuery` 的合成形状（外层 kind=actionData，动作名进 action）；
 *  2. 判别键后面不许再跟裸 `...spread`（否则入参能顶替判别键）；
 *  3. 协议错误必须是可识别的错误类型，而不是 undefined。
 *
 * 不依赖 Rust 二进制、不建库：这是纯契约断言，进 default headless 套件。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  RuntimeAuditProtocolError,
  dotsActionDataQuery,
} from "../src/main/platform/runtime-audit";

// 打包产物在 out/tests/ 下，用仓库根作为工作目录基准。
const repo = process.cwd();
let passed = 0;
const ok = (check: () => unknown, label: string): void => {
  // check 内部用 assert.*：失败会抛，成功返回什么都无所谓。
  try {
    check();
  } catch (error) {
    throw new Error(`断言失败：${label}`, { cause: error });
  }
  passed += 1;
  console.log(`  ✓ ${label}`);
};

// —— 1. 判别键合成 ——
ok(() => {
  assert.deepEqual(
    dotsActionDataQuery({ kind: "taskLinkCount", sourceMessageId: "m-1" }),
    { kind: "actionData", action: "taskLinkCount", sourceMessageId: "m-1" },
  );
}, "动作名进 action，外层 kind 固定 actionData");
ok(() => {
  assert.deepEqual(
    dotsActionDataQuery({ kind: "controlState", taskId: "t-1", action: "ignored" }),
    { taskId: "t-1", action: "controlState", kind: "actionData" },
  );
}, "入参自带 action 不得顶替动作名");
ok(() => {
  assert.deepEqual(
    dotsActionDataQuery({ kind: "summaryStatus", taskId: "t-1", kind2: "x" }),
    { taskId: "t-1", kind2: "x", action: "summaryStatus", kind: "actionData" },
  );
}, "多余字段原样透传");
ok(() => {
  assert.throws(() => dotsActionDataQuery({ kind: "  " }), /缺少动作名/);
}, "空动作名必须立刻失败");

// —— 2. 判别键后禁止裸展开（静态棘轮） ——
const readerSource = readFileSync(join(repo, "src/main/platform/runtime-audit.ts"), "utf8");
const risky = [...readerSource.matchAll(/\{\s*(?:kind|op|action)\s*:\s*"[^"]*"\s*,\s*\.\.\./g)];
ok(() => assert.equal(risky.length, 0), `判别键后不得跟裸展开（当前 ${risky.length} 处）`);

// —— 3. 协议错误是错误，不是 undefined ——
const protocol = new RuntimeAuditProtocolError("req-1", "readDotsDelegationData", "INVALID_REQUEST");
ok(() => assert.equal(protocol.code, "RUNTIME_PROTOCOL_ERROR"), "协议错误有稳定 code");
ok(() => assert.ok(protocol instanceof RuntimeAuditProtocolError), "协议错误可被 instanceof 分流");
ok(() => assert.match(protocol.message, /重试不会成功/), "协议错误文案说明重试无用（避免用户反复点）");
ok(() => assert.equal(protocol.operation, "readDotsDelegationData"), "协议错误带出 operation，日志可直接定位");

console.log(`dots-protocol: passed=${passed}`);
