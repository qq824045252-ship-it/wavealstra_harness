import { monitorEventLoopDelay, performance } from "node:perf_hooks";

/**
 * Lightweight main-process probe. Disabled until started, so production startup
 * pays nothing unless the caller opts in.
 */
const histogram = monitorEventLoopDelay({ resolution: 10 });
const blocked: number[] = [];
const marks: Record<string, number> = {};
let timer: NodeJS.Timeout | undefined;
let startedAt = 0;
const moduleStartedAt = performance.now();

export function probeStartupPhase(name: string): void {
  if (process.env.MYBUDDY_PERF_PROBE !== "1") return;
  console.log(`[Perf] startup ${name} ${(performance.now() - moduleStartedAt).toFixed(1)}ms`);
}

export function startMainLoopProbe(): void {
  if (timer) return;
  startedAt = performance.now();
  histogram.enable();
  timer = setInterval(() => {
    const max = histogram.max / 1e6;
    histogram.reset();
    if (max <= 50) return;
    blocked.push(max);
    console.warn(`[Perf] main-loop blocked ${max.toFixed(1)}ms`);
  }, 1_000);
  timer.unref();
}

export function markMainPerf(name: "dbOpenMs" | "firstWindowMs" | "firstPaintMs" | "startupMs", value: number): void {
  marks[name] = value;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))]!;
}

export function getMainPerfSnapshot(): {
  blockP50Ms: number; blockP95Ms: number; blockMaxMs: number; blockedCount: number;
  startupMs: number; dbOpenMs: number; firstWindowMs: number; firstPaintMs: number;
} {
  return {
    blockP50Ms: Math.round(percentile(blocked, 0.5) * 100) / 100,
    blockP95Ms: Math.round(percentile(blocked, 0.95) * 100) / 100,
    blockMaxMs: Math.round((blocked.length ? Math.max(...blocked) : 0) * 100) / 100,
    blockedCount: blocked.length,
    startupMs: Math.round((marks.startupMs ?? (startedAt ? performance.now() - startedAt : 0)) * 100) / 100,
    dbOpenMs: Math.round((marks.dbOpenMs ?? 0) * 100) / 100,
    firstWindowMs: Math.round((marks.firstWindowMs ?? 0) * 100) / 100,
    firstPaintMs: Math.round((marks.firstPaintMs ?? 0) * 100) / 100,
  };
}

export function stopMainLoopProbe(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
  histogram.disable();
}
