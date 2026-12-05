/** dots_renewals 台账的读写契约（渲染层只做增删查，不做到期判定）。 */
export type DotsRenewalCategory = "subscription" | "domain" | "document" | "contract";
export type DotsRenewalCycle = "none" | "monthly" | "yearly";

export interface DotsRenewalDto {
  id: string;
  title: string;
  category: DotsRenewalCategory;
  dueAt: number;
  cycle: DotsRenewalCycle;
  amount: number;
  /** 已提醒过的梯度，如 "30,7"。 */
  notifiedStage: string;
}

export const DotsRenewalIpc = {
  list: "dots-renewals:list",
  create: "dots-renewals:create",
  remove: "dots-renewals:remove",
} as const;

export interface DotsRenewalApi {
  list(): Promise<DotsRenewalDto[]>;
  create(input: { title: string; category: DotsRenewalCategory; dueAt: number; cycle: DotsRenewalCycle; amount?: number }):
    Promise<DotsRenewalDto>;
  remove(id: string): Promise<void>;
}
