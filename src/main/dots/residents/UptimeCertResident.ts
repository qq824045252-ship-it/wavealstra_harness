import { connect } from "node:tls";
import type { DotsUptimeEndpoint, DotsUptimeSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export interface UptimeResult {
  status: number;
  /** 首字节耗时（毫秒）。 */
  ttfbMs: number;
  /** HTTPS 端点的证书剩余天数；HTTP 端点没有。 */
  certDays?: number;
}

export type UptimeProbe = (endpoint: DotsUptimeEndpoint, signal: AbortSignal) => Promise<UptimeResult>;

/** 读证书有效期：只建立 TLS 握手，不发 HTTP 请求。 */
export function certificateDays(host: string, port = 443, timeoutMs = 8_000): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername: host, timeout: timeoutMs }, () => {
      const certificate = socket.getPeerCertificate();
      const validTo = certificate?.valid_to ? Date.parse(certificate.valid_to) : Number.NaN;
      socket.end();
      if (!Number.isFinite(validTo)) { reject(new Error("没有读到证书有效期。")); return; }
      resolve(Math.floor((validTo - Date.now()) / 86_400_000));
    });
    socket.on("timeout", () => { socket.destroy(); reject(new Error("TLS 握手超时。")); });
    socket.on("error", error => reject(new Error(`TLS 握手失败：${error.message}`)));
  });
}

/** 默认探测：fetch 量 TTFB 与状态码，HTTPS 再补一次 TLS 读证书。 */
export const defaultUptimeProbe: UptimeProbe = async (endpoint, signal) => {
  const started = performance.now();
  const url = new URL(endpoint.url);
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(endpoint.timeoutMs)]);
  const response = await fetch(endpoint.url, { method: "GET", redirect: "follow", signal: timeout });
  // read the head so TTFB reflects "first byte arrived", not just headers queued.
  await response.body?.cancel();
  const ttfbMs = Math.round(performance.now() - started);
  const certDays = url.protocol === "https:"
    ? await certificateDays(url.hostname, url.port ? Number(url.port) : 443, endpoint.timeoutMs).catch(() => undefined)
    : undefined;
  return { status: response.status, ttfbMs, ...(certDays === undefined ? {} : { certDays }) };
};

interface EndpointState {
  failures: number;
  down: boolean;
  lastStatus?: number;
}

/**
 * #11 站点 / 接口 / SSL 证书巡检。
 *
 * 连续 2 次失败才告警（防抖，避免一次抖动就炸），恢复时补一条恢复通知；HTTPS 端点顺带读证书
 * 剩余天数，低于阈值同样只在跳变时提醒。探测失败不会被当成「恢复正常」。
 */
export class UptimeCertResident {
  private readonly states = new Map<string, EndpointState>();

  constructor(private readonly dependencies: {
    settings: () => DotsUptimeSettings | undefined;
    probe?: UptimeProbe;
    now?: () => number;
  }) {}

  private probe(): UptimeProbe {
    return this.dependencies.probe ?? defaultUptimeProbe;
  }

  private endpoints(): DotsUptimeEndpoint[] {
    return this.dependencies.settings()?.endpoints ?? [];
  }

  private evaluate(endpoint: DotsUptimeEndpoint, result: UptimeResult): { ok: boolean; problems: string[] } {
    const certDays = this.dependencies.settings()?.certDays ?? 14;
    const problems: string[] = [];
    if (result.status !== endpoint.expectStatus) problems.push(`状态码 ${result.status}（期望 ${endpoint.expectStatus}）`);
    if (result.certDays !== undefined && result.certDays < certDays) problems.push(`证书剩余 ${result.certDays} 天`);
    return { ok: problems.length === 0, problems };
  }

  /** dots_resident_read(source: "uptime")：所有端点的最近状态。 */
  async read(signal: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { endpoints: [], message: "站点巡检常驻能力当前未开启。" };
    if (!this.endpoints().length) return { endpoints: [], message: "还没有配置端点。" };
    const endpoints: Array<Record<string, unknown>> = [];
    for (const endpoint of this.endpoints()) {
      try {
        const result = await this.probe()(endpoint, signal);
        endpoints.push({ name: endpoint.name, url: endpoint.url, status: result.status, ttfbMs: result.ttfbMs,
          certDays: result.certDays ?? null, problems: this.evaluate(endpoint, result).problems });
      } catch (error) {
        endpoints.push({ name: endpoint.name, url: endpoint.url, message: error instanceof Error ? error.message : "探测失败。" });
      }
    }
    return { endpoints };
  }

