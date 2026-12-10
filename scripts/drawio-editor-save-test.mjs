import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { parseHTML } from "linkedom";

/**
 * Draw.io 宿主脚本的保存入口回归。
 *
 * OfficeUseHost.action() 通过 window.officeSave / window.officeExport 驱动编辑器；Draw.io 页面
 * 早先只暴露 flushDrawioDraft，导致顶栏“下载”拿到 undefined 后静默报“已另存副本”，既没弹框
 * 也没写文件。这里锁住两个入口：存在、打到正确的路由、把服务端返回的文案透传出去。
 */
const editor = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "../src/renderer/src/lib/office-use/drawio/editor.js"),
  "utf8",
);

function load({ readOnly = false } = {}) {
  const { window } = parseHTML(
    '<html><body><iframe id="canvas"></iframe><div id="notice"></div><div id="status"></div><button id="copy"></button></body></html>',
  );
  const frame = window.document.querySelector("#canvas");
  frame.contentWindow = { postMessage() {} };
  const calls = [];
  const context = {
    window,
    document: window.document,
    location: { origin: "http://test" },
    setTimeout,
    fetch: async (url, options) => {
      const key = String(url).replace(/^\.?\//, "");
      calls.push({ key, body: options?.body });
      if (key === "config") return { ok: true, json: async () => ({ name: "图.drawio", readOnly }) };
      if (key === "source") return { ok: true, text: async () => "<mxfile/>" };
      return {
        ok: true,
        text: async () => (key === "export" ? "已另存至 /tmp/图.drawio" : "已保存"),
        headers: { has: () => true },
      };
    },
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(editor, context, { filename: "drawio/editor.js" });
  return { window, calls };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

async function run() {
  // 可写图纸：两个入口都存在，并且分别打到 save / export 路由。
  const writable = load();
  await tick();
  assert.equal(typeof writable.window.officeSave, "function", "Draw.io 必须暴露 window.officeSave");
  assert.equal(typeof writable.window.officeExport, "function", "Draw.io 必须暴露 window.officeExport");
  assert.equal(await writable.window.officeSave(), "已保存");
  assert.deepEqual(writable.calls.filter((call) => call.key === "save").map((call) => call.body), ["<mxfile/>"]);
  assert.equal(await writable.window.officeExport(), "已另存至 /tmp/图.drawio");
  assert.deepEqual(writable.calls.filter((call) => call.key === "export").map((call) => call.body), ["<mxfile/>"]);

  // 只读图纸：写回被拒，另存副本仍可用。
  const readonly = load({ readOnly: true });
  await tick();
  await assert.rejects(readonly.window.officeSave(), /只读/u);
  assert.equal(readonly.calls.filter((call) => call.key === "save").length, 0, "只读图纸不能发起保存请求");
  assert.equal(await readonly.window.officeExport(), "已另存至 /tmp/图.drawio");

  console.log("Draw.io editor save/export entry tests passed");
}

void run();
