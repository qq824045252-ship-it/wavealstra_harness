import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOTS_TASK_ID } from "../src/shared/dots";
import { DOTS_RESIDENT_MANAGE, normalizeDotsSettings, type DotsSettings } from "../src/shared/dots-settings";
import { withDurableExecution } from "../src/main/agent/durable/DurableExecutionContext";
import { dotsResidentExtension } from "../src/main/dots/DotsResidentExtension";
import { QuickDropResident } from "../src/main/dots/residents/QuickDropResident";
import { discoverImapServer } from "../src/main/dots/residents/ImapCaldavResident";

let settings = normalizeDotsSettings({});
const readLaterItems: Array<{ id: string; url: string; status: string }> = [];
const renewals: Array<{ id: string; title: string }> = [];
const todos: Array<{ id: string; title: string; body: string }> = [];
const myGitHubRepos = [
  { fullName: "wavealstra/harness", private: false, description: "主仓库" },
  { fullName: "WaveAlstra/MyBuddy-Demo", private: true },
  { fullName: "wavealstra/remote", private: false },
  { fullName: "wavealstra/website", private: true, description: "官网" },
];

const repoRoot = mkdtempSync(join(tmpdir(), "mybuddy-dots-manage-"));
mkdirSync(join(repoRoot, ".git"), { recursive: true });
writeFileSync(
  join(repoRoot, ".git", "config"),
  '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/wavealstra/mybuddy-demo.git\n',
);

