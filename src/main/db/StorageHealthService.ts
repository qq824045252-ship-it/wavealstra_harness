import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { AppDatabase } from "./AppDatabase";
import type {
  StorageCleanupResultDto,
  StorageCompactResultDto,
  StorageHealthBucketDto,
  StorageHealthReportDto,
} from "../../shared/agent-ipc";

function safeStatSize(targetPath: string): number {
  try {
    if (!existsSync(targetPath)) return 0;
    const st = statSync(targetPath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function measureDirectory(dirPath: string): { bytes: number; fileCount: number } {
  if (!existsSync(dirPath)) return { bytes: 0, fileCount: 0 };
  let bytes = 0;
  let fileCount = 0;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const fullPath = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        bytes += safeStatSize(fullPath);
        fileCount += 1;
      }
    }
  }
  return { bytes, fileCount };
}

function measureDatabaseFiles(dbPath: string): { bytes: number; fileCount: number } {
  if (!dbPath || dbPath === ":memory:") return { bytes: 0, fileCount: 0 };
  let bytes = 0;
  let fileCount = 0;
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = `${dbPath}${suffix}`;
    if (!existsSync(file)) continue;
    bytes += safeStatSize(file);
    fileCount += 1;
  }
  return { bytes, fileCount };
}

/**
 * Inspect disk usage inside `~/.mybuddy/` (or a test root) without mutating any file.
 */
export function inspectMyBuddyStorage(rootDir: string, dbPath: string): StorageHealthReportDto {
  const dbMetrics = measureDatabaseFiles(dbPath);
  const dbBackupsMetrics = measureDirectory(join(rootDir, "db-backups"));
  const legacyBackupsMetrics = measureDirectory(join(rootDir, "backups"));
  const logsMetrics = measureDirectory(join(rootDir, "logs"));
  const durableMetrics = measureDirectory(join(rootDir, "durable"));
  const pluginsMetrics = measureDirectory(join(rootDir, "plugins"));

  const buckets: StorageHealthBucketDto[] = [
    {
      key: "database",
      label: "主数据库（app.db / WAL）",
      path: dbPath,
      bytes: dbMetrics.bytes,
      fileCount: dbMetrics.fileCount,
      cleanable: false,
      note: "可通过下方「压缩数据库」回收碎片空间",
    },
    {
      key: "legacyBackups",
      label: "旧版历史文件备份（backups/）",
      path: join(rootDir, "backups"),
      bytes: legacyBackupsMetrics.bytes,
      fileCount: legacyBackupsMetrics.fileCount,
      cleanable: legacyBackupsMetrics.fileCount > 0,
      note: "旧版本遗留的只读备份，当前版本不再写入，可安全清理",
    },
    {
      key: "dbBackups",
      label: "数据库升级保底备份（db-backups/）",
      path: join(rootDir, "db-backups"),
      bytes: dbBackupsMetrics.bytes,
      fileCount: dbBackupsMetrics.fileCount,
      cleanable: false,
      note: "Schema 不兼容重建前自动保留，最多保留最近 5 份",
    },
    {
      key: "durable",
      label: "会话持久化（durable/）",
      path: join(rootDir, "durable"),
      bytes: durableMetrics.bytes,
      fileCount: durableMetrics.fileCount,
      cleanable: false,
      note: "任务对话与断点状态",
    },
    {
      key: "logs",
      label: "运行日志（logs/）",
      path: join(rootDir, "logs"),
      bytes: logsMetrics.bytes,
      fileCount: logsMetrics.fileCount,
      cleanable: false,
      note: "已按天自动轮转，默认保留 7 份",
    },
    {
      key: "plugins",
      label: "插件与技能（plugins/）",
      path: join(rootDir, "plugins"),
      bytes: pluginsMetrics.bytes,
      fileCount: pluginsMetrics.fileCount,
      cleanable: false,
      note: "已安装的本地技能与专家插件",
    },
  ];

  const totalBytes = buckets.reduce((sum, bucket) => sum + bucket.bytes, 0);
  return {
    rootDir,
    totalBytes,
    buckets,
    checkedAt: Date.now(),
  };
}

/**
 * Remove only legacy read-only backups under `<rootDir>/backups/`.
 * Strictly verifies target containment inside `rootDir` before deletion.
 */
export function cleanLegacyBackups(rootDir: string): StorageCleanupResultDto {
  const normalizedRoot = resolve(rootDir);
  const targetDir = resolve(normalizedRoot, "backups");
  const rel = relative(normalizedRoot, targetDir);
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error("无效的备份目录路径");
  }
  if (!existsSync(targetDir)) {
    return { removedFiles: 0, freedBytes: 0 };
  }
  const before = measureDirectory(targetDir);
  for (const entry of readdirSync(targetDir)) {
    rmSync(join(targetDir, entry), { recursive: true, force: true });
  }
  return {
    removedFiles: before.fileCount,
    freedBytes: before.bytes,
  };
}

/**
 * Run WAL checkpoint (TRUNCATE) and SQLite VACUUM to reclaim freed pages.
 */
export function compactDatabase(db: AppDatabase, dbPath: string): StorageCompactResultDto {
  const beforeBytes = measureDatabaseFiles(dbPath).bytes;
  db.connection.pragma("wal_checkpoint(TRUNCATE)");
  db.connection.exec("VACUUM");
  db.connection.pragma("wal_checkpoint(TRUNCATE)");
  const afterBytes = measureDatabaseFiles(dbPath).bytes;
  return {
    beforeBytes,
    afterBytes,
    freedBytes: Math.max(0, beforeBytes - afterBytes),
  };
}
