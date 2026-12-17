import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getSkillsDir } from "../src/main/paths";
import { SkillsService } from "../src/main/skills/SkillsService";

const root = mkdtempSync(join(tmpdir(), "mybuddy-skill-loader-"));
process.env.USERPROFILE = root;
process.env.HOME = root;
mkdirSync(join(root, ".mybuddy"), { recursive: true });

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf-8");
}
function skillMd(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nbody\n`;
}

try {
  write(join(getSkillsDir(), "alpha", "SKILL.md"), skillMd("alpha", "First runtime skill"));
  write(join(getSkillsDir(), "beta", "SKILL.md"), skillMd("beta", "Second runtime skill"));

  const service = new SkillsService();
  const installed = service.listInstalled();
  assert(installed.some((skill) => skill.name === "alpha"), "global skill alpha must be discovered");
  const beta = installed.find((skill) => skill.name === "beta");
  assert(beta, "global skill beta must be discovered");

  const initial = service.resolveRuntimeSkills(root, [], (skill) => skill.name === "alpha");
  assert(initial.dtos.some((skill) => skill.name === "alpha"), "runtime loader must return the allowed skill");
  assert(!initial.dtos.some((skill) => skill.id === beta.id), "runtime loader must apply the include filter");

  service.setEnabled(beta.id, false);
  const disabled = service.resolveRuntimeSkills(root);
  assert(disabled.dtos.some((skill) => skill.name === "alpha"), "enabled skill must remain runnable");
  assert(!disabled.dtos.some((skill) => skill.id === beta.id), "disabled skill must not be exposed to the runtime");

  service.setEnabled(beta.id, true);
  const restored = service.resolveRuntimeSkills(root);
  assert(restored.dtos.some((skill) => skill.id === beta.id), "re-enabled skill must be runnable again");

  // pstack 重新以纯 Skill 安装，不依赖任何模式 Tag 或专用运行时。
  const pstackMarket = service.listMarket().find((skill) => skill.id === "pstack");
  assert(pstackMarket?.content, "pstack must be available in the built-in skill market");
  const pstack = service.installFromMarket("pstack");
  assert(pstack.filePath && pstack.filePath.includes(`${join(".mybuddy", "plugins", "skills", "pstack")}`), "pstack must install into the user skill directory");
  assert.equal(service.installFromMarket("pstack").filePath, pstack.filePath, "pstack reinstall must be idempotent");
  const runtimePstack = service.resolveRuntimeSkills(root).dtos.find((skill) => skill.id === "pstack");
  assert(runtimePstack?.enabled, "installed pstack skill must be model-invocable without selecting a tag");
  assert(runtimePstack?.description.includes("pstack"), "pstack description must advertise its workflow");

  console.log("runtime-skill-loader-test: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
