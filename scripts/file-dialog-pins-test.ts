import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";
import {
  FileDialogPinStore, MAX_FILE_DIALOG_PINS, normalizeFileDialogPins, placesWithPins,
} from "../src/main/file-dialog-pins";

const root = mkdtempSync(join(tmpdir(), "file-dialog-pins-"));
try {
  const file = join(root, "pins.json");
  const work = resolve(root, "工作", "项目");
  const assets = resolve(root, "素材");
  const label = (paths: string[]): string[] => paths.map((path) => parse(path).base);

  // 1. 没有文件 = 没有固定项
  assert.deepEqual(new FileDialogPinStore(file).read(), []);

  // 2. 固定按顺序落盘，新实例（下次打开对话框）读到同样的顺序
  const store = new FileDialogPinStore(file);
  assert.deepEqual(store.set(work, true), [work]);
  assert.deepEqual(store.set(assets, true), [work, assets]);
  assert.deepEqual(new FileDialogPinStore(file).read(), [work, assets]);
  const onDisk = JSON.parse(readFileSync(file, "utf-8")) as { version: number; paths: string[] };
  assert.equal(onDisk.version, 1);
  assert.deepEqual(onDisk.paths, [work, assets]);

  // 3. 重复固定是幂等的（不产生重复项、不抛错）
  assert.deepEqual(store.set(work, true), [work, assets]);
  assert.deepEqual(new FileDialogPinStore(file).read(), [work, assets]);

  // 4. 取消固定只移除目标项；取消不存在的项也幂等
  assert.deepEqual(store.set(work, false), [assets]);
  assert.deepEqual(store.set(work, false), [assets]);
  assert.deepEqual(new FileDialogPinStore(file).read(), [assets]);

  // 5. 上限：第 MAX+1 个被拒绝且磁盘内容不变
  store.set(work, true);
  const extra = Array.from({ length: MAX_FILE_DIALOG_PINS }, (_, index) => resolve(root, `extra-${index}`));
  let capped: string[] = store.read();
  for (const path of extra) {
    if (capped.length >= MAX_FILE_DIALOG_PINS) break;
    capped = store.set(path, true);
  }
  assert.equal(capped.length, MAX_FILE_DIALOG_PINS);
  assert.throws(() => store.set(resolve(root, "overflow"), true), /最多固定/);
  assert.equal(new FileDialogPinStore(file).read().length, MAX_FILE_DIALOG_PINS);

  // 6. 相对路径 / 非字符串不被接受
  assert.throws(() => store.set("relative/path", true), /完整的文件夹路径/);

  // 7. 损坏的文件回退空列表，且仍可重新写入
  writeFileSync(file, "{ 不是 JSON", "utf-8");
  const recovered = new FileDialogPinStore(file);
  assert.deepEqual(recovered.read(), []);
  assert.deepEqual(recovered.set(work, true), [work]);
  assert.deepEqual(new FileDialogPinStore(file).read(), [work]);

  // 8. 规范化：丢弃非法项、按首次出现去重、截断到上限
  assert.deepEqual(normalizeFileDialogPins("not-an-array"), []);
  assert.deepEqual(normalizeFileDialogPins([null, 42, "relative", "", work, work, assets]), [work, assets]);
  assert.equal(normalizeFileDialogPins(extra.concat(extra)).length, MAX_FILE_DIALOG_PINS);

  // 9. 合并位置：固定项置顶，与常用位置同路径时去重并沿用常用位置的标签
  const desktop = resolve(root, "桌面");
  const home = resolve(root, "个人文件夹");
  const merged = placesWithPins([
    { label: "个人文件夹", path: home },
    { label: "桌面", path: desktop },
  ], [desktop, assets]);
  assert.deepEqual(merged, [
    { label: "桌面", path: desktop, pinned: true },
    { label: "素材", path: assets, pinned: true },
    { label: "个人文件夹", path: home },
  ]);
  assert.equal(merged.filter((place) => place.pinned).length, 2);
  assert.equal(merged.filter((place) => place.path === desktop).length, 1);

  // 10. 无固定项时常用位置保持原顺序与原样
  assert.deepEqual(placesWithPins([{ label: "个人文件夹", path: home }], []), [{ label: "个人文件夹", path: home }]);

  // 11. 磁盘根用根路径作标签（basename 为空）
  const volumeRoot = parse(root).root;
  const [rootPlace] = placesWithPins([], [volumeRoot]);
  assert.equal(rootPlace.label, volumeRoot);
  assert.equal(rootPlace.pinned, true);

  console.log(`file dialog pins PASS: ${label([work, assets]).join("/")} 持久化、幂等、上限、损坏回退与置顶合并`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
