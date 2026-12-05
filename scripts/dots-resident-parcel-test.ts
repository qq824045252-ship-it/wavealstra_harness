/**
 * #21 快递追踪：单号识别、状态跳变去重、签收后停轮询、未接入查询时如实失败。
 */
import { ParcelResident, recognizeCarrier } from "../src/main/dots/residents/ParcelResident";
import { normalizeDotsParcel } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

check("识别顺丰单号", recognizeCarrier("SF1234567890123")?.name === "顺丰");
check("识别 UPS 单号", recognizeCarrier("1Z999AA10123456784")?.name === "UPS");
check("识别中国邮政", recognizeCarrier("EA123456789CN")?.name === "中国邮政");
check("识别不出的格式返回 undefined", recognizeCarrier("ORDER-2026-001") === undefined);

const settings = normalizeDotsParcel({ enabled: true, stuckHours: 48,
  items: [{ id: "p1", number: "SF1234567890123", label: "显示器" }] });
let status: "in_transit" | "out_for_delivery" | "delivered" = "in_transit";
const resident = () => new ParcelResident({ settings: () => settings, now: () => Date.parse("2026-12-05T12:00:00Z"),
  parcels: () => settings.items,
  lookup: async () => ({ status, latest: status === "delivered" ? "已签收" : "运输中", at: Date.parse("2026-12-05T10:00:00Z") }) });

const selfTest = await resident().selfTest({ targetId: "p1" });
check("自检识别承运商并拿到状态", selfTest.status === "pass"
  && selfTest.checks.some(item => item.detail === "顺丰")
  && selfTest.summary.includes("运输中"));

const notices: Array<{ key: string; title: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
check("状态跳变推送一次", notices.length === 1 && notices[0]!.body.includes("运输中"));
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
check("同一状态不重复推送", notices.length === 1);

status = "out_for_delivery";
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
check("派送中再推一次", notices.length === 2 && notices[1]!.body.includes("派送中"));

status = "delivered";
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
check("签收推送并说明归档", notices.length === 3 && notices[2]!.body.includes("已归档停止轮询"));
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
check("签收后不再轮询", notices.length === 3);

const unwired = new ParcelResident({ settings: () => settings, now: () => Date.parse("2026-12-05T12:00:00Z"),
  parcels: () => settings.items,
  lookup: async () => { throw new Error("物流查询尚未接入（需要承运商 API 或第三方聚合服务）。"); } });
const failed = await unwired.selfTest({ targetId: "p1" });
check("未接入查询时如实失败并给修复建议", failed.status === "fail" && Boolean(failed.remediation?.includes("承运商")));

const disabled = new ParcelResident({ settings: () => ({ ...settings, enabled: false }), parcels: () => settings.items,
  lookup: async () => ({ status: "in_transit" }) });
check("能力关闭 → 自检 fail", (await disabled.selfTest({})).status === "fail");

console.log(`\ndots-resident-parcel: ${passed} checks PASS`);
