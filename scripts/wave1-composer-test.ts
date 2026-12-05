/**
 * Wave 1-B：草稿持久化（LRU 50）与 ↑/↓ 回溯边界。
 *
 * 用一个最小 localStorage 替身，避免依赖浏览器环境。
 */
class MemoryStorage {
  private readonly map = new Map<string, string>();
  get length(): number { return this.map.size; }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  setItem(key: string, value: string): void { this.map.set(key, value); }
  removeItem(key: string): void { this.map.delete(key); }
  clear(): void { this.map.clear(); }
}

(globalThis as unknown as { localStorage: MemoryStorage }).localStorage = new MemoryStorage();

const { DRAFT_LIMIT, RECALL_LIMIT, draftScopes, dropDraft, persistDraft, recallStep, restoreDraft } =
  await import("../src/renderer/src/lib/composerRecall");
const { fuzzyScore, rankEntries } = await import("../src/renderer/src/lib/quickSwitcher");

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

persistDraft("task-a", "写到一半");
check("草稿能读回", restoreDraft("task-a") === "写到一半");
check("不同作用域互不影响", restoreDraft("task-b") === "");

persistDraft("task-a", "   ");
check("清空后不再保存", restoreDraft("task-a") === "" && !draftScopes().includes("task-a"));

persistDraft("task-a", "again");
dropDraft("task-a");
check("丢弃草稿", restoreDraft("task-a") === "");

for (let index = 0; index < DRAFT_LIMIT + 5; index += 1) persistDraft(`scope-${index}`, `draft ${index}`, 1_000 + index);
const scopes = draftScopes();
check("最多保留 50 条", scopes.length === DRAFT_LIMIT);
check("淘汰最久没碰的那条", !scopes.includes("scope-0") && !scopes.includes("scope-4"));
check("最近写入的仍在", scopes.includes(`scope-${DRAFT_LIMIT + 4}`));

persistDraft("scope-10", "re-touched", 9_999);
persistDraft("scope-new", "new", 10_000);
check("重新触碰过的不会被立刻淘汰", draftScopes().includes("scope-10") && draftScopes().length === DRAFT_LIMIT);

const entries = ["最新一条", "第二条", "第三条"];
check("首次按 ↑ 回到最近一条", recallStep(entries, -1, "up") === 0);
check("再按 ↑ 继续往前", recallStep(entries, 0, "up") === 1);
check("到顶后停住", recallStep(entries, entries.length - 1, "up") === entries.length - 1);
check("按 ↓ 往回走", recallStep(entries, 2, "down") === 1);
check("从第一条按 ↓ 回到草稿", recallStep(entries, 0, "down") === -1);
check("没有历史时停在草稿", recallStep([], -1, "up") === -1);
const many = Array.from({ length: 40 }, (_, index) => `第 ${index} 条`);
check("只回溯最近 20 条", recallStep(many, RECALL_LIMIT - 1, "up") === RECALL_LIMIT - 1);

// Ctrl+K 匹配：前缀命中排前、子序列命中仍能找到、无命中排除。
const switcherEntries = [
  { id: "1", label: "修复侧边栏折叠", kind: "task" as const },
  { id: "2", label: "侧边栏置顶设计", kind: "task" as const },
  { id: "3", label: "MyBuddy Dots", kind: "dots" as const, hint: "收件箱与待办" },
  { id: "4", label: "升级依赖", kind: "task" as const, hint: "研发" },
];
check("空查询按原顺序给前 8 条", rankEntries(switcherEntries, "").map(item => item.id).join(",") === "1,2,3,4");
check("前缀命中排第一", rankEntries(switcherEntries, "修复")[0]!.id === "1");
check("子序列也能命中", rankEntries(switcherEntries, "侧折")[0]!.id === "1");
check("按 hint 也能搜到", rankEntries(switcherEntries, "收件箱")[0]!.id === "3");
check("无命中返回空", rankEntries(switcherEntries, "zzzz").length === 0);
check("没有命中字符时分数为 null", fuzzyScore("abc", "cba") === null);
check("连续命中优于离散命中", (fuzzyScore("侧栏", "侧栏折叠") ?? 99) < (fuzzyScore("侧栏", "侧边栏") ?? 99));

console.log(`\nwave1-composer: ${passed} checks PASS`);
