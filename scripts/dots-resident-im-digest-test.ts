/**
 * #6 IM 摘要：@我/关键词/联系人过滤、到点合并成一条、离线渠道提示。
 */
import { ImDigestResident, ImMessageBuffer, type ImMessage } from "../src/main/dots/residents/ImDigestResident";
import { normalizeDotsImDigest } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const now = Date.parse("2026-12-05T12:00:00Z");
const settings = normalizeDotsImDigest({ enabled: true, keywords: ["上线"], contacts: ["老板"], digestMinutes: 60 });
const buffer = new ImMessageBuffer();
const channels = [{ id: "wechat", label: "微信", online: true }];
const resident = () => new ImDigestResident({ settings: () => settings, buffer, channels: () => channels, now: () => now });

const message = (id: string, text: string, extra: Partial<ImMessage> = {}): ImMessage =>
  ({ id, channel: "wechat", channelLabel: "微信", author: "同事", text, at: now - 10 * 60_000, ...extra });

check("命中 @我", resident().match(message("m1", "看一下这个", { mentionsMe: true })));
check("命中关键词", resident().match(message("m2", "今晚就要上线")));
check("命中联系人", resident().match(message("m3", "帮我确认下", { author: "老板" })));
check("普通消息不命中", !resident().match(message("m4", "午饭吃什么")));

buffer.record(message("m1", "看一下这个", { mentionsMe: true }));
buffer.record(message("m4", "午饭吃什么"));
buffer.record(message("m5", "上线时间定了"));

const selfTest = await resident().selfTest();
check("自检报告渠道在线与命中数", selfTest.status === "pass"
  && selfTest.checks.some(item => item.detail.includes("1 / 1 在线"))
  && selfTest.summary.includes("命中 2 条"));

const notices: Array<{ key: string; title: string; body: string }> = [];
const cycle = resident();
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
check("到点合并成一条摘要", notices.length === 1 && notices[0]!.title.includes("2 条重要消息"));
check("摘要只含命中消息", notices[0]!.body.includes("看一下这个") && !notices[0]!.body.includes("午饭"));
await cycle.runCycle(new AbortController().signal, notice => notices.push(notice));
check("同一窗口内不重复汇总", notices.length === 1);

const offline = new ImDigestResident({ settings: () => settings, buffer,
  channels: () => [{ id: "wechat", label: "微信", online: false }], now: () => now });
check("渠道全部离线时降级为 warn", (await offline.selfTest()).status === "warn");

const noChannels = new ImDigestResident({ settings: () => settings, buffer, channels: () => [], now: () => now });
const empty = await noChannels.selfTest();
check("没有连接渠道时说明原因", empty.status === "fail" && empty.summary.includes("还没有已连接的 IM 渠道"));

console.log(`\ndots-resident-im-digest: ${passed} checks PASS`);
