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

  console.log("runtime-skill-loader-test: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