  async selfTest(request: { targetId?: string }, signal: AbortSignal): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const targets = request.targetId ? this.endpoints().filter(item => item.id === request.targetId) : this.endpoints().slice(0, 1);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "站点巡检常驻能力已开启" : "这项常驻能力当前未开启" },
      { name: "端点配置", ok: targets.length > 0, detail: targets.length ? targets.map(item => item.name).join("、") : "还没有配置端点" },
    ];
    if (!enabled || !targets.length) return { status: "fail", summary: enabled ? "还没有配置端点。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 站点巡检里添加端点后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const endpoint = targets[0]!;
    try {
      const result = await this.probe()(endpoint, signal);
      const verdict = this.evaluate(endpoint, result);
      checks.push({ name: "状态码", ok: result.status === endpoint.expectStatus, detail: `HTTP ${result.status}（期望 ${endpoint.expectStatus}）` });
      checks.push({ name: "响应耗时", ok: result.ttfbMs < 5_000, detail: `${result.ttfbMs} ms` });
      checks.push({ name: "证书", ok: result.certDays === undefined || result.certDays >= (settings?.certDays ?? 14),
        detail: result.certDays === undefined ? "HTTP 端点，没有证书" : `剩余 ${result.certDays} 天` });
      return { status: verdict.ok ? "pass" : "warn",
        summary: verdict.ok ? `${endpoint.name} 正常，首字节 ${result.ttfbMs} ms。` : `${endpoint.name}：${verdict.problems.join("；")}。`,
        checks,
        samples: [{ title: `${endpoint.name} · HTTP ${result.status}`, subtitle: `TTFB ${result.ttfbMs} ms`
          + (result.certDays === undefined ? "" : ` · 证书剩余 ${result.certDays} 天`) }] };
    } catch (error) {
      return { status: "fail", summary: "探测没有完成。",
        checks: [...checks, { name: "探测", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "确认地址可访问、状态码期望值写得对；内网地址会被安全策略拦截。" };
    }
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "Uptime" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled || !settings.endpoints.length) return;
    for (const endpoint of settings.endpoints) {
      signal.throwIfAborted();
      const state = this.states.get(endpoint.id) ?? { failures: 0, down: false };
      let result: UptimeResult;
      try { result = await this.probe()(endpoint, signal); }
      catch {
        state.failures += 1;
        this.states.set(endpoint.id, state);
        // 连续 2 次才告警；第 1 次只记账，避免抖动误报。
        if (state.failures >= 2 && !state.down) {
          state.down = true;
          deliver({ key: `uptime:down:${endpoint.id}:${state.failures}`, source: "Uptime",
            title: `Dots · 服务异常 · ${endpoint.name}`, body: `${endpoint.url} 连续 ${state.failures} 次探测失败。` });
        }
        continue;
      }
      const verdict = this.evaluate(endpoint, result);
      state.failures = verdict.ok ? 0 : state.failures + 1;
      state.lastStatus = result.status;
      if (!verdict.ok && state.failures >= 2 && !state.down) {
        state.down = true;
        deliver({ key: `uptime:degraded:${endpoint.id}:${result.status}`, source: "Uptime",
          title: `Dots · 需要关注 · ${endpoint.name}`, body: `${endpoint.url}：${verdict.problems.join("；")}。` });
      } else if (verdict.ok && state.down) {
        state.down = false;
        deliver({ key: `uptime:recovered:${endpoint.id}`, source: "Uptime",
          title: `Dots · 已恢复 · ${endpoint.name}`, body: `${endpoint.url} 已恢复正常（HTTP ${result.status}，首字节 ${result.ttfbMs} ms）。` });
      }
      this.states.set(endpoint.id, state);
    }
  }
}
