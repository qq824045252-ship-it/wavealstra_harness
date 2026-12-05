import { execFile } from "node:child_process";
import { connect } from "node:net";
import type { DotsProcessTarget, DotsProcessWatchSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export interface ProcessState {
  /** 端口通 / 进程在。 */
  up: boolean;
  /** 端口模式下是连接耗时，进程模式不填。 */
  detail?: string;
  pid?: number;
}

export type ProcessProbe = (target: DotsProcessTarget) => Promise<ProcessState>;

const PROBE_TIMEOUT = 500;

export const portOpen = (host: string, port: number, timeoutMs = PROBE_TIMEOUT): Promise<number | undefined> => new Promise(resolve => {
  const started = performance.now();
  const socket = connect({ host, port, timeout: timeoutMs });
  const done = (value: number | undefined): void => { socket.destroy(); resolve(value); };
  socket.once("connect", () => done(Math.max(1, Math.round(performance.now() - started))));
  socket.once("timeout", () => done(undefined));
  socket.once("error", () => done(undefined));
});

/** 按平台列进程：Windows 用 tasklist，其它平台用 pgrep。只读、不结束任何进程。 */
export const findProcess = (match: string): Promise<{ pid: number; name: string } | undefined> => new Promise(resolve => {
  const args = process.platform === "win32" ? ["/fo", "csv", "/nh"] : ["-fl"];
  const command = process.platform === "win32" ? "tasklist" : "pgrep";
  execFile(command, args, { timeout: 5_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => {
    if (error) { resolve(undefined); return; }
    const needle = match.toLowerCase();
    for (const line of String(stdout).split(/\r?\n/)) {
      if (!line.toLowerCase().includes(needle)) continue;
      if (process.platform === "win32") {
        const columns = line.split('","').map(value => value.replace(/^"|"$/gu, ""));
        const pid = Number(columns[1]);
        if (Number.isFinite(pid)) return resolve({ pid, name: columns[0] ?? match });
      } else {
        const pid = Number(/^(\d+)/u.exec(line)?.[1]);
        if (Number.isFinite(pid)) return resolve({ pid, name: line.slice(0, 120) });
      }
    }
    resolve(undefined);
  });
});

export const defaultProcessProbe: ProcessProbe = async target => {
  if (target.kind === "port") {
    const ttfb = await portOpen(target.host ?? "127.0.0.1", target.port ?? 0);
    return { up: ttfb !== undefined, ...(ttfb === undefined ? {} : { detail: `${ttfb} ms` }) };
  }
  const found = await findProcess(target.match ?? "");
  return found ? { up: true, pid: found.pid, detail: `${found.name} (${found.pid})` } : { up: false };
};

interface WatchState { up: boolean }

/**
 * #23 本地长任务 / 开发进程看门狗。
 *
 * 每轮只做轻探测：端口用 net.connect 500ms 超时，进程用 tasklist/pgrep 只读列表。
 * 状态跳变才推送（上线 / 消失 / 恢复），第一次探测只建立基线，不会把「刚配置」报成「刚崩溃」。
 */
export class ProcessWatchResident {
  private readonly states = new Map<string, WatchState>();

  constructor(private readonly dependencies: {
    settings: () => DotsProcessWatchSettings | undefined;
    probe?: ProcessProbe;
    now?: () => number;
  }) {}

  private probe(): ProcessProbe {
    return this.dependencies.probe ?? defaultProcessProbe;
  }

  private targets(): DotsProcessTarget[] {
    return this.dependencies.settings()?.targets ?? [];
  }

  async selfTest(request: { targetId?: string }): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const targets = request.targetId ? this.targets().filter(target => target.id === request.targetId) : this.targets().slice(0, 3);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "进程看门狗已开启" : "这项常驻能力当前未开启" },
      { name: "目标配置", ok: targets.length > 0, detail: targets.length ? `${targets.length} 个目标` : "还没有配置目标" },
    ];
    if (!enabled || !targets.length) return { status: "fail", summary: enabled ? "还没有配置目标。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 进程看门狗里添加端口或进程关键字后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const samples: Array<{ title: string; subtitle?: string }> = [];
    for (const target of targets) {
      try {
        const state = await this.probe()(target);
        checks.push({ name: target.name, ok: true, detail: state.up ? `在线${state.detail ? `（${state.detail}）` : ""}` : "当前不在线" });
        samples.push({ title: `${target.name} · ${state.up ? "在线" : "不在线"}`,
          subtitle: target.kind === "port" ? `${target.host ?? "127.0.0.1"}:${target.port}` : `关键字 ${target.match}` });
      } catch (error) {
        checks.push({ name: target.name, ok: false, detail: error instanceof Error ? error.message : String(error) });
      }
    }
    return { status: checks.every(check => check.ok) ? "pass" : "warn", summary: "探测完成。", checks, samples: samples.slice(0, 3) };
  }

  /** dots_resident_read(source: "process-watch")：目标当前通断。 */
  async read() {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { targets: [], message: "进程看门狗当前未开启。" };
    const targets: Array<Record<string, unknown>> = [];
    for (const target of this.targets()) {
      try {
        const state = await this.probe()(target);
        targets.push({ name: target.name, kind: target.kind, up: state.up, detail: state.detail, pid: state.pid });
      } catch (error) {
        targets.push({ name: target.name, kind: target.kind, message: error instanceof Error ? error.message : "探测失败" });
      }
    }
    return { targets };
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "ProcessWatch" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled || !settings.targets.length) return;
    for (const target of settings.targets) {
      signal.throwIfAborted();
      let state: ProcessState;
      try { state = await this.probe()(target); }
      catch { continue; }
      const previous = this.states.get(target.id);
      this.states.set(target.id, { up: state.up });
      // 第一次只建基线：刚配置好就报「进程退出」是纯噪音。
      if (!previous || previous.up === state.up) continue;
      const label = target.kind === "port" ? `${target.host ?? "127.0.0.1"}:${target.port}` : (target.match ?? target.name);
      deliver({ key: `process:${target.id}:${state.up ? "up" : "down"}:${Math.floor((this.dependencies.settings()?.checkSeconds ?? 15) / 15)}`,
        source: "ProcessWatch",
        title: `Dots · ${state.up ? "已就绪" : "已退出"} · ${target.name}`,
        body: state.up ? `${label} 现在可以连上了${state.detail ? `（${state.detail}）` : ""}。` : `${label} 现在不通了。` });
    }
  }
}
