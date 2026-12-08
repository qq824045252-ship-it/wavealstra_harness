import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type Call = [string, Record<string, unknown>];
const workflow = (action: string, args: Record<string, unknown> = {}): Call => ["pstack_workflow", { action, ...args }];
const value = "module.exports = n => n + n;\n";

/**
 * coding Tag 矩阵：只有 potato 挂载 pstack；其余 Tag 不应出现任何 pstack 工具或指令。
 * 剧本不再按 Tag 映射，potato 由 poteto-mode 的 preferredPlaybook 提示、start 时显式点名。
 */
export const tagCases = ["potato", "minimal", "web-html"] as const;

export function seedTagCase(cwd: string) {
  writeFileSync(join(cwd, "value.cjs"), value);
}

// potato 的最短真实剧本：status → start(skill) → read → advance → complete。
const potatoCalls: Call[] = [
  workflow("status"),
  workflow("start", { skill: "principle-prove-it-works" }),
  ["read", { path: "value.cjs" }],
  workflow("advance", { stage: "apply", note: "Read value.cjs and checked the caller." }),
  workflow("complete"),
];
type Item = {type: string; output?: string};
const entries = (body: { input: Item[] }) => body.input.filter(item => item.type === "function_call_output").map(item => {
  try { return JSON.parse(item.output!); } catch { return item.output; }
});
const rounds = new Map<string, number>();
export function tagFixtureReply(id: string, body: {model: string; input: Item[]}): {call?: Call; answer: string} {
  const answer = "TAG_CASE_FINISHED";
  if (id !== "potato") return { answer };
  if (entries(body).some(value => value?.phase === "complete")) return { answer };
  const round = rounds.get(id) ?? 0;
  rounds.set(id, round + 1);
  return { call: potatoCalls[round], answer };
}

export function assertTagCase(id: string, cwd: string, raw: string[]) {
  const bodies = raw.map(text => JSON.parse(text)), parent = bodies.filter(body => body.model === "cron");
  if (id !== "potato") {
    assert.equal(parent.length, 1, id + " settles in one ordinary turn");
    assert(!parent[0].tools.some((tool: {name: string}) => tool.name.startsWith("pstack_")), id + " must not mount pstack tools");
    assert(!raw.join("\n").includes("pstack_"), id + " prompt must not carry pstack instructions");
    assert.equal(readFileSync(join(cwd, "value.cjs"), "utf8"), value);
    console.log("PASS coding tag", id, "ordinary turn without pstack");
    return;
  }
  assert(parent[0].tools.some((tool: {name: string}) => tool.name === "pstack_workflow"), "potato mounts the pstack tools");
  assert(raw[0].includes("The pstack native workflow for this session."), "potato advertises the native workflow");
  const outputs = parent.flatMap(entries);
  assert(outputs.some(value => value?.phase === "idle" && value.preferredPlaybook === "auto"), "status exposes the configured preferredPlaybook");
  assert(outputs.some(value => value?.pstackVersion === "0.15.51"), "status exposes the bundled pstack version");
  const finished = outputs.find(value => value?.phase === "complete");
  assert.equal(finished?.playbook, "skill:principle-prove-it-works", JSON.stringify(outputs.at(-1)).slice(0, 350));
  assert.equal(parent.length, 6, "potato finishes the scripted route in exactly six model calls");
  assert.equal(readFileSync(join(cwd, "value.cjs"), "utf8"), value);
  console.log("PASS coding tag potato status → start → read → advance → complete");
}
