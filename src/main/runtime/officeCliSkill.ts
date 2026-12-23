/**
 * OfficeCLI Skill 基线与升级覆盖层选择。
 *
 * 规则（与需求一致）：
 * - 随包基线 `builtin-skills/officecli/` 始终可用；
 * - 托管升级目录 `~/.mybuddy/runtimes/officecli/skill/` 只有在 SKILL.md 与 manifest 均完整、
 *   身份为 officecli 且版本 >= 基线版本时才优先；
 * - 升级目录缺失/损坏/版本更旧时回退内置基线。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OFFICECLI_SKILL_ID } from "../../shared/office-cli";

export type OfficeCliSkillSource = "upgraded" | "builtin" | "missing";

export interface OfficeCliSkillSelection {
  source: OfficeCliSkillSource;
  dir?: string;
  version?: string;
  builtinVersion?: string;
  upgradedVersion?: string;
  detail?: string;
}

/** 提取数字版本（例如 `officecli 1.0.166` / `v1.0.166` → `1.0.166`）。 */
export function normalizeOfficeCliVersion(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const match = raw.trim().match(/(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?/);
  return match ? match[0] : undefined;
}

function versionParts(version: string): number[] {
  return version.split(/[.-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
}

/** 比较两个 OfficeCLI 版本；a > b 返回正数，相等返回 0。 */
export function compareOfficeCliVersions(a: string, b: string): number {
  const va = versionParts(normalizeOfficeCliVersion(a) ?? a);
  const vb = versionParts(normalizeOfficeCliVersion(b) ?? b);
  for (let i = 0; i < 3; i += 1) {
    const diff = (va[i] ?? 0) - (vb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function readManifestVersion(dir: string): { version?: string; sourceRepo?: string; problem?: string } {
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) return { problem: "缺少 manifest.json" };
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const version = normalizeOfficeCliVersion(parsed.version);
    if (!version) return { problem: "manifest.version 无效" };
    return { version, sourceRepo: typeof parsed.sourceRepo === "string" ? parsed.sourceRepo : undefined };
  } catch {
    return { problem: "manifest.json 无法解析" };
  }
}

function readSkillName(dir: string): { ok: boolean; problem?: string } {
  const skillPath = join(dir, "SKILL.md");
  if (!existsSync(skillPath)) return { ok: false, problem: "缺少 SKILL.md" };
  try {
    const raw = readFileSync(skillPath, "utf8");
    if (!raw.trim()) return { ok: false, problem: "SKILL.md 为空" };
    const front = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
    if (!front) return { ok: false, problem: "SKILL.md 缺少 frontmatter" };
    const nameLine = front[1].match(/^name\s*:\s*(.+)$/m);
    const name = nameLine?.[1]?.trim().replace(/^["']|["']$/g, "");
    if (name !== OFFICECLI_SKILL_ID) return { ok: false, problem: `SKILL.md name 不是 ${OFFICECLI_SKILL_ID}` };
    return { ok: true };
  } catch {
    return { ok: false, problem: "SKILL.md 无法读取" };
  }
}

export function resolveOfficeCliSkillSelection(
  builtinDir: string,
  upgradedDir: string,
): OfficeCliSkillSelection {
  const builtinSkill = readSkillName(builtinDir);
  const builtinManifest = builtinSkill.ok ? readManifestVersion(builtinDir) : { problem: builtinSkill.problem };
  const builtinValid = builtinSkill.ok && Boolean(builtinManifest.version);
  const builtinVersion = builtinValid ? builtinManifest.version : undefined;

  const upgradedSkill = readSkillName(upgradedDir);
  const upgradedManifest = upgradedSkill.ok ? readManifestVersion(upgradedDir) : { problem: upgradedSkill.problem };
  const upgradedValid = upgradedSkill.ok && Boolean(upgradedManifest.version);
  const upgradedVersion = upgradedValid ? upgradedManifest.version : undefined;

  let upgradedProblem: string | undefined;
  if (!upgradedSkill.ok) upgradedProblem = upgradedSkill.problem;
  else if (!upgradedManifest.version) upgradedProblem = upgradedManifest.problem;

  if (upgradedValid && upgradedVersion) {
    const acceptable = !builtinVersion || compareOfficeCliVersions(upgradedVersion, builtinVersion) >= 0;
    if (acceptable) {
      return {
        source: "upgraded",
        dir: upgradedDir,
        version: upgradedVersion,
        builtinVersion,
        upgradedVersion,
      };
    }
    upgradedProblem = `升级版本 ${upgradedVersion} 低于内置基线 ${builtinVersion}`;
  }

  if (builtinValid && builtinVersion) {
    return {
      source: "builtin",
      dir: builtinDir,
      version: builtinVersion,
      builtinVersion,
      ...(upgradedVersion ? { upgradedVersion } : {}),
      ...(upgradedProblem ? { detail: `升级目录未采用：${upgradedProblem}，已回退内置基线` } : {}),
    };
  }

  if (upgradedValid && upgradedVersion) {
    return {
      source: "upgraded",
      dir: upgradedDir,
      version: upgradedVersion,
      ...(builtinVersion ? { builtinVersion } : {}),
      upgradedVersion,
    };
  }

  return {
    source: "missing",
    ...(builtinVersion ? { builtinVersion } : {}),
    ...(upgradedVersion ? { upgradedVersion } : {}),
    detail: `未找到可用的 officecli Skill：${builtinManifest.problem ?? "内置基线缺失"}`,
  };
}

/** 会话技能注入用：返回最终应该暴露给运行时的单个目录。 */
export function resolveOfficeCliSkillDir(builtinDir: string, upgradedDir: string): string | undefined {
  return resolveOfficeCliSkillSelection(builtinDir, upgradedDir).dir;
}
