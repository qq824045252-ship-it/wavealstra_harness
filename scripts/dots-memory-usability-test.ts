import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppDatabase } from "../src/main/db/AppDatabase";
import { MemoryService } from "../src/main/memory/MemoryService";
import { groundDotsClaim } from "../src/main/memory/DotsRevisionSource";
import { DOTS_TASK_ID } from "../src/shared/dots";

const root = mkdtempSync(join(tmpdir(), "mybuddy-dots-usability-"));
const db = new AppDatabase(join(root, "app.db"));

try {
  db.openDots();
  const memory = new MemoryService(db, { semantic: false });
  const now = Date.now();

  // 1. Generic rules mentioning "项目 / 客户 / 任务" must NOT be misclassified as unresolved
  const projectPref = memory.createFromTask({
    kind: "preference",
    title: "项目进度汇报方式",
    content: "以后汇报项目进度先给结论，再列阻塞项。",
    scopeType: "task",
    scopeId: DOTS_TASK_ID,
    sourceTaskId: DOTS_TASK_ID,
  }, { messageId: "m-1", text: "以后汇报项目进度先给结论，再列阻塞项。", createdAt: now });
  assert.equal(projectPref.metadata.dotsApplicability, undefined, "generic project preference should not be unresolved");

  const clientRule = memory.createFromTask({
    kind: "constraint",
    title: "客户邮件语言",
    content: "跟客户发邮件统一使用英文。",
    scopeType: "global",
    sourceTaskId: DOTS_TASK_ID,
  }, { messageId: "m-2", text: "记住，跟客户发邮件统一使用英文。", createdAt: now + 1 });
  assert.equal(clientRule.scopes.some((s) => s.scopeType === "global"), true, "explicit remember rule writes to global cleanly");
  assert.equal(clientRule.metadata.dotsApplicability, undefined);

  // 2. First-person "我认为" must remain stance=statement (not hearsay reported)
  const firstPerson = groundDotsClaim(
    { kind: "preference", title: "代码评审顺序", content: "我认为代码评审先看架构边界。" },
    { messageId: "m-3", text: "我认为代码评审先看架构边界。", createdAt: now + 2 },
  );
  assert.ok(firstPerson);
  assert.equal(firstPerson!.stance, "statement");
  assert.equal(firstPerson!.kind, "preference");

  // Third-person attribution still downgrades to reported
  const thirdPerson = groundDotsClaim(
    { kind: "preference", title: "评审顺序", content: "张三认为代码评审先看格式。" },
    { messageId: "m-4", text: "张三认为代码评审先看格式。", createdAt: now + 3 },
  );
  assert.ok(thirdPerson);
  assert.equal(thirdPerson!.stance, "reported");

  // 3. Demonstrative unnamed project/customer references STILL stay unresolved (safety invariant preserved)
  const unnamedLocal = groundDotsClaim(
    { kind: "preference", title: "搜索顺序", content: "这个项目的搜索先看官网。" },
    { messageId: "m-5", text: "这个项目的搜索先看官网。", createdAt: now + 4 },
  );
  assert.deepEqual(unnamedLocal?.applicability, { kind: "unresolved", name: "" });

  // 4. Punctuation-tolerant sourceQuote matching & >1200 char message no longer abort writes
  const longText = "以后写周报都用要点列表。" + "补充背景说明。".repeat(220);
  const longSaved = memory.createFromTask({
    kind: "preference",
    title: "周报格式",
    content: "以后写周报都用要点列表",
    scopeType: "task",
    scopeId: DOTS_TASK_ID,
    sourceTaskId: DOTS_TASK_ID,
  }, { messageId: "m-6", text: longText, createdAt: now + 5 }, "以后写周报都用要点列表");
  assert.equal(longSaved.content, "以后写周报都用要点列表。");

  console.log("PASS: dots-memory-usability-test");
} finally {
  db.close();
  rmSync(root, { recursive: true, force: true });
}
