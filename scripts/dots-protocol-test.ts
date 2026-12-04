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

// —— 4. DotsActions.ts 全部 readActionData 调用与 Rust ActionQuery 字段对齐（防止 null/缺字段漂移） ——
const snakeToCamel = (name: string): string => name.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
const rustSource = readFileSync(join(repo, "native/runtime-audit/src/dots_delegation_data.rs"), "utf8");
const actionEnumMatch = rustSource.match(/pub enum ActionQuery\s*\{([\s\S]*?)\n\}/);
ok(() => assert.ok(actionEnumMatch, "找到 Rust ActionQuery 定义"), "找到 Rust ActionQuery 定义");

type RustField = { camel: string; optional: boolean; defaulted: boolean };
const rustVariants = new Map<string, Map<string, RustField>>();
{
  const body = actionEnumMatch![1].replace(/\/\/[^\n]*/g, "");
  let index = 0;
  while (index < body.length) {
    const head = body.slice(index).match(/^\s*([A-Z][A-Za-z0-9]*)\s*(\{|,)/);
    if (!head) {
      index += 1;
      continue;
    }
    const variantName = head[1][0].toLowerCase() + head[1].slice(1);
    index += head[0].length;
    const fields = new Map<string, RustField>();
    if (head[2] === "{") {
      const end = body.indexOf("}", index);
      const rawFields = body.slice(index, end);
      index = end + 1;
      for (const fieldMatch of rawFields.matchAll(/(#\[serde\(default\)\]\s*)?([a-z_][a-z0-9_]*)\s*:\s*([^,}]+)/g)) {
        const defaulted = Boolean(fieldMatch[1]);
        const camel = snakeToCamel(fieldMatch[2]);
        const typeText = fieldMatch[3].trim();
        const optional = typeText.startsWith("Option<");
        fields.set(camel, { camel, optional, defaulted });
      }
    }
    rustVariants.set(variantName, fields);
  }
}

const actionsSource = readFileSync(join(repo, "src/main/dots/DotsActions.ts"), "utf8");
const callSites: Array<{ line: number; action: string; body: string }> = [];
for (const match of actionsSource.matchAll(/readActionData(?:<[\s\S]*?>)?\s*\(\s*\{([\s\S]*?)\}\s*,/g)) {
  const objectBody = match[1];
  const kindMatch = objectBody.match(/\bkind\s*:\s*"([^"]+)"/);
  if (!kindMatch) continue;
  const line = actionsSource.slice(0, match.index ?? 0).split("\n").length;
  callSites.push({ line, action: kindMatch[1], body: objectBody });
}

ok(() => {
  assert.ok(callSites.length >= 25, `预期至少 25 处 readActionData 调用，实际 ${callSites.length}`);
  const issues: string[] = [];
  for (const site of callSites) {
    const rustFields = rustVariants.get(site.action);
    if (!rustFields) {
      issues.push(`DotsActions.ts:${site.line} action="${site.action}" 在 Rust ActionQuery 中不存在`);
      continue;
    }
    const sent = new Map<string, boolean>();
    for (const part of site.body.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const kv = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([\s\S]+)$/);
      if (kv) {
        const key = kv[1];
        if (key === "kind") continue;
        const nullable = /\bnull\b/.test(kv[2]);
        sent.set(key, nullable);
      } else {
        const shorthand = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)$/);
        if (shorthand && shorthand[1] !== "kind") sent.set(shorthand[1], false);
      }
    }
    for (const [camel, meta] of rustFields) {
      if (!sent.has(camel) && !meta.optional && !meta.defaulted) {
        issues.push(`DotsActions.ts:${site.line} action="${site.action}" 缺少 Rust 必填字段 "${camel}"`);
      }
      if (sent.get(camel) === true && !meta.optional) {
        issues.push(`DotsActions.ts:${site.line} action="${site.action}" 可能传 null 给 Rust 非 Option 字段 "${camel}"`);
      }
    }
  }
  assert.deepEqual(issues, []);
}, `全部 ${callSites.length} 处 readActionData 调用与 Rust ActionQuery 必填/可空契约一致`);

console.log(`dots-protocol: passed=${passed}`);
