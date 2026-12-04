/**
 * PR 0 performance baseline. Run with:
 *   pnpm run perf:electron-baseline
 * Every measurement is repeated and reported as p50/p95 so later PRs can print
 * a Before -> After table from the same script.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "mybuddy-perf-baseline-"));
process.env.USERPROFILE = root;
process.env.HOME = root;
process.env.MYBUDDY_PERF_DISABLE_STARTUP = "1";
mkdirSync(join(root, ".mybuddy", "plugins", "skills"), { recursive: true });
mkdirSync(join(root, ".mybuddy", "plugins", "experts"), { recursive: true });
mkdirSync(join(root, ".mybuddy", "plugins", "connectors"), { recursive: true });

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))]!;
}
function round(value: number): number { return Math.round(value * 1000) / 1000; }
function summary(values: readonly number[]): { p50: number; p95: number; mean: number; n: number } {
  return { p50: round(percentile(values, 0.5)), p95: round(percentile(values, 0.95)),
    mean: round(values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length)), n: values.length };
}

const { AppDatabase } = await import("../src/main/db/AppDatabase");
const { SkillsService } = await import("../src/main/skills/SkillsService");
const { ExpertService } = await import("../src/main/experts/ExpertService");
const { ConnectorService } = await import("../src/main/connectors/ConnectorService");
const { startMainLoopProbe, stopMainLoopProbe, getMainPerfSnapshot } = await import("../src/main/perf/MainLoopProbe");
const { getMarkdown, parseMarkdownToStructure } = await import("stream-markdown-parser");

const dbPath = join(root, ".mybuddy", "perf.db");
const openTimes: number[] = [];
let database = new AppDatabase(dbPath);
for (let i = 0; i < 6; i++) {
  database.close();
  const started = performance.now();
  database = new AppDatabase(dbPath);
  if (i > 0) openTimes.push(performance.now() - started);
}

const insert = database.connection.prepare(
  "INSERT INTO dots_todos (id, title, source_kind, created_at, updated_at) VALUES (?, ?, 'manual', ?, ?)",
);
const writeOne = database.connection.transaction((index: number) => {
  const now = Date.now();
  insert.run(`perf-${index}`, `perf todo ${index}`, now, now);
});
const writeStarted = performance.now();
for (let i = 0; i < 100; i++) writeOne(i);
const write100Ms = performance.now() - writeStarted;

// Synthetic 10k x 384 cosine scan: the same shape as the semantic providers,
// without requiring a downloaded embedding model for the baseline.
const dimensions = 384, vectors = new Float32Array(10_000 * dimensions);
let seed = 42;
const random = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xffffffff - 0.5; };
for (let i = 0; i < vectors.length; i++) vectors[i] = random();
const query = new Float32Array(dimensions);
for (let i = 0; i < dimensions; i++) query[i] = random();
function search(): number {
  const scores = new Float32Array(10_000);
  for (let row = 0; row < 10_000; row++) {
    let dot = 0, norm = 0;
    const offset = row * dimensions;
    for (let i = 0; i < dimensions; i++) {
      const value = vectors[offset + i]!;
      dot += value * query[i]!;
      norm += value * value;
    }
    scores[row] = dot / (Math.sqrt(norm) || 1);
  }
  let best = 0;
  for (let i = 1; i < scores.length; i++) if (scores[i]! > scores[best]!) best = i;
  return best;
}
startMainLoopProbe();
const vectorTimes: number[] = [];
for (let i = 0; i < 5; i++) {
  const started = performance.now();
  const best = search();
  vectorTimes.push(performance.now() - started);
  if (best < 0) throw new Error("unreachable");
}
const vectorSnapshot = getMainPerfSnapshot();
const vectorMainBlockMs = Math.max(...vectorTimes);

const { SemanticWorkerHost } = await import("../src/main/retrieval/SemanticWorkerHost");
const workerHost = new SemanticWorkerHost();
for (let start = 0; start < 10_000; start += 500) {
  const items: Array<{ id: string; vector: Float32Array }> = [];
  for (let row = start; row < start + 500; row++) {
    items.push({ id: `row-${row}`, vector: vectors.subarray(row * dimensions, (row + 1) * dimensions) });
  }
  await workerHost.upsert(items);
}
const workerTimes: number[] = [];
for (let i = 0; i < 3; i++) await workerHost.search(query, 10);
for (let i = 0; i < 5; i++) {
  const started = performance.now();
  await workerHost.search(query, 10);
  workerTimes.push(performance.now() - started);
}
await workerHost.close();

const skills = new SkillsService();
const experts = new ExpertService();
const connectors = new ConnectorService();
// Warm the directory scans once; the acceptance measures the hot assembly path.
skills.listInstalled(root);
experts.listInstalled();
connectors.list();
const assembleTimes: number[] = [];
for (let i = 0; i < 20; i++) {
  const started = performance.now();
  skills.listInstalled(root);
  experts.listInstalled();
  connectors.list();
  assembleTimes.push(performance.now() - started);
}

const assetDir = join(process.cwd(), "out", "renderer", "assets");
let rendererInitialJsKb: number | null = null;
if (existsSync(assetDir)) {
  const files = readdirSync(assetDir).filter(name => /^index-.*\.js$/.test(name));
  rendererInitialJsKb = files.reduce((sum, name) => sum + statSync(join(assetDir, name)).size, 0) / 1024;
}

const md = getMarkdown();
const paragraph = "这是用于流式渲染基准的一段中文说明，包含普通文本、**强调** 和 `inline code`，以及一个链接 [example](https://example.com)。";
const lines: string[] = [];
for (let i = 0; lines.length < 1000; i++) {
  lines.push(`## 小节 ${i + 1}`, "", paragraph, "", "| 指标 | 数值 |", "| --- | --- |", "| p95 | 4ms |", "");
  if (i % 10 === 0) lines.push("```ts", "const answer = 42;", "console.log(answer);", "```", "");
}
const markdown = lines.join("\n");
const streamTimes: number[] = [];
for (let frame = 1; frame <= 50; frame++) {
  const slice = markdown.slice(0, Math.ceil(markdown.length * frame / 50));
  const started = performance.now();
  parseMarkdownToStructure(slice, md);
  streamTimes.push(performance.now() - started);
}

const { splitMarkdownStreamBlocks } = await import("../src/shared/markdown-blocks");
const parsedBlocks = new Set<string>();
const incrementalTimes: number[] = [];
for (let frame = 1; frame <= 50; frame++) {
  const slice = markdown.slice(0, Math.ceil(markdown.length * frame / 50));
  const started = performance.now();
  const blocks = splitMarkdownStreamBlocks(slice);
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (i < blocks.length - 1 && parsedBlocks.has(block)) continue;
    parseMarkdownToStructure(block, md);
    if (i < blocks.length - 1) parsedBlocks.add(block);
  }
  incrementalTimes.push(performance.now() - started);
}
stopMainLoopProbe();
database.close();

const report = {
  db_open_warm_ms: summary(openTimes),
  db_write_100_tx_ms: { total: round(write100Ms), mean: round(write100Ms / 100) },
  vector_search_10k_ms: summary(vectorTimes),
  vector_search_main_block_ms: round(vectorMainBlockMs),
  vector_search_probe_max_ms: vectorSnapshot.blockMaxMs,
  vector_search_worker_ms: summary(workerTimes),
  session_assemble_ms: { total20: round(assembleTimes.reduce((sum, value) => sum + value, 0)), ...summary(assembleTimes) },
  renderer_initial_js_kb: rendererInitialJsKb === null ? null : round(rendererInitialJsKb),
  markdown_stream_frame_ms: summary(streamTimes),
  markdown_stream_incremental_frame_ms: summary(incrementalTimes),
};
console.log("[perf-electron-baseline] baseline");
console.log(JSON.stringify(report, null, 2));
try {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
} catch {
  // Windows may keep SQLite handles briefly; the temp directory is disposable.
}
