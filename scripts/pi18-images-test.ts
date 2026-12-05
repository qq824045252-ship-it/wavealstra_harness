/**
 * Pi 1.8 图像管线（pi-images）验证：
 * - wasm 能被定位（开发态走包解析；打包态由 MYBBUDDY_PI_IMAGES_WASM 指到 out/main/pi-images.wasm）；
 * - 超限图片被缩放/编码到模型上限内，返回 resized 尺寸与 base64；
 * - BMP 转成提供商可内联的格式（convertedFrom 记录原格式）；
 * - createFitImagesExtension 用的 fitImages 对合格图片原样放行、对超限图片缩放并给出提示。
 *
 * 进程能正常退出本身就是一项断言：createPiImages 的 idleMs 计时器必须 unref，
 * 否则 test-guard 会因为句柄未释放超时。
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { PNG } from "pngjs";
import { fitImages } from "@earendil-works/pi-durable/images/fit";
import { DEFAULT_IMAGE_LIMITS } from "@earendil-works/pi-durable/tools";
import { getPiImageProcessor, piImagesWasmPath } from "../src/main/platform/pi-images";

const wasm = piImagesWasmPath();
assert.ok(existsSync(wasm), `pi-images.wasm 可定位：${wasm}`);
assert.ok(wasm.endsWith("pi-images.wasm"), "定位到的是 pi-images.wasm");

function pngOf(width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (width * y + x) << 2;
      png.data[offset] = (x * 7) & 0xff;
      png.data[offset + 1] = (y * 5) & 0xff;
      png.data[offset + 2] = ((x ^ y) * 3) & 0xff;
      png.data[offset + 3] = 0xff;
    }
  }
  return PNG.sync.write(png);
}

/** 2×2 24-bit BMP：验证 BMP 会被转成提供商可内联的格式。 */
function tinyBmp(): Buffer {
  const pixels = Buffer.from([0xff, 0x00, 0x00, 0x00, 0xff, 0x00, 0x00, 0x00, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0xff]);
  const fileSize = 54 + pixels.length;
  const header = Buffer.alloc(54);
  header.write("BM", 0, "latin1");
  header.writeUInt32LE(fileSize, 2);
  header.writeUInt32LE(54, 10);
  header.writeUInt32LE(40, 14);
  header.writeInt32LE(2, 18);
  header.writeInt32LE(2, 22);
  header.writeUInt16LE(1, 26);
  header.writeUInt16LE(24, 28);
  header.writeUInt32LE(pixels.length, 34);
  return Buffer.concat([header, pixels]);
}

const processor = getPiImageProcessor();
const thumbnailLimits = { maxWidth: 1280, maxHeight: 1280, maxBytes: 320 * 1024 };

// ── 1) 6MP PNG 超限 → 缩放到上限内 ────────────────────────────────────────────
{
  const source = pngOf(3000, 2000);
  const started = performance.now();
  const prepared = await processor.prepare(source, "image/png", DEFAULT_IMAGE_LIMITS);
  const elapsed = Math.round(performance.now() - started);
  assert.ok(prepared, "6MP PNG 可解码");
  assert.ok(prepared!.resized, "超过模型上限的图片必须被缩放");
  assert.ok(prepared!.resized!.to.width <= DEFAULT_IMAGE_LIMITS.maxWidth, `宽度 ≤ ${DEFAULT_IMAGE_LIMITS.maxWidth}（实得 ${prepared!.resized!.to.width}）`);
  assert.ok(prepared!.resized!.to.height <= DEFAULT_IMAGE_LIMITS.maxHeight, `高度 ≤ ${DEFAULT_IMAGE_LIMITS.maxHeight}`);
  assert.ok(Buffer.byteLength(prepared!.data, "base64") <= DEFAULT_IMAGE_LIMITS.maxBytes, "base64 体积 ≤ 模型上限");
  assert.ok(elapsed < 3_000, `6MP 解码+缩放耗时受控（${elapsed}ms）`);
  console.log(`  ✓ 6MP PNG → ${prepared!.resized!.to.width}×${prepared!.resized!.to.height}（${elapsed}ms）`);
}

// ── 2) 缩略图口径：更小的上限、更小的字节预算 ─────────────────────────────────
{
  const prepared = await processor.prepare(pngOf(3000, 2000), "image/png", thumbnailLimits);
  assert.ok(prepared?.resized, "缩略图口径也应缩放");
  assert.ok(prepared!.resized!.to.width <= thumbnailLimits.maxWidth, "缩略图宽度受 1280 限制");
  assert.ok(Buffer.byteLength(prepared!.data, "base64") <= thumbnailLimits.maxBytes, "缩略图 base64 ≤ 320KB");
  console.log(`  ✓ 缩略图 → ${prepared!.resized!.to.width}×${prepared!.resized!.to.height}`);
}

// ── 3) BMP → 提供商可内联格式 ────────────────────────────────────────────────
{
  const prepared = await processor.prepare(tinyBmp(), "image/bmp", DEFAULT_IMAGE_LIMITS);
  assert.ok(prepared, "BMP 可解码");
  assert.equal(prepared!.mimeType, "image/png", "BMP 转成 PNG");
  assert.equal(prepared!.convertedFrom, "image/bmp", "记录原格式");
  console.log("  ✓ BMP → PNG");
}

// ── 4) 模型上下文里的小图原样放行（fitting 不重复编码） ──────────────────────
{
  const fitted = await fitImages([{ type: "text", text: "before" }], DEFAULT_IMAGE_LIMITS, processor);
  assert.equal(fitted.kind, "unchanged", "没有图片时 fitImages 不做任何事");
  const small = pngOf(64, 64);
  const result = await fitImages([{ type: "image", mimeType: "image/png", data: small.toString("base64") }],
    DEFAULT_IMAGE_LIMITS, processor);
  assert.equal(result.kind, "unchanged", "已在上限内的图片保持原样");
}

// ── 5) 超限图片经 fitImages 缩放并带说明（createFitImagesExtension 的钩子本体） ──
{
  const big = pngOf(3000, 2000);
  const result = await fitImages([{ type: "image", mimeType: "image/png", data: big.toString("base64") }],
    { maxWidth: 800, maxHeight: 800, maxBytes: 200 * 1024 }, processor);
  assert.equal(result.kind, "fitted", "超过模型上限的图片必须被适配");
  if (result.kind === "fitted") {
    assert.ok(result.notes.length > 0, "适配结果附带给模型的说明");
    assert.ok(result.content.some((block) => block.type === "image"), "适配后仍是图片块");
  }
  console.log(`  ✓ fitImages 适配超限图片（notes=${result.kind === "fitted" ? result.notes.length : 0}）`);
}

console.log("pi18-images-test: PASS（进程正常退出 = idleMs 计时器未挂住事件循环）");
