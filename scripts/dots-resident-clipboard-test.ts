/**
 * #17 剪贴板静默收纳：分类、密钥跳过、按类别/关键字检索、监听离线报错、只读。
 * 不触碰真实剪贴板：源是注入的字符串数组。
 */
import { ClipboardDigestResident } from "../src/main/dots/residents/ClipboardDigestResident";
import { normalizeDotsClipboard } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

const history = [
  "https://pi.dev/schemas/mcp.schema.json",
  "Error: connect ECONNREFUSED\n    at TCPConnectWrap.afterConnect (node:net:1595:16)",
  "SF1234567890",
  "const total = items.reduce((sum, item) => sum + item.cost, 0);",
  "记得周五把合同寄出去",
  "openai key sk-abcdef0123456789",
  "-----BEGIN RSA PRIVATE KEY-----\nMIIEow...",
];
let running = true;
const settings = normalizeDotsClipboard({ enabled: true, ignorePatterns: ["sk-", "PRIVATE KEY"], limit: 20 });
const resident = () => new ClipboardDigestResident({ settings: () => settings, source: { list: () => history, running: () => running } });

const kinds = history.slice(0, 5).map(text => resident().classify(text)?.kind);
check("链接分类为 url", kinds[0] === "url");
check("报错栈分类为 error_stack", kinds[1] === "error_stack");
check("单号分类为 tracking_code", kinds[2] === "tracking_code");
check("代码片段分类为 code", kinds[3] === "code");
check("普通文本分类为 note", kinds[4] === "note");
check("含 sk- 的密钥被跳过", resident().classify(history[5]!) === undefined);
check("PEM 私钥被跳过", resident().classify(history[6]!) === undefined);

const digests = resident().digests();
check("可收纳条目只保留 5 条", digests.length === 5);
check("摘要不含密钥原文", digests.every(entry => !entry.summary.includes("sk-") && !entry.summary.includes("PRIVATE KEY")));

const urls = resident().read("url") as { items: Array<{ kind: string }> };
check("按类别检索", urls.items.length === 1 && urls.items[0]!.kind === "url");
const keyword = resident().read("合同") as { items: Array<{ summary: string }> };
check("按关键字检索", keyword.items.length === 1 && keyword.items[0]!.summary.includes("合同"));
const empty = resident().read("不存在的词") as { items: unknown[]; message?: string };
check("没有匹配时明确说明", empty.items.length === 0 && Boolean(empty.message));

const online = await resident().selfTest();
check("监听在线时自检通过", online.status === "pass" && (online.samples?.length ?? 0) === 3);
check("最近 5 条没有密钥时如实说明", online.checks.some(item => item.name === "敏感内容跳过" && item.detail.includes("没有命中")));
const withSecrets = new ClipboardDigestResident({ settings: () => settings,
  source: { list: () => [history[5]!, history[6]!, history[0]!], running: () => true } });
const skipped = await withSecrets.selfTest();
check("最近 5 条里的密钥被跳过并计数", skipped.checks.some(item => item.name === "敏感内容跳过" && item.detail.includes("2 条")));

running = false;
const offline = await resident().selfTest();
check("监听离线 → fail 并给重启建议", offline.status === "fail" && Boolean(offline.remediation?.includes("托盘")));

const disabled = new ClipboardDigestResident({ settings: () => ({ ...settings, enabled: false }), source: { list: () => history, running: () => true } });
check("能力关闭 → 自检 fail", (await disabled.selfTest()).status === "fail");
check("只读：历史数组未被改写", history.length === 7 && history[0]!.startsWith("https://pi.dev"));

console.log(`\ndots-resident-clipboard: ${passed} checks PASS`);
