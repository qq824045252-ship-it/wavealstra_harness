/**
 * #25 随手记：文本归类、图片/语音未接入时如实降级、耗时统计。
 */
import { QuickDropResident, classifyText } from "../src/main/dots/residents/QuickDropResident";
import { normalizeDotsQuickDrop } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

check("短句归到待办", classifyText("记得周五寄合同", "note").target === "todo");
check("带链接的长文本归到笔记", classifyText("https://example.com/very/long/article 这篇讲的是性能优化的方法论", "todo").target === "note");
check("显式待办关键词", classifyText("待办：给客户回电话", "note").target === "todo");

const settings = normalizeDotsQuickDrop({ enabled: true, defaultKind: "todo", enableImage: false, enableVoice: false });
const resident = () => new QuickDropResident({ settings: () => settings });

const text = await resident().digest({ kind: "text", content: "记得周五寄合同" });
check("文本随手记归到待办", text.target === "todo" && text.handled === "text");
check("标题是截断后的一句话", text.title === "记得周五寄合同");

const image = await resident().digest({ kind: "image", content: "C:/shots/a.png" });
check("图片未接入时降级为笔记并说明", image.target === "note" && image.handled === "unsupported"
  && Boolean(image.note?.includes("尚未接入")));
const voice = await resident().digest({ kind: "voice", content: "C:/rec/a.m4a" });
check("语音未接入时降级为笔记并说明", voice.handled === "unsupported" && Boolean(voice.note?.includes("尚未接入")));

const withOcr = new QuickDropResident({ settings: () => normalizeDotsQuickDrop({ enabled: true, enableImage: true }),
  ports: { ocrImage: async () => "待办：把发票拍照发给财务" } });
const ocr = await withOcr.digest({ kind: "image", content: "C:/shots/b.png" });
check("接入 OCR 后按识别文本归类", ocr.handled === "ocr" && ocr.target === "todo");

const selfTest = await resident().selfTest();
check("自检报告三条管道状态", selfTest.status === "warn" && selfTest.checks.filter(item => item.name.endsWith("管道")).length === 3);
check("自检样例跑了文本管道并计时", Boolean(selfTest.samples?.[0]?.subtitle?.includes("ms")));

const allIn = new QuickDropResident({ settings: () => normalizeDotsQuickDrop({ enabled: true, enableImage: true, enableVoice: true }),
  ports: { ocrImage: async () => "图片文本", transcribe: async () => "语音文本" } });
check("三条管道都可用时自检 pass", (await allIn.selfTest()).status === "pass");

const disabled = new QuickDropResident({ settings: () => ({ ...settings, enabled: false }) });
check("能力关闭 → 自检 fail", (await disabled.selfTest()).status === "fail");

console.log(`\ndots-resident-quick-drop: ${passed} checks PASS`);
