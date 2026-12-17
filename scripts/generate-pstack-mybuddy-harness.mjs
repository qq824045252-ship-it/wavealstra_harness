#!/usr/bin/env node
/**
 * Generate the MyBuddy harness tree for the official cursor/plugins pstack pack.
 *
 * Usage:
 *   node scripts/generate-pstack-mybuddy-harness.mjs --source /path/to/cursor-plugins/pstack \
 *     [--out builtin-skills/pstack] [--commit <sha>]
 *
 * The official pstack source is not vendored twice in this repository. The generated tree is checked in
 * under builtin-skills/pstack and loaded by AgentService as ordinary pure skills (no Tag, no native pstack
 * tools). Keep this script deterministic so the pack can be regenerated from a pinned official checkout.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_OUT = "builtin-skills/pstack";
const DEFAULT_COMMIT = "21fd23b108e61ccfbc99f48a07a3168dbec8e052";
const OFFICIAL_REPO = "https://github.com/cursor/plugins";
const ADAPTER_SOURCE = "integrations/pstack-mybuddy/ADAPTER.md";
const SKIPPED_DIRS = new Set(["node_modules", ".git"]);
const SKIPPED_FILES = new Set([".DS_Store", ".poteto-mode-tools-install-key"]);
// Cursor Routines/webhook skill with no MyBuddy equivalent; excluded from the MyBuddy pack.
const SKIPPED_SKILLS = new Set(["make-bot-ui"]);
const SKIPPED_SKILL_SUBDIRS = new Set(["statechart/scripts/test"]);
const ADAPTER_LINE = "In MyBuddy, read [the MyBuddy adapter](../../docs/harness/mybuddy.md) once per session before you follow this skill. It maps Cursor tools, subagent fields, model names, and paths to MyBuddy.";

const cursorTerms = JSON.parse(readFileSync(join(ROOT, "integrations/pstack-mybuddy/cursor-terms.json"), "utf8")).map((entry) => [entry.key, new RegExp(entry.pattern, "i")]);

function parseArgs(argv) {
  const out = { out: DEFAULT_OUT, commit: DEFAULT_COMMIT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--source") out.source = argv[++i];
    else if (arg === "--out") out.out = argv[++i];
    else if (arg === "--commit") out.commit = argv[++i];
    else if (arg === "--help" || arg === "-h") {
      console.log("usage: node scripts/generate-pstack-mybuddy-harness.mjs --source <pstack-dir> [--out builtin-skills/pstack] [--commit <sha>]");
      process.exit(0);
    } else throw new Error("Unknown argument: " + arg);
  }
  if (!out.source) throw new Error("--source <path-to-cursor/plugins/pstack> is required");
  return out;
}

const args = parseArgs(process.argv.slice(2));
const source = resolve(args.source);
const out = resolve(ROOT, args.out);
if (!existsSync(join(source, "skills", "poteto-mode", "SKILL.md"))) {
  throw new Error(`Not an official pstack directory (skills/poteto-mode/SKILL.md missing): ${source}`);
}
if (!/^[0-9a-f]{40}$/i.test(args.commit)) throw new Error("--commit must be a full 40-character git SHA");

const isSkippedSkillPath = (rel) => [...SKIPPED_SKILL_SUBDIRS].some((dir) => rel === dir || rel.startsWith(dir + "/"));

function walk(dir, rel = "") {
  const result = [];
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    if (SKIPPED_DIRS.has(entry.name) || SKIPPED_FILES.has(entry.name)) continue;
    const relPath = rel ? join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) result.push(...walk(dir, relPath));
    else if (entry.isFile()) result.push(relPath);
  }
  return result;
}

function copyTree(prefix, filter = () => true) {
  const srcRoot = join(source, prefix);
  if (!existsSync(srcRoot)) return 0;
  let copied = 0;
  for (const rel of walk(srcRoot)) {
    const normalized = rel.split(sep).join("/");
    if (!filter(normalized)) continue;
    const from = join(srcRoot, rel), to = join(out, prefix, rel);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, readFileSync(from));
    chmodSync(to, statSync(from).mode);
    copied += 1;
  }
  return copied;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

let copiedFiles = 0;
copiedFiles += copyTree("skills", (rel) => !SKIPPED_SKILLS.has(rel.split("/")[0]) && !isSkippedSkillPath(rel));
copiedFiles += copyTree("docs");
copiedFiles += copyTree("agents");
for (const name of ["README.md", "LICENSE", "plugin.json"]) {
  if (!existsSync(join(source, name))) continue;
  writeFileSync(join(out, name), readFileSync(join(source, name)));
  chmodSync(join(out, name), statSync(join(source, name)).mode);
  copiedFiles += 1;
}
const adapterSource = join(ROOT, ADAPTER_SOURCE);
if (!existsSync(adapterSource)) throw new Error("Adapter source missing: " + ADAPTER_SOURCE);
mkdirSync(join(out, "docs", "harness"), { recursive: true });
writeFileSync(join(out, "docs", "harness", "mybuddy.md"), readFileSync(adapterSource));
copiedFiles += 1;

const plugin = JSON.parse(readFileSync(join(source, "plugin.json"), "utf8"));
const skillDirs = readdirSync(join(out, "skills"))
  .filter((name) => !SKIPPED_SKILLS.has(name) && existsSync(join(out, "skills", name, "SKILL.md")))
  .sort();

function markdownFiles(dir) {
  return walk(dir).filter((rel) => rel.endsWith(".md"));
}

function packRelativeMarkdownFiles(dir) {
  return walk(dir)
    .filter((rel) => rel.endsWith(".md"))
    .map((rel) => relative(out, join(dir, rel)).split(sep).join("/"));
}

function usesCursorNames(skillDir) {
  const found = new Set();
  for (const rel of markdownFiles(join(out, "skills", skillDir))) {
    const text = readFileSync(join(out, "skills", skillDir, rel), "utf8");
    for (const [key, pattern] of cursorTerms) if (pattern.test(text)) found.add(key);
  }
  return found;
}

function insertAdapter(relPath, linkPath, usesCursor) {
  if (!usesCursor) return false;
  const file = join(out, relPath);
  const text = readFileSync(file, "utf8");
  if (!/^# /m.test(text)) throw new Error(`${relPath} uses Cursor names but has no H1 for the MyBuddy adapter line`);
  const line = ADAPTER_LINE.replace("../../docs/harness/mybuddy.md", linkPath);
  const next = text.replace(/^(# .*)\r?\n+/m, `$1\n\n${line}\n\n`);
  if (next === text) throw new Error("Failed to insert adapter line into " + relPath);
  writeFileSync(file, next);
  return true;
}

let disabledFlagsRemoved = 0;
let adaptedSkills = 0;
const adaptedSkillNames = [];
for (const skill of skillDirs) {
  const file = join(out, "skills", skill, "SKILL.md");
  let text = readFileSync(file, "utf8");
  const withoutFlag = text.replace(/^disable-model-invocation:\s*true\s*\r?\n/m, "");
  if (withoutFlag !== text) { disabledFlagsRemoved += 1; text = withoutFlag; writeFileSync(file, text); }
  const terms = usesCursorNames(skill);
  if (insertAdapter(join("skills", skill, "SKILL.md"), "../../docs/harness/mybuddy.md", terms.size > 0)) {
    adaptedSkills += 1;
    adaptedSkillNames.push(skill);
  }
}

let adaptedAgents = 0;
for (const rel of markdownFiles(join(out, "agents"))) {
  const text = readFileSync(join(out, "agents", rel), "utf8");
  const usesCursor = cursorTerms.some(([, pattern]) => pattern.test(text));
  if (insertAdapter(join("agents", rel), "../docs/harness/mybuddy.md", usesCursor)) adaptedAgents += 1;
}

// Rewrite relative links whose targets were omitted from the generated tree. All links that stay
// inside pstack are preserved; omitted targets point at the exact official commit instead of drifting.
const LINK = /\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g;
let linksRewritten = 0;
const unresolvedLinks = [];
for (const rel of [...packRelativeMarkdownFiles(join(out, "skills")), ...packRelativeMarkdownFiles(join(out, "docs")), ...packRelativeMarkdownFiles(join(out, "agents")), "README.md"]) {
  const file = join(out, rel);
  if (!existsSync(file)) continue;
  let text = readFileSync(file, "utf8");
  const next = text.replace(LINK, (match, href) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#")) return match;
    const cut = href.search(/[#?]/);
    const target = cut < 0 ? href : href.slice(0, cut);
    const suffix = cut < 0 ? "" : href.slice(cut);
    if (!target) return match;
    const relTarget = posix.normalize(posix.join(posix.dirname(rel.split(sep).join("/")), target));
    if (relTarget.startsWith("..")) return match;
    if (existsSync(join(out, relTarget))) return match;
    const sourceTarget = join(source, relTarget);
    if (!existsSync(sourceTarget)) { unresolvedLinks.push(`${rel} -> ${href}`); return match; }
    const kind = statSync(sourceTarget).isDirectory() ? "tree" : "blob";
    linksRewritten += 1;
    return `](${OFFICIAL_REPO}/${kind}/${args.commit}/pstack/${relTarget}${suffix})`;
  });
  if (next !== text) writeFileSync(file, next);
}
if (unresolvedLinks.length) throw new Error("Unresolved relative links in generated pstack pack:\n" + unresolvedLinks.join("\n"));

const sourceDoc = `# Official pstack snapshot for MyBuddy

- Source: ${OFFICIAL_REPO}/tree/${args.commit}/pstack
- pstack plugin version: ${plugin.version ?? "unknown"}
- Author: ${plugin.author?.name ?? "Lauren Tan"}
- License: ${plugin.license ?? "MIT"} (see LICENSE)
- Generated by: \`node scripts/generate-pstack-mybuddy-harness.mjs --source <official-pstack> --commit ${args.commit}\`

## MyBuddy harness changes

- The official pstack pack has 60 skills; ${skillDirs.length} are shipped in this MyBuddy tree, with references,
  playbooks, docs, agents and runtime scripts.
- \`skills/make-bot-ui\` is omitted in MyBuddy because it requires Cursor Routines (\`update_state\`),
  \`SendToUser secret-request\`, and a Cursor webhook routine that have no MyBuddy equivalent.
- Also omitted from the generated tree: \`skills/statechart/scripts/test\` (test corpus), \`node_modules\` (never tracked),
  and the Cursor-specific \`automations/benny\` pack (3 dormant automation skills outside the regular skill root).
- Removed \`disable-model-invocation: true\` from ${disabledFlagsRemoved} SKILL.md files so MyBuddy exposes all
  ${skillDirs.length} shipped skills as ordinary pure skills without a Tag.
- Added the MyBuddy adapter pointer after the H1 in ${adaptedSkills} skills and ${adaptedAgents} agent reference docs
  that use Cursor names: ${adaptedSkillNames.join(", ")}.
- Added \`docs/harness/mybuddy.md\` (copied from \`${ADAPTER_SOURCE}\`), mapping Cursor tools, subagent fields,
  model slugs, paths and Cursor-only features to MyBuddy.
- Rewrote ${linksRewritten} relative links whose targets are not shipped in this tree to the exact pinned official commit.
- Official bodies, scripts and references are otherwise unchanged.

Do not edit generated files directly. Edit \`${ADAPTER_SOURCE}\` or the generator, then regenerate from a pinned
official \`cursor/plugins/pstack\` checkout.
`;
writeFileSync(join(out, "SOURCE.md"), sourceDoc);

const summary = {
  source: `${OFFICIAL_REPO}/tree/${args.commit}/pstack`,
  version: plugin.version,
  skills: skillDirs.length,
  copiedFiles,
  disabledFlagsRemoved,
  adaptedSkills,
  adaptedAgents,
  linksRewritten,
};
console.log(JSON.stringify(summary, null, 2));
