/**
 * Single-mode Tag/preset contract:
 * - legacy working/coding ids read as the single active mode;
 * - factory Tags still contribute prompt/model/permission suggestions;
 * - Tag skill/MCP lists and old modes metadata no longer filter capabilities;
 * - ModeProfileStore keeps the single mode file while reading old policy data.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = join(tmpdir(), `mybuddy-single-mode-preset-${Date.now()}`);
process.env.USERPROFILE = sandbox;
process.env.HOME = sandbox;
mkdirSync(sandbox, { recursive: true });

// eslint-disable-next-line import/first
import {
  ACTIVE_WELCOME_MODE,
  DEFAULT_WELCOME_MODE,
  WELCOME_MODES,
  defaultModePresetId,
  emptyModePolicy,
  normalizeWelcomeMode,
  resolveEffectiveModePolicy,
  resolveModePreset,
  resolveWelcomeMode,
  withEffectiveModePolicy,
  type ModePolicyDto,
  type ModePresetDto,
} from "../src/shared/mode-profile";
// eslint-disable-next-line import/first
import { MODE_SEEDS } from "../src/main/agent/mode-defaults";
// eslint-disable-next-line import/first
import { filterMcpConfigForMode } from "../src/main/mcp/McpModeFilter";
// eslint-disable-next-line import/first
import { filterSkillsForMode } from "../src/main/agent/SkillPolicy";
// eslint-disable-next-line import/first
import { assemblePrompt } from "../src/main/agent/PromptAssembly";
// eslint-disable-next-line import/first
import { ModeProfileStore } from "../src/main/agent/ModeProfileStore";
// eslint-disable-next-line import/first
import { AppDatabase } from "../src/main/db/AppDatabase";
// eslint-disable-next-line import/first
import { buildPresetBarChips } from "../src/renderer/src/lib/modePresetBar";

let passed = 0;
let failed = 0;
function assert(cond: unknown, label: string): void {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`); }
  else { failed += 1; console.error(`  ✗ ${label}`); }
}

async function main(): Promise<void> {
  console.log("\n== 1. Single active mode + legacy read compatibility ==");
  {
    assert(DEFAULT_WELCOME_MODE === "general" && ACTIVE_WELCOME_MODE === "general", "唯一默认为 general");
    assert(WELCOME_MODES.length === 1 && WELCOME_MODES[0] === "general", "UI 只列出单一模式");
    assert(normalizeWelcomeMode("working") === "general", "历史 working 读取为单一模式");
    assert(normalizeWelcomeMode("coding") === "general", "历史 coding 读取为单一模式");
    assert(normalizeWelcomeMode("bot") === "general", "历史 bot 读取为单一模式");
    assert(normalizeWelcomeMode("unknown") === null, "未知值仍返回 null");
    assert(resolveWelcomeMode("coding") === "general", "resolveWelcomeMode 收敛到单一模式");
    assert(defaultModePresetId("working") === "native", "默认 Tag 统一为 native");
  }

  console.log("\n== 2. Unified factory Tags; legacy ids share the same seed ==");
  {
    const seed = MODE_SEEDS.general;
    const ids = (seed.policy.presets ?? []).map(p => p.id).join(",");
    assert(ids === "native,general-office,drawio-ai,finance-analysis,minimal,potato,web-html", "出厂 Tag 统一清单");
    assert(MODE_SEEDS.working.policy === seed.policy && MODE_SEEDS.coding.policy === seed.policy, "历史 mode seed 共享同一 policy");
    assert(MODE_SEEDS.working.blocks === seed.blocks && MODE_SEEDS.coding.blocks === seed.blocks, "历史 mode seed 共享同一提示词");
    assert(resolveModePreset(seed.policy, "potato") != null, "pstack Tag 仍可解析");
    assert(resolveModePreset(seed.policy, "web-html") != null, "web-html Tag 仍可解析");
    assert(resolveModePreset(seed.policy, "code-review") === undefined, "退役 Tag 不再解析");
    assert(seed.policy.artifactPolicy.deny.includes("py"), "单一模式保留 ModeArtifactPolicy 黑名单");
  }

  console.log("\n== 3. Tag no longer narrows Skill / MCP ==");
  {
    const base = MODE_SEEDS.general.policy;
    const tag: ModePresetDto = {
      id: "narrow-tag", label: "收窄 Tag",
      promptAddon: "Tag prompt",
      skillPolicy: { prefer: ["alpha"], demote: [], hide: ["beta"], allow: ["alpha"] },
      mcpPolicy: { mode: "hard", allow: ["weather"], deny: ["serena"] },
    };
    const effective = resolveEffectiveModePolicy(base, tag);
    assert(JSON.stringify(effective.skillPolicy) === JSON.stringify(base.skillPolicy), "Tag skillPolicy 不再收窄技能");
    assert(JSON.stringify(effective.mcpPolicy) === JSON.stringify(base.mcpPolicy), "Tag mcpPolicy 不再收窄 MCP");
    assert(effective.promptAddon === "Tag prompt", "Tag promptAddon 仍可进入装配");
    const skills = filterSkillsForMode([
      { id: "alpha", name: "alpha", description: "", modes: ["coding"] },
      { id: "beta", name: "beta", description: "", modes: ["working"] },
    ], "general", effective.skillPolicy);
    assert(skills.visible.length === 2, "旧 modes 元数据不再过滤技能");
    const mcp = filterMcpConfigForMode({
      mcpServers: {
        serena: { command: "serena", modes: ["coding"] },
        penpot: { command: "penpot", modes: ["working"] },
        weather: { command: "weather" },
      },
    }, "general", { mode: "hard", allow: [], deny: [] });
    assert(mcp.enabled.length === 3, "旧 modes 元数据不再过滤 MCP");
  }

  console.log("\n== 4. Prompt assembly keeps Tag prompt addon ==");
  {
    const base = MODE_SEEDS.general.policy;
    const tag = resolveModePreset(base, "potato")!;
    const effective = resolveEffectiveModePolicy(base, tag);
    const profile = withEffectiveModePolicy({
      id: "general", labelZh: "通用模式", version: "1.0.0", blocks: [],
      policy: base, hasUserOverride: false, totalChars: 0, userDir: "", policyPath: "",
    }, effective);
    const assembly = assemblePrompt({
      welcomeMode: "general", profile, soul: { name: "Buddy", alias: "你", persona: "务实" },
      permissionMode: "default", platform: "win32", memoryEnabled: false,
      skills: [{ id: "alpha", name: "alpha", description: "Alpha", enabled: true }],
      modePreset: { id: tag.id, label: tag.label, content: tag.promptAddon ?? "" },
    });
    const text = assembly.appendParts.join("\n");
    assert(text.includes("场景预设：Potato"), "Tag prompt addon 进入 system prompt");
    assert(text.includes("pstack_workflow"), "pstack Tag 文案仍在");
    assert(!text.includes("本模式可用技能目录（coding）"), "不再出现 coding 双模式提示");
    assert(assembly.skillFilter.visible.includes("alpha"), "单一模式默认可见全局已启用技能");
    assert(assembly.skillFilter.hidden.length === 0, "Tag 不再隐藏技能");
  }

  console.log("\n== 5. ModeProfileStore single directory + old policy fallback ==");
  {
    const store = new ModeProfileStore();
    const profile = store.getProfile("coding");
    assert(profile.id === "general", "历史 id 读取落到单一模式 profile");
    const policyFile = join(sandbox, ".mybuddy", "modes", "general", "policy.json");
    const disk = JSON.parse(readFileSync(policyFile, "utf-8")) as ModePolicyDto;
    disk.presets = [...(disk.presets ?? []), { id: "custom-tag", label: "自定义", promptAddon: "自定义提示" }];
    writeFileSync(policyFile, JSON.stringify(disk));
    const saved = store.getProfile("general");
    assert(saved.policy.presets?.some(p => p.id === "custom-tag" && p.promptAddon === "自定义提示"), "自定义 Tag 保存后可回读");
    const legacyPolicy = { ...emptyModePolicy(), scenes: [] } as Record<string, unknown>;
    delete legacyPolicy.artifactPolicy;
    writeFileSync(policyFile, JSON.stringify(legacyPolicy));
    const legacy = store.getProfile("working");
    assert((legacy.policy.presets ?? []).map(p => p.id).join(",") === "native,general-office,drawio-ai,finance-analysis,minimal,potato,web-html", "旧 policy 无 presets 回退到统一出厂 Tag");
    assert(legacy.policy.artifactPolicy.deny.includes("py"), "旧 policy 缺 artifactPolicy 时补回黑名单");
  }

  console.log("\n== 6. DB legacy fields read quietly ==");
  {
    const db = new AppDatabase(":memory:");
    try {
      db.upsertTask({ id: "legacy-task", title: "Legacy", welcomeMode: "coding", modePresetId: "potato", updatedAt: 1 });
      const task = db.listTasks().find(t => t.id === "legacy-task");
      assert(task?.welcomeMode === "general", "历史 welcomeMode 读取归一化");
      assert(task?.modePresetId === "potato", "历史 modePresetId 仍可读取");
      db.upsertTask({ id: "new-task", title: "New", modePresetId: "native", updatedAt: 1 });
      assert(resolveWelcomeMode(db.listTasks().find(t => t.id === "new-task")?.welcomeMode) === "general", "缺省 welcomeMode 读取仍收敛到单一模式");
    } finally { db.close(); }
  }

  console.log("\n== 7. Preset chip selection ==");
  {
    const presets = MODE_SEEDS.general.policy.presets ?? [];
    const chips = buildPresetBarChips({ presets, selectedPresetId: "native", availableMcpServerNames: new Set(["drawio-ai"]), locked: false });
    assert(chips.find(c => c.id === "native")?.selected === true, "默认 Tag 选中态");
    assert(chips.find(c => c.id === "drawio-ai")?.disabled === false, "已配置 provider 的 Tag 可选");
  }

  console.log(`\n[mode-preset-test] ${passed} passed, ${failed} failed`);
  try { rmSync(sandbox, { recursive: true, force: true }); } catch { /* ignore */ }
  if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
