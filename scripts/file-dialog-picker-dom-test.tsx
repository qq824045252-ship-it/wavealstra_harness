import assert from "node:assert/strict";
import { parseHTML } from "linkedom";
import { act } from "react";
import { Picker } from "../src/renderer/src/file-dialog/Picker";
import type { FileDialogPinChange, FileDialogPlace, FileDialogState } from "../src/shared/file-dialog";

const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
const document = window.document;
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });

const order = ["/work/项目", "/home/me", "/home/me/Desktop", "/home/me/旧资料"];
const labels = new Map([
  ["/work/项目", "项目资料"],
  ["/home/me", "个人文件夹"],
  ["/home/me/Desktop", "桌面"],
  ["/home/me/旧资料", "旧资料"],
]);
const pinnedOrder = ["/work/项目"];
const calls: FileDialogPinChange[] = [];
let failNextPin = false;

/** 模拟主进程：固定项按固定顺序置顶，其余保持常用位置顺序。 */
function placeList(): FileDialogPlace[] {
  return [
    ...pinnedOrder.map((path) => ({ label: labels.get(path)!, path, pinned: true })),
    ...order.filter((path) => !pinnedOrder.includes(path)).map((path) => ({ label: labels.get(path)!, path })),
  ];
}

const initial: FileDialogState = {
  title: "导入文档",
  confirmLabel: "打开",
  mode: "open-file",
  multiple: false,
  showHidden: false,
  theme: "light",
  initialName: "",
  filters: [],
  places: placeList(),
  directory: {
    path: "/home/me",
    parent: null,
    entries: [
      { name: "报告.docx", path: "/home/me/报告.docx", kind: "file", hidden: false },
      { name: "旧资料", path: "/home/me/旧资料", kind: "directory", hidden: false },
    ],
  },
};

const listed: string[] = [];
Object.assign(window, {
  fileDialog: {
    start: async () => initial,
    list: async (path: string) => {
      const normalized = path.replace(/[\\/]+$/, "");
      listed.push(normalized);
      return { path: normalized, parent: null, entries: [] };
    },
    submit: async () => ({ state: "accepted" }),
    createFolder: async (path: string) => ({ path, parent: null, entries: [] }),
    setPinned: async (change: FileDialogPinChange) => {
      if (failNextPin) {
        failNextPin = false;
        throw new Error("侧栏最多固定 12 个文件夹，请先取消固定一些。");
      }
      calls.push(change);
      if (change.pinned) {
        if (!pinnedOrder.includes(change.path)) pinnedOrder.push(change.path);
      } else {
        const index = pinnedOrder.indexOf(change.path);
        if (index >= 0) pinnedOrder.splice(index, 1);
      }
      return placeList();
    },
    cancel: () => {},
  },
});

const placeLabels = (): string[] => [...document.querySelectorAll(".file-dialog-places .file-dialog-place span")]
  .map((span) => span.textContent ?? "");
const pinToggle = (): HTMLButtonElement => document.querySelector<HTMLButtonElement>(".file-dialog-pin")!;
const entry = (name: string): HTMLButtonElement => document.querySelector<HTMLButtonElement>(`.file-dialog-entry[title='${name}']`)!;

async function main(): Promise<void> {
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  await act(async () => { root.render(<Picker initial={initial} />); });

  // 已固定的文件夹排在常用位置之前，侧栏出现两个分组标题
  assert.deepEqual(placeLabels(), ["项目资料", "个人文件夹", "桌面", "旧资料"]);
  assert.deepEqual([...document.querySelectorAll(".file-dialog-places-group")].map((node) => node.textContent), ["已固定", "常用位置"]);
  assert.equal(document.querySelector(".file-dialog-places [aria-current='location']")?.textContent, "个人文件夹");
  assert.equal(document.querySelectorAll(".file-dialog-place-remove").length, 1);

  // 没选中文件夹时，固定的是当前所在目录
  assert.equal(pinToggle().textContent, "固定当前文件夹");
  assert.equal(pinToggle().getAttribute("aria-pressed"), "false");

  // 点文件夹 = 选中（可见选中态），固定目标随之变成这个文件夹
  await act(async () => { entry("旧资料").click(); });
  assert.equal(entry("旧资料").getAttribute("aria-pressed"), "true");
  assert.equal(entry("报告.docx").getAttribute("aria-pressed"), "false");
  assert.equal(pinToggle().textContent, "固定选中文件夹");
  assert.match(pinToggle().title, /旧资料/);
  await act(async () => { pinToggle().click(); });
  assert.deepEqual(calls, [{ path: "/home/me/旧资料", pinned: true, directory: "/home/me" }]);
  assert.deepEqual(placeLabels(), ["项目资料", "旧资料", "个人文件夹", "桌面"]);
  assert.equal(pinToggle().textContent, "已固定");
  assert.equal(pinToggle().getAttribute("aria-pressed"), "true");

  // 点文件即退出文件夹选中，固定目标回到当前目录
  await act(async () => { entry("报告.docx").click(); });
  assert.equal(entry("旧资料").getAttribute("aria-pressed"), "false");
  assert.equal(entry("报告.docx").getAttribute("aria-pressed"), "true");
  assert.equal(pinToggle().textContent, "固定当前文件夹");
  await act(async () => { pinToggle().click(); });
  assert.deepEqual(calls.at(-1), { path: "/home/me", pinned: true, directory: "/home/me" });
  assert.equal(placeLabels().filter((label) => label === "个人文件夹").length, 1);

  // 取消固定：点侧栏里的 ✕，只移动目标项
  const remove = document.querySelector<HTMLButtonElement>('[aria-label="取消固定「个人文件夹」"]')!;
  await act(async () => { remove.click(); });
  assert.deepEqual(calls.at(-1), { path: "/home/me", pinned: false, directory: "/home/me" });
  // 取消固定后它回到「常用位置」，不再出现在「已固定」组
  assert.equal(document.querySelectorAll(".file-dialog-place-remove").length, 2);
  assert.equal(document.querySelector('[aria-label="取消固定「个人文件夹」"]'), null);
  assert.deepEqual(placeLabels(), ["项目资料", "旧资料", "个人文件夹", "桌面"]);

  // 点固定项直接跳到该文件夹，并把地址栏同步过去
  const pinnedPlace = document.querySelector<HTMLButtonElement>(".file-dialog-place[title='/work/项目']")!;
  await act(async () => { pinnedPlace.click(); });
  assert.deepEqual(listed, ["/work/项目"]);
  assert.equal(document.querySelector<HTMLInputElement>(".file-dialog-address input")!.value, "/work/项目");
  assert.equal(document.querySelector(".file-dialog-place[title='/work/项目']")?.getAttribute("aria-current"), "location");
  assert.equal(pinToggle().textContent, "已固定");

  // 主进程拒绝时（例如超过上限）侧栏状态不变，并以中文错误提示
  failNextPin = true;
  await act(async () => { pinToggle().click(); });
  assert.equal(document.querySelector(".file-dialog-message")?.textContent, "侧栏最多固定 12 个文件夹，请先取消固定一些。");
  assert.equal(document.querySelector(".file-dialog-place[title='/work/项目']")?.getAttribute("aria-current"), "location");

  await act(async () => { root.unmount(); });
  console.log("file dialog picker DOM PASS: 文件夹选中态、固定/取消固定契约、置顶分组、跳转与错误提示");
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
