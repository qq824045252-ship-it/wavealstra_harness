/**
 * #23 进程看门狗：端口上下线跳变推送、首轮只建基线、自检实时回报。
 * 用真实 net.createServer 起停，不依赖外部服务。
 */
import { createServer, type Server } from "node:net";
import { ProcessWatchResident, portOpen } from "../src/main/dots/residents/ProcessWatchResident";
import { normalizeDotsProcessWatch } from "../src/shared/dots-residents";

let passed = 0;
const check = (label: string, condition: boolean): void => {
  if (!condition) throw new Error(`✗ ${label}`);
  passed += 1; console.log(`  ✓ ${label}`);
};

let server: Server | undefined = createServer(socket => socket.end());
await new Promise<void>(resolve => server!.listen(0, "127.0.0.1", resolve));
const port = (server!.address() as { port: number }).port;

const settings = normalizeDotsProcessWatch({ enabled: true, checkSeconds: 15,
  targets: [{ id: "dev", name: "Vite dev", kind: "port", host: "127.0.0.1", port }] });
const resident = () => new ProcessWatchResident({ settings: () => settings });

try {
  const probeTime = await portOpen("127.0.0.1", port);
  check("端口探测返回连接耗时", typeof probeTime === "number" && probeTime! >= 1);

  const closedPort = await portOpen("127.0.0.1", 1);
  check("关闭的端口探测为不可用", closedPort === undefined);

  const selfTest = await resident().selfTest({ targetId: "dev" });
  check("自检报告在线", selfTest.status === "pass" && Boolean(selfTest.samples?.[0]?.title?.includes("在线")));

  const notices: Array<{ key: string; title: string; body: string }> = [];
  const watch = new ProcessWatchResident({ settings: () => settings });
  await watch.runCycle(new AbortController().signal, notice => notices.push(notice));
  check("首轮只建立基线、不推送", notices.length === 0);

  await new Promise<void>(resolve => server!.close(() => resolve()));
  await watch.runCycle(new AbortController().signal, notice => notices.push(notice));
  check("端口消失推送一次", notices.length === 1 && notices[0]!.title.includes("已退出"));

  await watch.runCycle(new AbortController().signal, notice => notices.push(notice));
  check("状态未变不重复推送", notices.length === 1);

  server = createServer(socket => socket.end());
  await new Promise<void>(resolve => server!.listen(port, "127.0.0.1", resolve));
  await watch.runCycle(new AbortController().signal, notice => notices.push(notice));
  check("端口恢复推送一次", notices.length === 2 && notices[1]!.title.includes("已就绪"));

  const disabled = new ProcessWatchResident({ settings: () => ({ ...settings, enabled: false }) });
  await disabled.runCycle(new AbortController().signal, () => { throw new Error("关闭时不应投递"); });
  check("能力关闭时不探测也不投递", (await disabled.selfTest({})).status === "fail");
} finally {
  if (server?.listening) await new Promise<void>(resolve => server!.close(() => resolve()));
}

console.log(`\ndots-resident-process-watch: ${passed} checks PASS`);
