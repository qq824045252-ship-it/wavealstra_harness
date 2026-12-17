import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { SkillsService } from "../src/main/skills/SkillsService";

const repoRoot = process.cwd();
const packRoot = join(repoRoot, "builtin-skills", "pstack");
const skillsRoot = join(packRoot, "skills");
const adapterPath = join(packRoot, "docs", "harness", "mybuddy.md");
const root = mkdtempSync(join(tmpdir(), "mybuddy-pstack-harness-"));
process.env.HOME = root;
process.env.USERPROFILE = root;
mkdirSync(join(root, ".mybuddy"), { recursive: true });

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

try {
  assert(existsSync(adapterPath), "builtin pstack pack must ship docs/harness/mybuddy.md");

  // Runtime behavior: all official skills must be discovered as ordinary enabled pure skills.
  const service = new SkillsService();
  const resolved = service.resolveRuntimeSkills(root, [skillsRoot]);
  const ids = resolved.dtos.map((skill) => skill.id);
  assert.equal(resolved.dtos.length, 59, "builtin pstack pack must expose the 59 shipped skills");
  assert.equal(new Set(ids).size, 59, "builtin pstack skill ids must be unique");
  assert.equal(ids.filter((id) => id.startsWith("principle-")).length, 24, "24 principle skills expected");
  assert.equal(ids.filter((id) => !id.startsWith("principle-")).length, 35, "35 command skills expected (make-bot-ui removed)");
  assert(resolved.dtos.every((skill) => skill.enabled), "every builtin pstack skill must be model-invocable in MyBuddy");
  assert(resolved.dtos.every((skill) => skill.filePath?.startsWith(skillsRoot + sep)), "skills must resolve from the bundled pack");
  for (const id of ["poteto-mode", "poteto-help", "setup-pstack", "statechart", "bro", "principle-prove-it-works"]) {
    assert(ids.includes(id), `builtin pstack missing ${id}`);
  }
  assert(!ids.includes("make-bot-ui"), "Cursor-only make-bot-ui must not be shipped in the MyBuddy pack");

  // Generated pack must keep local Markdown links resolvable.
  const markdownFiles = walkFiles(packRoot).filter((file) => file.endsWith(".md"));
  const linkPattern = /\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/g;
  const brokenLinks: string[] = [];
  let linksChecked = 0;
  for (const file of markdownFiles) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(linkPattern)) {
      const href = match[1]!;
      if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#")) continue;
      const target = href.split(/[#?]/)[0]!;
      if (!target) continue;
      linksChecked += 1;
      const resolvedTarget = resolve(dirname(file), target);
      if (!existsSync(resolvedTarget)) brokenLinks.push(`${relative(packRoot, file)} -> ${href}`);
    }
  }
  assert.deepEqual(brokenLinks, [], `broken relative links in builtin pstack pack:\n${brokenLinks.join("\n")}`);

  // Every skill using Cursor names must carry the MyBuddy adapter pointer, and the adapter must
  // document all mapped Cursor terms used by the pack.
  const termDefs = JSON.parse(readFileSync(join(repoRoot, "integrations", "pstack-mybuddy", "cursor-terms.json"), "utf8")) as Array<{ key: string; pattern: string }>;
  const adapter = readFileSync(adapterPath, "utf8");
  for (const term of termDefs) {
    assert(adapter.includes(term.key), `MyBuddy adapter missing mapping for Cursor term: ${term.key}`);
  }
  const skillDirs = readdirSync(skillsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  let cursorAdaptedSkills = 0;
  for (const name of skillDirs) {
    const dir = join(skillsRoot, name);
    const skillMd = join(dir, "SKILL.md");
    assert(existsSync(skillMd), `missing SKILL.md for ${name}`);
    const dirMarkdown = walkFiles(dir).filter((file) => file.endsWith(".md"));
    const usesCursor = termDefs.some((term) => dirMarkdown.some((file) => new RegExp(term.pattern, "i").test(readFileSync(file, "utf8"))));
    if (!usesCursor) continue;
    cursorAdaptedSkills += 1;
    const text = readFileSync(skillMd, "utf8");
    const adapterLink = "../../docs/harness/mybuddy.md";
    assert(text.includes(`](${adapterLink})`), `${name} uses Cursor names but lacks the MyBuddy adapter link`);
    assert(existsSync(resolve(dirname(skillMd), adapterLink)), `${name} adapter link target is missing`);
    const h1 = text.search(/^# /m);
    const linkAt = text.indexOf(adapterLink);
    assert(h1 >= 0 && linkAt > h1, `${name} adapter link must appear after its H1`);
  }
  assert(cursorAdaptedSkills >= 15, `expected adapted Cursor-dependent skills, got ${cursorAdaptedSkills}`);

  // Source provenance and runtime scripts must be present in the pack.
  const source = readFileSync(join(packRoot, "SOURCE.md"), "utf8");
  assert(source.includes("21fd23b108e61ccfbc99f48a07a3168dbec8e052"), "SOURCE.md must pin the official commit");
  assert(source.includes("0.15.51"), "SOURCE.md must record the official plugin version");
  for (const rel of [
    "LICENSE",
    "README.md",
    "agents/poteto-agent.md",
    "agents/comment-sicko.md",
    "skills/poteto-mode/playbooks/bug-fix.md",
    "skills/poteto-mode/scripts/watch-pr/watch-pr",
    "skills/show-me-your-work/scripts/log.sh",
    "skills/statechart/scripts/statechart.ts",
  ]) {
    assert(existsSync(join(packRoot, rel)), `builtin pstack pack missing ${rel}`);
  }

  console.log(JSON.stringify({
    skills: resolved.dtos.length,
    commands: 35,
    principles: 24,
    markdownFiles: markdownFiles.length,
    linksChecked,
    cursorAdaptedSkills,
    adapterKeys: termDefs.length,
  }));
  console.log("pstack-mybuddy-harness-test: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
