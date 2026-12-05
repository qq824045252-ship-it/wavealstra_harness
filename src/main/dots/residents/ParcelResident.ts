import type { DotsParcelSettings } from "../../../shared/dots-residents";
import type { DotsResidentSelfTestOutcome } from "../DotsResidentRegistry";

export type ParcelStatus = "pending" | "in_transit" | "out_for_delivery" | "delivered" | "stuck" | "unknown";

export interface ParcelTrace {
  status: ParcelStatus;
  /** 最新一条轨迹描述。 */
  latest?: string;
  /** 最近一条轨迹的时间。 */
  at?: number;
}

export type ParcelLookup = (trackingNumber: string, signal: AbortSignal) => Promise<ParcelTrace>;

const CARRIERS: Array<{ id: string; name: string; pattern: RegExp }> = [
  { id: "sf", name: "顺丰", pattern: /^SF\d{10,15}$/iu },
  { id: "zto", name: "中通", pattern: /^(?:ZTO)?\d{12,14}$/u },
  { id: "yto", name: "圆通", pattern: /^YT\d{10,16}$/iu },
  { id: "sto", name: "申通", pattern: /^(?:STO)?\d{12,13}$/u },
  { id: "ups", name: "UPS", pattern: /^1Z[0-9A-Z]{16}$/iu },
  { id: "emc", name: "中国邮政", pattern: /^[A-Z]{2}\d{9}CN$/iu },
  { id: "usps", name: "USPS", pattern: /^(?:9[0-9]{19,21}|[A-Z]{2}\d{9}[A-Z]{2})$/u },
];

/** 单号识别：只认能明确归属的承运商，避免把订单号当单号。 */
export function recognizeCarrier(trackingNumber: string): { id: string; name: string } | undefined {
  const value = trackingNumber.trim();
  const found = CARRIERS.find(carrier => carrier.pattern.test(value));
  return found ? { id: found.id, name: found.name } : undefined;
}

const statusLabel: Record<ParcelStatus, string> = {
  pending: "已下单", in_transit: "运输中", out_for_delivery: "派送中",
  delivered: "已签收", stuck: "滞留", unknown: "未知",
};

/**
 * #21 快递与物流关键节点追踪。
 *
 * 只在状态发生跳变时推送（运输中 → 派送中 → 已签收），签收后停止轮询；
 * 超过滞留阈值补一条提醒。查询走注入的 reporter（承运商 API 未接入时如实报错）。
 */
export class ParcelResident {
  private readonly states = new Map<string, ParcelStatus>();
  private readonly archived = new Set<string>();

  constructor(private readonly dependencies: {
    settings: () => DotsParcelSettings | undefined;
    /** 生效中的单号列表（台账由调用方持有）。 */
    parcels: () => Array<{ id: string; number: string; label?: string }>;
    lookup: ParcelLookup;
    now?: () => number;
  }) {}

  private now(): number {
    return this.dependencies.now?.() ?? Date.now();
  }

  async selfTest(request: { targetId?: string }): Promise<DotsResidentSelfTestOutcome> {
    const settings = this.dependencies.settings();
    const enabled = Boolean(settings?.enabled);
    const items = this.dependencies.parcels();
    const targets = request.targetId ? items.filter(item => item.id === request.targetId) : items.slice(0, 2);
    const checks = [
      { name: "配置校验", ok: enabled, detail: enabled ? "快递追踪已开启" : "这项常驻能力当前未开启" },
      { name: "单号配置", ok: targets.length > 0, detail: targets.length ? `${targets.length} 个单号` : "还没有配置单号" },
    ];
    if (!enabled || !targets.length) return { status: "fail", summary: enabled ? "还没有配置单号。" : "这项常驻能力当前未开启。",
      checks, remediation: enabled ? "在 Dots 设置 → 常驻能力 → 快递追踪里添加单号后重试。" : "在 Dots 设置 → 常驻能力里打开这一项后重试。" };
    const target = targets[0]!;
    const carrier = recognizeCarrier(target.number);
    checks.push({ name: "承运商识别", ok: Boolean(carrier), detail: carrier ? carrier.name : "认不出承运商（格式未知）" });
    try {
      const trace = await this.dependencies.lookup(target.number, new AbortController().signal);
      checks.push({ name: "轨迹查询", ok: true, detail: statusLabel[trace.status] });
      return { status: carrier ? "pass" : "warn",
        summary: `${target.label ?? target.number}：${statusLabel[trace.status]}。`,
        checks, samples: trace.latest ? [{ title: target.label ?? target.number, subtitle: trace.latest }] : [] };
    } catch (error) {
      return { status: "fail", summary: "物流查询没有接入或不可用。",
        checks: [...checks, { name: "轨迹查询", ok: false, detail: error instanceof Error ? error.message : String(error) }],
        remediation: "物流查询需要承运商的开放接口（或第三方聚合服务）；接入前这里只会做单号识别与去重，不会伪造轨迹。" };
    }
  }

  async read(signal: AbortSignal) {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return { parcels: [], message: "快递追踪当前未开启。" };
    const parcels: Array<Record<string, unknown>> = [];
    for (const item of this.dependencies.parcels()) {
      const carrier = recognizeCarrier(item.number);
      try {
        const trace = await this.dependencies.lookup(item.number, signal);
        parcels.push({ id: item.id, label: item.label ?? item.number, carrier: carrier?.name,
          status: statusLabel[trace.status], latest: trace.latest });
      } catch (error) {
        parcels.push({ id: item.id, label: item.label ?? item.number, carrier: carrier?.name,
          message: error instanceof Error ? error.message : "查询失败" });
      }
    }
    return { parcels };
  }

  async runCycle(signal: AbortSignal, deliver: (notice: { key: string; title: string; body: string; source: "Parcel" }) => void): Promise<void> {
    const settings = this.dependencies.settings();
    if (!settings?.enabled) return;
    for (const item of this.dependencies.parcels()) {
      if (this.archived.has(item.id)) continue;
      signal.throwIfAborted();
      let trace: ParcelTrace;
      try { trace = await this.dependencies.lookup(item.number, signal); }
      catch { continue; }
      const previous = this.states.get(item.id);
      this.states.set(item.id, trace.status);
      if (trace.status === "delivered") { this.archived.add(item.id); }
      if (previous === trace.status) continue;
      const stuck = trace.at !== undefined && trace.status !== "delivered"
        && this.now() - trace.at >= settings.stuckHours * 3_600_000 && trace.status !== "stuck";
      const label = item.label ?? item.number;
      deliver({ key: `parcel:${item.id}:${trace.status}${stuck ? ":stuck" : ""}`, source: "Parcel",
        title: `Dots · 物流 · ${label}`,
        body: `${label}：${statusLabel[trace.status]}${trace.latest ? ` · ${trace.latest}` : ""}`
          + (stuck ? `（已 ${Math.round((this.now() - (trace.at ?? this.now())) / 3_600_000)} 小时没有新轨迹）` : "")
          + (trace.status === "delivered" ? "，已归档停止轮询。" : "") });
    }
  }
}
