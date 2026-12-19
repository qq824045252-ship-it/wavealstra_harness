import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";

// Windows 下 realpathSync 可能保留 8.3 短路径（RUNNER~1），而 fs.promises.realpath /
// realpathSync.native 返回长路径；统一用 native 形式避免同一文件字符串比较失败。
const canonicalRealpath = (target: string): string => realpathSync.native(target);
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { DURABLE_ARTIFACT_ENTRY_KIND } from "../src/main/agent/durable/DurableArtifactReceipt";
import {
  findDurableArtifactSnapshot,
  findRelocatedWorkspaceFile,
  resolveArtifactSystemOpenTarget,
} from "../src/main/artifact/ArtifactSystemOpen";
import type { ArtifactDescriptor } from "../src/shared/artifact-types";

function descriptor(root: string, entryFile: string, extra: Partial<ArtifactDescriptor> = {}): ArtifactDescriptor {
  return {
    id: "artifact-1",
    taskId: "task-1",
    kind: "office",
    source: { type: "workspace-file", entryFile, rootDir: root },
    version: 1,
    capabilities: { originalKind: "xlsx" },
    title: entryFile.split("/").pop(),
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function serviceFor(descriptor: ArtifactDescriptor, directPath: string | null) {
  return {
    get: (id: string) => (id === descriptor.id ? descriptor : null),
    entryPathOf: (id: string) => (id === descriptor.id ? directPath : null),
  };
}

async function run(): Promise<void> {
  const base = canonicalRealpath(mkdtempSync(join(tmpdir(), "artifact-system-open-")));
  try {
    // 1) 文件被 mv 到工作区子目录后，按 basename 原地找回，而不是报旧路径不存在。
    const root = join(base, "workspace");
    const nested = join(root, "附件", "03_计算底稿");
    mkdirSync(nested, { recursive: true });
    const original = join(root, "报告.xlsx");
    const relocated = join(nested, "报告.xlsx");
    writeFileSync(relocated, "relocated bytes");
    const moved = descriptor(root, original);
    assert.equal(await findRelocatedWorkspaceFile(root, "报告.xlsx"), canonicalRealpath(relocated));
    const movedTarget = await resolveArtifactSystemOpenTarget({
      artifacts: serviceFor(moved, null),
      artifactId: moved.id,
      durableDirectory: null,
    });
    assert.deepEqual(movedTarget, { kind: "file", path: canonicalRealpath(relocated) });

    // 2) 当前文件仍在时直接打开当前文件（优先于迁移搜索与保存版本）。
    const direct = join(root, "当前.pdf");
    writeFileSync(direct, "current bytes");
    const directDescriptor = descriptor(root, direct);
    const directTarget = await resolveArtifactSystemOpenTarget({
      artifacts: serviceFor(directDescriptor, canonicalRealpath(direct)),
      artifactId: directDescriptor.id,
      durableDirectory: null,
    });
    assert.deepEqual(directTarget, { kind: "file", path: canonicalRealpath(direct) });

    // 3) 工作区已找不到文件时，回退到 durable 注册时捕获的不可变保存版本。
    const missingRoot = join(base, "missing-workspace");
    mkdirSync(missingRoot, { recursive: true });
    const missingOriginal = join(missingRoot, "移走的交付.docx");
    const content = "saved docx bytes";
    const digest = createHash("sha256").update(content).digest("hex");
    const durableDirectory = join(missingRoot, "durable");
    const artifactsDirectory = join(durableDirectory, "artifacts");
    mkdirSync(artifactsDirectory, { recursive: true });
    const snapshotPath = join(artifactsDirectory, `${digest}.docx`);
    writeFileSync(snapshotPath, content);
    const durable = new Database(join(durableDirectory, "durable.sqlite"));
    durable.exec("CREATE TABLE entries (id INTEGER PRIMARY KEY, record TEXT NOT NULL)");
    durable.prepare("INSERT INTO entries (id, record) VALUES (?, ?)").run(1, JSON.stringify({
      kind: DURABLE_ARTIFACT_ENTRY_KIND,
      data: {
        cwd: missingRoot,
        path: missingOriginal,
        digest,
        sizeBytes: Buffer.byteLength(content),
        snapshotPath,
        registeredAt: 1000,
        toolCallId: "call-1",
        toolTaskId: 1,
        toolConversationId: 1,
        inputIds: [1],
        explicitlyRegistered: true,
      },
    }));
    durable.close();
    const missing = descriptor(missingRoot, missingOriginal, {
      kind: "office",
      title: "移走的交付.docx",
      createdByToolCallId: "call-1",
    });
    const saved = findDurableArtifactSnapshot(durableDirectory, missing);
    assert.deepEqual(saved, { snapshotPath, name: "移走的交付.docx" });
    const snapshotTarget = await resolveArtifactSystemOpenTarget({
      artifacts: serviceFor(missing, null),
      artifactId: missing.id,
      durableDirectory,
    });
    assert.deepEqual(snapshotTarget, { kind: "snapshot", snapshotPath, name: "移走的交付.docx" });

    console.log("ArtifactSystemOpen resolver tests passed");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

void run();