function getManageTool() {
  const registered = new Map<string, { execute: (id: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<{ details: Record<string, unknown> }> }>();
  const quickDrop = new QuickDropResident({ settings: () => settings.quickDrop });
  const factory = dotsResidentExtension({
    discovery: {} as never,
    google: {} as never,
    quickDrop,
    manage: {
      updateSettings: async (patch) => {
        settings = normalizeDotsSettings({ ...settings, ...patch }, settings);
        return settings as Partial<DotsSettings>;
      },
      listRenewals: () => renewals,
      discoverImapServer: email => discoverImapServer(email, {
        resolveSrv: async () => [],
        resolveMx: async (domain) => domain === "clairvoyancesys.com" ? [{ exchange: "mxbiz1.qq.com", priority: 5 }] : [],
        lookup: async () => { throw new Error("nx"); },
      }),
      listMyGitHubRepos: async () => myGitHubRepos,
      enqueueReadLater: (url) => {
        const existing = readLaterItems.find((i) => i.url === url);
        if (existing) return { duplicate: true, item: existing };
        const item = { id: `rl-${readLaterItems.length + 1}`, url, status: "queued" };
        readLaterItems.push(item);
        return { duplicate: false, item };
      },
      createRenewal: (input) => {
        const row = { id: `ren-${renewals.length + 1}`, title: input.title };
        renewals.push(row);
        return row;
      },
      removeRenewal: (id) => {
        const idx = renewals.findIndex((r) => r.id === id);
        if (idx >= 0) renewals.splice(idx, 1);
      },
      saveQuickDropTodo: async (input) => {
        const item = { id: `todo-${todos.length + 1}`, title: input.title, body: input.body };
        todos.push(item);
        return { id: item.id, title: item.title };
      },
      workspaceDirs: () => [{ name: "DemoRepo", path: repoRoot }],
    },
  }, () => settings);

  factory({
    registerTool: (def: { name: string; execute: (id: string, input: Record<string, unknown>, signal: AbortSignal) => Promise<{ details: Record<string, unknown> }> }) => {
      registered.set(def.name, def);
    },
  } as never);

  const tool = registered.get(DOTS_RESIDENT_MANAGE);
  assert.ok(tool, "dots_resident_manage must be registered when manage ports are provided");
  return tool!;
}

function runManage(text: string, input: Record<string, unknown>, inputId = "user-msg-1") {
  const tool = getManageTool();
  return withDurableExecution({
    execution: { taskId: DOTS_TASK_ID, executionId: "exec", assistantMessageId: "asst" },
    cwd: process.cwd(),
    runId: "run",
    sourceUserMessageId: inputId,
    sourceDisplayText: text,
  } as never, () => tool.execute("call-1", input, new AbortController().signal));
}

try {
  // 1. Weather add & deduplicate & remove
  const w1 = await runManage("帮我把上海加进天气监控", { action: "weather_add_city", name: "上海" });
  assert.equal(w1.details.ok, true);
  assert.equal(settings.weather.enabled, true);
  assert.equal(settings.weather.cities.length, 1);
  const w2 = await runManage("再加一次上海", { action: "weather_add_city", name: "上海" });
  assert.equal(w2.details.alreadyExists, true);
  assert.equal(settings.weather.cities.length, 1);
  await runManage("移除上海天气", { action: "weather_remove_city", name: "上海" });
  assert.equal(settings.weather.cities.length, 0);

  // 2. GitHub URL & SSH normalization
  const g1 = await runManage("盯着这个仓库", { action: "github_add_repo", target: "https://github.com/qq824045252-ship-it/wavealstra_harness.git" });
  assert.equal(g1.details.added, "qq824045252-ship-it/wavealstra_harness");
  const g2 = await runManage("SSH 格式也支持", { action: "github_add_repo", target: "git@github.com:octocat/Hello-World.git" });
  assert.equal(g2.details.added, "octocat/Hello-World");
  assert.equal(settings.github.enabled, true);

  // 3. Read later + Renewal + QuickDrop -> todo
  const rl = await runManage("晚点看这个", { action: "read_later_enqueue", target: "https://example.com/post" });
  assert.equal(rl.details.duplicate, false);
  assert.equal(settings.readLater.enabled, true);

  const rn = await runManage("记一下域名续费", { action: "renewal_add", name: "wavealstra.com", category: "domain", dueDate: "2026-12-31", cycle: "yearly", amount: 88 });
  assert.equal(rn.details.ok, true);
  assert.equal(renewals.length, 1);
  await runManage("按名字删掉到期项", { action: "renewal_remove", target: "wavealstra.com" });
  assert.equal(renewals.length, 0);

  const qd = await runManage("随手记", { action: "quick_drop", target: "记得周五把合同寄出去" });
  assert.equal(qd.details.target, "todo");
  assert.equal(todos.length, 1);

  // 4. Discover git repos from bound workspaces & auto-apply
  const disc = await runManage("自动扫描我工作空间里的仓库并接入", { action: "discover_git_repos", apply: true });
  assert.equal(disc.details.addedLocal, 1);
  assert.equal(disc.details.addedGitHub, 1);
  assert(settings.workspaceHygiene.repos.some((r) => r.path === repoRoot));
  assert(settings.multiRepoPulse.repos.some((r) => r.path === repoRoot));
  assert(settings.github.repos.some((r) => r.repo === "wavealstra/mybuddy-demo"));

  // 4b. IMAP account auto-inference (consumer preset + enterprise MX) & removal
  const im1 = await runManage("帮我加一下 QQ 邮箱", { action: "imap_add_account", target: "alice@qq.com" });
  assert.equal(im1.details.ok, true);
  assert.equal(im1.details.detectedBy, "preset");
  assert.equal(settings.imap.enabled, true);
  assert.equal(settings.imap.accounts[0]?.imap.host, "imap.qq.com");
  const im2 = await runManage("加公司邮箱", { action: "imap_add_account", target: "luohongbin@clairvoyancesys.com" });
  assert.equal(im2.details.ok, true);
  assert.equal(im2.details.detectedBy, "mx");
  assert.equal(settings.imap.accounts[1]?.imap.host, "imap.exmail.qq.com");
  await runManage("删掉 QQ 邮箱", { action: "imap_remove_account", target: "alice@qq.com" });
  await runManage("删掉公司邮箱", { action: "imap_remove_account", target: "luohongbin@clairvoyancesys.com" });
  assert.equal(settings.imap.accounts.length, 0);

  // 5. github_list_my_repos: list-only, apply & the 20-repo cap
  const listed = await runManage("看看我 GitHub 上有哪些仓库", { action: "github_list_my_repos" });
  assert.equal(listed.details.applied, false);
  assert.equal((listed.details.repos as unknown[]).length, myGitHubRepos.length);
  assert.equal(settings.github.repos.length, 3);

  settings = normalizeDotsSettings({ ...settings, github: { ...settings.github, enabled: false } }, settings);
  const applied = await runManage("把我 GitHub 自己的仓库加进来", { action: "github_list_my_repos", apply: true });
  assert.equal(applied.details.addedCount, 3);
  assert.equal(settings.github.enabled, true);
  assert.equal(settings.github.repos.length, 6);
  assert.equal(settings.github.repos.filter((r) => r.repo.toLowerCase() === "wavealstra/mybuddy-demo").length, 1);

  settings = normalizeDotsSettings({ ...settings, github: { ...settings.github,
    repos: Array.from({ length: 19 }, (_, i) => ({ id: `pre-${i}`, repo: `preset/repo-${i}` })) } }, settings);
  const capped = await runManage("把剩下的也加进来", { action: "github_list_my_repos", apply: true });
  assert.equal(capped.details.addedCount, 1);
  assert.equal(settings.github.repos.length, 20);

  // 6. Reject automatic background input & explicit user denial
  await assert.rejects(
    () => runManage("加个城市", { action: "weather_add_city", name: "北京" }, "cron-00000000-0000-0000-0000-000000000000-input"),
    /只响应用户在本对话里的明确要求/,
  );
  await assert.rejects(
    () => runManage("先不要查也别加", { action: "weather_add_city", name: "北京" }),
    /先不要操作/,
  );

  console.log("PASS dots-resident-manage-test (6/6 groups)");
} finally {
  rmSync(repoRoot, { recursive: true, force: true });
}
