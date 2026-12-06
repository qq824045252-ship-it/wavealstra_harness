import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "../src/renderer/src/types";
import { extractMessageSearchText, findMatchingMessages } from "../src/renderer/src/lib/chatFind";
import { buildCleanExportFilename, exportTaskToCleanMarkdown } from "../src/renderer/src/lib/exportTaskMarkdown";
import { cleanLegacyBackups, inspectMyBuddyStorage } from "../src/main/db/StorageHealthService";

function makeMessage(partial: Partial<ChatMessage> & { id: string; role: "user" | "assistant" }): ChatMessage {
  return {
    blocks: [],
    timestamp: 1_700_000_000_000,
    ...partial,
  } as ChatMessage;
}

// 1. In-conversation Ctrl+F search (chatFind)
{
  const messages: ChatMessage[] = [
    makeMessage({
      id: "m1",
      role: "user",
      blocks: [{ type: "text", text: "排查 SQLite WAL 锁表报错 SQLITE_BUSY" }],
    }),
    makeMessage({
      id: "m2",
      role: "assistant",
      blocks: [
        { type: "thinking", text: "internal thought about sqlite_busy" },
        { type: "tool", toolCall: { id: "t1", tool: "bash", summary: "run sqlite check", detail: "PRAGMA busy_timeout", status: "success" } },
        { type: "text", text: "建议设置 busy_timeout，并检查 SQLITE_BUSY 触发路径。" },
      ],
    }),
  ];
  assert.equal(findMatchingMessages(messages, "").length, 0);
  const hits = findMatchingMessages(messages, "sqlite_busy");
  assert.equal(hits.length, 2);
  assert.equal(hits[0].messageId, "m1");
  assert.equal(hits[0].matchCount, 1);
  assert.equal(hits[1].messageId, "m2");
  assert.equal(hits[1].matchCount, 2);
  assert(extractMessageSearchText(messages[1]).includes("busy_timeout"));
}

// 2. Clean Markdown export (exportTaskMarkdown)
{
  assert.equal(buildCleanExportFilename('  My:Bad/Title*?"<>|  '), "My-Bad-Title.md");
  assert.equal(buildCleanExportFilename("   "), "mybuddy-task.md");

  const messages: ChatMessage[] = [
    makeMessage({
      id: "u1",
      role: "user",
      blocks: [{ type: "text", text: "帮我总结这次改动" }],
    }),
    makeMessage({
      id: "a1",
      role: "assistant",
      blocks: [
        { type: "thinking", text: "secret internal reasoning should not appear" },
        { type: "tool", toolCall: { id: "t1", tool: "read", summary: "read foo.ts", detail: '{"path":"foo.ts"}', status: "success" } },
        { type: "text", text: "已完成 7 项基础体验补丁。" },
        { type: "file_table", title: "变更清单", rows: [{ file: "src/main/db/AppDatabase.ts", summary: "升级保底备份与 FTS5" }] },
      ],
    }),
  ];

  const md = exportTaskToCleanMarkdown({
    title: "MyBuddy 体验补丁",
    messages,
    exportedAt: new Date(2026, 11, 6, 8, 30),
  });
  assert(md.includes("# MyBuddy 体验补丁"));
  assert(md.includes("## 提问 1"));
  assert(md.includes("## 回复 1"));
  assert(md.includes("已完成 7 项基础体验补丁。"));
  assert(md.includes("src/main/db/AppDatabase.ts"));
  assert(!md.includes("secret internal reasoning"), "thinking block must be stripped");
  assert(!md.includes('{"path":"foo.ts"}'), "raw tool JSON must be stripped");
}

// 3. StorageHealthService inspection & safe legacy backup cleanup
{
  const root = mkdtempSync(join(tmpdir(), "mybuddy-storage-health-"));
  try {
    const dbPath = join(root, "app.db");
    writeFileSync(dbPath, "sqlite-bytes-123456");
    mkdirSync(join(root, "backups", "task-1"), { recursive: true });
    writeFileSync(join(root, "backups", "task-1", "old.bak"), "legacy-backup-data");
    mkdirSync(join(root, "db-backups", "app.db.v35.20261206"), { recursive: true });
    writeFileSync(join(root, "db-backups", "app.db.v35.20261206", "app.db"), "keep-me");
    mkdirSync(join(root, "logs"), { recursive: true });
    writeFileSync(join(root, "logs", "main-20261206.log"), "log-entry");

    const before = inspectMyBuddyStorage(root, dbPath);
    const legacyBucket = before.buckets.find((b) => b.key === "legacyBackups");
    assert(legacyBucket && legacyBucket.cleanable && legacyBucket.fileCount === 1);
    assert(before.totalBytes > 0);

    const cleaned = cleanLegacyBackups(root);
    assert.equal(cleaned.removedFiles, 1);
    assert(cleaned.freedBytes > 0);

    // Ensure db-backups and logs are untouched
    assert(existsSync(join(root, "db-backups", "app.db.v35.20261206", "app.db")));
    assert(existsSync(join(root, "logs", "main-20261206.log")));

    const after = inspectMyBuddyStorage(root, dbPath);
    const legacyAfter = after.buckets.find((b) => b.key === "legacyBackups");
    assert(legacyAfter && !legacyAfter.cleanable && legacyAfter.fileCount === 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log("PASS quiet-ux-7-patch-test (3/3 groups)");
