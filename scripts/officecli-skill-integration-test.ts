import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "mybuddy-officecli-skill-"));
process.env.USERPROFILE = root;
process.env.HOME = root;
mkdirSync(join(root, ".mybuddy"), { recursive: true });

function write(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function skillMd(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nbody\n`;
}

import { SkillsService } from "../src/main/skills/SkillsService";
import { officeCliBinDirPath, officeCliSkillDirPath } from "../src/main/runtime/officeCliPaths";
import { resolveOfficeCliSkillDir } from "../src/main/runtime/officeCliSkill";
import { filterSkillsForMode } from "../src/main/agent/SkillPolicy";

async function main(): Promise<void> {
  const skill = new SkillsService();

  const builtinDir = join(root, "builtin-officecli");
  write(join(builtinDir, "SKILL.md"), skillMd("officecli", "builtin baseline"));
  write(join(builtinDir, "manifest.json"), JSON.stringify({ id: "officecli", version: "1.0.166" }));

  const upgradedDir = officeCliSkillDirPath();
  write(join(upgradedDir, "SKILL.md"), skillMd("officecli", "upgraded layer"));
  write(join(upgradedDir, "manifest.json"), JSON.stringify({ id: "officecli", version: "1.0.167" }));

  assert.equal(officeCliSkillDirPath(), join(root, ".mybuddy", "runtimes", "officecli", "skill"), "升级 Skill 目录位于 ~/.mybuddy/runtimes/officecli/skill");
  assert.equal(officeCliBinDirPath(), join(root, ".mybuddy", "runtimes", "officecli", "bin"), "托管 bin 目录位于 ~/.mybuddy/runtimes/officecli/bin");

  const resolved = resolveOfficeCliSkillDir(builtinDir, upgradedDir);
  assert.equal(resolved, upgradedDir, "更高版本升级层优先于内置基线");

  // 与生产 AgentService.resolveSkillsForContext 一致：extra paths 只放最终解析出的那个目录。
  const runtime = skill.resolveRuntimeSkills(root, [resolved!], undefined, { botId: undefined });
  const office = runtime.dtos.find((item) => item.name === "officecli");
  assert(office, "resolveSkillsForContext 同款 extra paths 必须返回 officecli");
  assert(office?.filePath?.includes(join("runtimes", "officecli", "skill")), "运行时加载到的是升级版文件");

  // 升级层损坏时回退到内置基线
  writeFileSync(join(upgradedDir, "SKILL.md"), "broken", "utf8");
  const fallbackDir = resolveOfficeCliSkillDir(builtinDir, upgradedDir);
  assert.equal(fallbackDir, builtinDir, "升级层损坏时回退内置基线");
  const fallbackRuntime = skill.resolveRuntimeSkills(root, [fallbackDir!], undefined, { botId: undefined });
  assert(fallbackRuntime.dtos.some((item) => item.name === "officecli" && item.filePath?.includes("builtin-officecli")), "回退后加载内置基线文件");

  // listInstalled 不包含 officecli（不走用户技能中心）
  const installed = skill.listInstalled();
  assert(!installed.some((item) => item.name === "officecli"), "内置 officecli 不应出现在用户 listInstalled 列表");

  // 旧模式白名单 / hidden 名单不误杀 officecli
  const refs = [{ id: "officecli", name: "officecli", description: "Office", enabled: true }];
  const hiddenByAllow = filterSkillsForMode(refs, "general", { prefer: [], demote: [], hide: [], allow: ["mybuddy"] });
  assert(hiddenByAllow.visible.some((item) => item.name === "officecli"), "officecli 不受旧 allow 白名单误杀");
  const hiddenByHide = filterSkillsForMode(refs, "general", { prefer: [], demote: [], hide: ["officecli"], allow: [] });
  assert(hiddenByHide.visible.some((item) => item.name === "officecli"), "officecli 不受旧 hide 名单误杀");

  console.log("officecli-skill-integration-test: ok");
}

void main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  rmSync(root, { recursive: true, force: true });
});
