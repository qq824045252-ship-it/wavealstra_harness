/**
 * Dots 常驻能力「单独测试」的统一契约。
 *
 * 每个常驻能力（现有 Gmail / Calendar / RSS / Dream，后续 R1–R4）都通过同一个 IPC 与同一份
 * 回执结构回答「这项能力现在到底能不能用」：状态、耗时、逐项检查、最多 3 条真实样例，
 * 以及失败时的可执行修复建议。渲染层只认这份结构，不再为每个能力写一套面板。
 */

import type { DotsResidentCard } from "./dots-resident-card";

export type DotsResidentTestStatus = "pass" | "warn" | "fail";

export interface DotsResidentTestCheck {
  /** 如 "配置校验" / "账号鉴权" / "样例拉取" / "内容解析"。 */
  name: string;
  ok: boolean;
  detail: string;
}

export interface DotsResidentTestSample {
  title: string;
  subtitle?: string;
  url?: string;
}

export interface DotsResidentTestRequest {
  /** 现有: "gmail" | "calendar" | "rss" | "dream"；后续能力直接扩展，不改协议。 */
  capabilityId: string;
  /** 可选：指定账号（personal/company）、单条 RSS 订阅 id、单个 Dream 标签 id。 */
  targetId?: string;
}

export interface DotsResidentTestResult {
  capabilityId: string;
  targetId?: string;
  status: DotsResidentTestStatus;
  latencyMs: number;
  testedAt: number;
  /** 一句话人话结论。 */
  summary: string;
  checks: DotsResidentTestCheck[];
  /** 最多 3 条真实预览，让用户肉眼确认「真的读出来了」。 */
  samples: DotsResidentTestSample[];
  /** 失败/警告时的可执行修复建议。 */
  remediation?: string;
  /** 与对话/推送同构的固定卡片：设置页「立即测试」直接内联预览，不另发一条消息。 */
  card?: DotsResidentCard;
}

export const DotsResidentIpc = {
  test: "dots-resident:test",
} as const;

export interface DotsResidentApi {
  test(request: DotsResidentTestRequest): Promise<DotsResidentTestResult>;
}
