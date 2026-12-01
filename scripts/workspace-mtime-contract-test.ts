/**
 * workspace-mtime-contract —— 文件元数据只有一个口径：Core 的 snapshot。
 *
 * 背景：DuckDB 时代有 TS 侧二次 stat 的习惯；迁到 Core 后 `Scan::Snapshot` 已经
 * 一次遍历就返回 `[相对路径, size, mtimeMs]`（workspace_scan.rs:130-137）。这条用例
 * 把「mtime 必须走到消费方」钉住，避免将来为了「最近变更」再给 Node::File 加一套
 * 字段、或者在 TS 侧补一次 stat。
 *
 * 同时确认 `tree` 只负责展示结构、不带元数据——它本来也不需要。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotWorkspace, listWorkspaceFiles } from "../src/main/workspace/WorkspaceService";

const root = mkdtempSync(join(tmpdir(), "workspace-mtime-"));
mkdirSync(join(root, "sub"));
writeFileSync(join(root, "a.txt"), "hello");
writeFileSync(join(root, "sub", "b.txt"), "world");

let passed = 0;
const ok = (label: string, check: () => void): void => {
  try { check(); } catch (error) { throw new Error(`断言失败：${label}`, { cause: error }); }
  passed += 1;
  console.log(`  ✓ ${label}`);
};

/** 模拟 Core 的 snapshot 回复：一次遍历就带 size 与 mtime。 */
const fakeReader = {
  workspaceScan: async (query: { kind: string }) => query.kind === "snapshot"
    ? {
        kind: "snapshot" as const,
        files: [["a.txt", 5, 1_700_000_000_000], ["sub/b.txt", 5, 1_700_000_001_000]] as Array<[string, number, number]>,
      }
    : { kind: "tree" as const, nodes: [{ kind: "file" as const, name: "a.txt" }] },
} as never;

// 1) 快照的版本串必须同时含 size 与 mtime：只比 size 会漏掉「同大小改写」。
const snapshot = await snapshotWorkspace(root, fakeReader);
ok("两个文件都进快照", () => assert.equal(snapshot.size, 2));
ok("版本串 = size:mtimeMs", () => assert.match(snapshot.get(join(root, "a.txt")) ?? "", /^5:1700000000000$/));
ok("不同 mtime 产生不同版本", () => assert.match(snapshot.get(join(root, "sub", "b.txt")) ?? "", /^5:1700000001000$/));

// 2) 同名不同 mtime 的两个文件版本必须不同（只比 size 时它们会相等）。
ok("同 size 不同 mtime 仍可区分（防止漏判改写）",
  () => assert.notEqual(snapshot.get(join(root, "a.txt")), snapshot.get(join(root, "sub", "b.txt"))));

// 3) tree 只带结构，不带元数据——展示用，不需要 mtime。
const tree = await listWorkspaceFiles(root, 2, fakeReader);
ok("tree 仍返回展示节点", () => assert.equal(tree[0]?.name, "a.txt"));
ok("tree 节点不带 mtime（口径唯一）",
  () => assert.equal((tree[0] as unknown as { mtime?: number }).mtime, undefined));

// 4) 没有 Core 时退回本地实现，仍然产出 size:mtime 版本。
const local = await snapshotWorkspace(root, undefined);
ok("本地回退也能产出快照", () => assert.equal(local.size, 2));
ok("本地回退同样是 size:mtime", () => assert.match(local.get(join(root, "a.txt")) ?? "", /^\d+:\d+(\.\d+)?$/));

console.log(`workspace-mtime-contract: passed=${passed}`);
