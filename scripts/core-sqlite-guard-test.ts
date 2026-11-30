/**
 * Core SQLite guard ratchet.
 *
 * Core 模式下 AppDatabase 不持有本地 SQLite 连接，任何 `db.connection` 直连都会抛
 * 「此操作仍依赖本地 SQLite，Core 数据库要求使用领域 IPC」。本用例把当前仍直连的
 * 位置冻结成基线：新增或扩散的直连会让门禁失败，删除直连后可用 --update 收紧基线。
 *
 * 这是"未迁移面"的棘轮，不是迁移完成的证明：基线里的每一条都仍需按子系统迁到领域 IPC。
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = existsSync(join(process.cwd(), "src", "main"))
  ? process.cwd()
  : resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE_ROOT = join(ROOT, "src", "main");
const BASELINE_PATH = join(ROOT, "scripts", "core-sqlite-guard-baseline.json");
const UPDATE = process.argv.includes("--update");

const USAGE = /\bdb\.connection\b/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (name.endsWith(".ts") && !name.endsWith(".d.ts")) out.push(path);
  }
  return out;
}

function countDirectConnections(): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of walk(SOURCE_ROOT)) {
    const text = readFileSync(file, "utf8");
    let count = 0;
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) continue;
      if (USAGE.test(line)) count++;
    }
    if (count > 0) counts.set(relative(ROOT, file).replaceAll("\\", "/"), count);
  }
  return counts;
}

function readBaseline(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Record<string, number>;
  } catch {
    return {};
  }
}

const current = countDirectConnections();
const baseline = readBaseline();

if (UPDATE) {
  const next: Record<string, number> = {};
  for (const key of [...current.keys()].sort()) next[key] = current.get(key)!;
  writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`[core-sqlite-guard] 已更新基线：${Object.keys(next).length} 个文件，${Object.values(next).reduce((a, b) => a + b, 0)} 处直连。`);
  process.exit(0);
}

const added: string[] = [];
for (const [file, count] of current) {
  const allowed = baseline[file] ?? 0;
  if (count > allowed) added.push(`${file}: ${allowed} → ${count}`);
}
const missingBaseline = Object.keys(baseline).filter((file) => !current.has(file));
const decreased = [...current].filter(([file, count]) => (baseline[file] ?? 0) > count);

if (added.length) {
  console.error("[core-sqlite-guard] 新增了本地 SQLite 直连（Core 模式下会抛守卫错误）：");
  for (const entry of added) console.error(`  - ${entry}`);
  console.error("请改用领域 IPC / RuntimeAuditReader；确属既有基线调整才可运行 --update。");
  process.exit(1);
}

if (missingBaseline.length) {
  console.log(`[core-sqlite-guard] ${missingBaseline.length} 个基线文件已不再直连，可运行 --update 收紧基线。`);
}
if (decreased.length) console.log(`[core-sqlite-guard] 有 ${decreased.length} 个文件直连数量下降，可运行 --update 收紧基线。`);

console.log(`[core-sqlite-guard] OK：${current.size} 个文件仍在基线内，未新增直连。`);
