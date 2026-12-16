import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sandbox = mkdtempSync(join(tmpdir(), "mybuddy-capability-whitelist-"));
process.env.USERPROFILE = sandbox;
process.env.HOME = sandbox;

const { AppDatabase } = await import("../src/main/db/AppDatabase");
const { getSkillsDir } = await import("../src/main/paths");
const { DOTS_TASK_ID } = await import("../src/shared/dots");
const { createAgentDurableFixture } = await import("./agent-durable-fixture");
const {
  capabilityWhitelistAllows,
  normalizeCapabilityWhitelist,
} = await import("../src/shared/workspace-capability-whitelist");
const {
  applyMcpProviderWhitelist,
  emptyMcpFilterResult,
  filterMcpConfigForMode,
} = await import("../src/main/mcp/McpModeFilter");

function writeSkill(id: string): void {
  const dir = join(getSkillsDir(), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: ${id} fixture\n---\n\n# ${id}\n\nfixture\n`);
}

try {
  writeSkill("alpha");
  writeSkill("beta");
  const db = new AppDatabase(join(sandbox, "app.db"));
  const fixture = await createAgentDurableFixture(sandbox, db);
  try {
    const workspaceA = db.createSpace({ name: "Workspace A" });
    const workspaceB = db.createSpace({ name: "Workspace B" });
    const workspaceNull = db.createSpace({ name: "Workspace unrestricted" });
    const insertProject = db.connection.prepare(
      "INSERT INTO projects(id,name,created_at,updated_at,archived,resource_budget_chars) VALUES(?,?,1,1,0,128000)",
    );
    for (const id of ["project-a", "project-b", "project-null"]) insertProject.run(id, id);
    for (const [id, projectId, spaceId] of [
      ["task-a", "project-a", workspaceA.id],
      ["task-b", "project-b", workspaceB.id],
      ["task-null", "project-null", workspaceNull.id],
    ] as const) db.upsertTask({ id, title: id, projectId, spaceId, updatedAt: 1 });

    // Null (no row / absent columns) means: follow the global enabled set.
    assert.deepEqual(db.getEffectiveCapabilityWhitelist(workspaceNull.id, "project-null"),
      { enabledSkills: null, enabledMcpProviders: null }, "no whitelist rows default to null");
    assert.equal(capabilityWhitelistAllows("anything", null), true, "null allows every globally enabled item");
    assert.deepEqual(normalizeCapabilityWhitelist("not-an-object"),
      { enabledSkills: null, enabledMcpProviders: null }, "malformed legacy value degrades to null");
    assert.deepEqual(normalizeCapabilityWhitelist({ enabledSkills: [" alpha ", "alpha", 7], enabledMcpProviders: "bad" }),
      { enabledSkills: ["alpha"], enabledMcpProviders: null }, "malformed whitelist fields degrade quietly");

    // Project A / Project B allowlists are isolated; workspace lists intersect strictly.
    db.setProjectCapabilityWhitelist("project-a", { enabledSkills: ["alpha"], enabledMcpProviders: ["mcp-a"] });
    db.setProjectCapabilityWhitelist("project-b", { enabledSkills: ["beta"], enabledMcpProviders: ["mcp-b"] });
    db.setSpaceCapabilityWhitelist(workspaceA.id, {
      enabledSkills: ["alpha", "beta"],
      enabledMcpProviders: ["mcp-a", "mcp-b"],
    });
    assert.deepEqual(db.getEffectiveCapabilityWhitelist(workspaceA.id, "project-a"),
      { enabledSkills: ["alpha"], enabledMcpProviders: ["mcp-a"] }, "workspace A ∩ project A keeps only A");
    assert.deepEqual(db.getEffectiveCapabilityWhitelist(workspaceB.id, "project-b"),
      { enabledSkills: ["beta"], enabledMcpProviders: ["mcp-b"] }, "workspace B does not inherit A; project B stays isolated");
    assert.equal(capabilityWhitelistAllows("ALPHA", ["alpha"]), true, "allowlist matching is case-insensitive");
    assert.equal(capabilityWhitelistAllows("beta", ["alpha"]), false, "allowlist rejects other projects' skills");

    // AgentService assembly applies the task's space/project whitelist to Skill visibility.
    const traceA = fixture.agent.assembleModePreview({
      welcomeMode: "general", taskId: "task-a", projectId: "project-a", spaceId: workspaceA.id, cwd: sandbox,
    });
    const traceB = fixture.agent.assembleModePreview({
      welcomeMode: "general", taskId: "task-b", projectId: "project-b", spaceId: workspaceB.id, cwd: sandbox,
    });
    const traceNull = fixture.agent.assembleModePreview({
      welcomeMode: "general", taskId: "task-null", projectId: "project-null", spaceId: workspaceNull.id, cwd: sandbox,
    });
    assert(traceA.skillFilter.visible.includes("alpha") && !traceA.skillFilter.visible.includes("beta"),
      "Project A assembly exposes only alpha");
    assert(traceB.skillFilter.visible.includes("beta") && !traceB.skillFilter.visible.includes("alpha"),
      "Project B assembly exposes only beta");
    assert(traceNull.skillFilter.visible.includes("alpha") && traceNull.skillFilter.visible.includes("beta"),
      "null whitelist keeps the global enabled skills");
    const dotsTrace = fixture.agent.assembleModePreview({
      welcomeMode: "general", taskId: DOTS_TASK_ID, projectId: "project-a", spaceId: workspaceA.id, cwd: sandbox,
    });
    assert(dotsTrace.skillFilter.visible.includes("alpha") && dotsTrace.skillFilter.visible.includes("beta"),
      "Dots is not narrowed by ordinary workspace/project allowlists");

    // MCP allowlist overlay intersects with the already-enabled policy result; null is neutral.
    const configured = { mcpServers: {
      "mcp-a": { command: "a" }, "mcp-b": { command: "b" }, "mcp-c": { command: "c" },
    } };
    const baseMcp = filterMcpConfigForMode(configured, "general", { mode: "hard", allow: [], deny: [] });
    const mcpA = applyMcpProviderWhitelist(baseMcp, ["mcp-a"]);
    const mcpB = applyMcpProviderWhitelist(baseMcp, ["mcp-b"]);
    assert.deepEqual(mcpA.enabled, ["mcp-a"], "MCP whitelist A exposes only mcp-a");
    assert.deepEqual(mcpB.enabled, ["mcp-b"], "MCP whitelist B exposes only mcp-b");
    assert.deepEqual(Object.keys(mcpA.config.mcpServers ?? {}), ["mcp-a"], "MCP config is physically narrowed for A");
    assert.deepEqual(applyMcpProviderWhitelist(baseMcp, null).enabled.sort(), ["mcp-a", "mcp-b", "mcp-c"],
      "null MCP whitelist keeps the global enabled set");
    assert.equal(emptyMcpFilterResult(configured).enabled.length, 3, "empty filter keeps global providers");
    assert.equal(mcpA.capabilities.find(item => item.id === "mcp-b")?.enabled, false, "hidden providers carry a disabled decision");
    assert.equal(mcpA.capabilities.find(item => item.id === "mcp-b")?.reason, "workspace_whitelist_not_allowed");

    // Old/garbage DB values are silently compatible.
    db.connection.prepare("UPDATE spaces SET enabled_skills_json='not-json' WHERE id=?").run(workspaceA.id);
    assert.equal(db.getSpaceCapabilityWhitelist(workspaceA.id).enabledSkills, null, "corrupt legacy JSON reads as null");
    db.setSpaceCapabilityWhitelist(workspaceA.id, { enabledSkills: ["alpha"], enabledMcpProviders: null });
    assert.deepEqual(db.getSpaceCapabilityWhitelist(workspaceA.id),
      { enabledSkills: ["alpha"], enabledMcpProviders: null }, "save round-trip");
    assert.throws(() => db.setSpaceCapabilityWhitelist("missing-space", { enabledSkills: null, enabledMcpProviders: null }), /空间不存在/);

    console.log("workspace-capability-whitelist: PASS (project A/B isolation, space intersection, null default, Dots bypass, legacy JSON)");
  } finally {
    await fixture.close();
    db.close();
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
