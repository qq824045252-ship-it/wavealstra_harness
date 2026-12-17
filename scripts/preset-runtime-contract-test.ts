/**
 * 内置 Tag 已全部清理：任何模式都不再出厂 preset；通用运行时声明归一化保持可用。
 */
import { MODE_SEEDS } from "../src/main/agent/mode-defaults";
import { resolveRuntimeRequirementList } from "../src/shared/runtime-requirement";
import type { WelcomeMode } from "../src/shared/mode-profile";

let passed = 0;
let failed = 0;
function assert(cond: unknown, label: string): void {
  if (cond) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${label}`);
  }
}

for (const mode of ["working", "coding", "general"] as WelcomeMode[]) {
  assert((MODE_SEEDS[mode].policy.presets ?? []).length === 0, `${mode} 不再内置任何 Tag preset`);
}

{
  const legacy = resolveRuntimeRequirementList(["freecad"]);
  assert(legacy.length === 0, "已删除的 freecad provider string → 跳过");
  const penpot = resolveRuntimeRequirementList(["penpot"])[0];
  assert(penpot?.providerId === "penpot" && penpot.launchPolicy === "backend", "penpot string → provider 默认");
}

console.log(`\n结果: passed=${passed} failed=${failed}`);
process.exit(failed > 0 ? 1 : 0);
