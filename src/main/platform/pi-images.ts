import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createPiImages } from "@earendil-works/pi-durable/images/pi-images";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";

/**
 * Pi 1.8 图像处理器（pi-images）在 Electron 主进程里的唯一装配点。
 *
 * 为什么不用 `createNodePiImages()`：它按 `new URL("./node-worker.js", import.meta.url)` 解析包内路径，
 * 在 Electron 单文件 bundle + ASAR 下解析不到（和 Photon 那条 worker 完全相同的问题）。所以这里读
 * `scripts/build-pi-image-resize-assets.mjs` 打包到 `out/main/pi-images.wasm` 的同一个 wasm，
 * 显式 `createPiImages(compiledModule, { idleMs })` 构造：流式解码，12MP JPEG 约 0.2s（Photon 约 1.2–1.4s），
 * 空闲 2 秒自动释放 wasm 实例内存，且空闲计时器 unref，不会让进程挂住。
 */

const WASM_FILE = "pi-images.wasm";
/** 空闲多久释放一次 wasm 实例内存：一次消息里的多张图仍然共用一个实例。 */
const IDLE_MS = 2_000;

function resolveWasm(): string {
  const override = process.env.MYBUDDY_PI_IMAGES_WASM;
  if (override && existsSync(override)) return override;
  // Electron 主进程：`__dirname` 是 out/main（打包后在 app.asar 内同样成立）。
  if (typeof __dirname === "string") {
    const bundled = join(__dirname, WASM_FILE);
    if (existsSync(bundled)) return bundled;
  }
  // 只有未打包形态（开发工具、单测）才走这条。pi-images 是 pi-durable 的传递依赖，pnpm 严格模式下
  // 从本包直接解析它可能失败；按 build-pi-image-resize-assets.mjs 同样的方式，从 pi-durable 自己的
  // package.json 解析，拿到的就是它运行时看到的同一个副本。
  const anchor = typeof __filename === "string" ? __filename : import.meta.url;
  const durable = createRequire(anchor).resolve("@earendil-works/pi-durable/package.json");
  return createRequire(durable).resolve("@earendil-works/pi-images/pi-images.wasm");
}

let processor: Promise<ImageProcessor> | null = null;

/** 编译后的 wasm 模块：全局只编译一次（编译比实例化贵一个数量级）。 */
let modulePromise: Promise<WebAssembly.Module> | null = null;

function compiledModule(): Promise<WebAssembly.Module> {
  modulePromise ??= (async () => WebAssembly.compile(readFileSync(resolveWasm())))()
    .catch((error: unknown) => {
      modulePromise = null;
      throw error;
    });
  return modulePromise;
}

/** 单例 ImageProcessor；构造失败会清空缓存，下一次调用重新尝试。 */
export function getPiImages(): Promise<ImageProcessor> {
  processor ??= compiledModule()
    .then((module) => createPiImages(module, { idleMs: IDLE_MS }))
    .catch((error: unknown) => {
      processor = null;
      throw error;
    });
  return processor;
}

/**
 * 同步可用的处理器门面：Pi 的 `createReadTool({ images })` 与 `createFitImagesExtension` 都要同步拿到
 * ImageProcessor，而 wasm 编译是异步的。这里把异步留在 `prepare()` 内部。
 */
export function getPiImageProcessor(): ImageProcessor {
  return {
    prepare: async (bytes, mimeType, limits) => (await getPiImages()).prepare(bytes, mimeType, limits),
  };
}

/** 只给测试/打包校验用：确认 wasm 确实可定位（不编译）。 */
export function piImagesWasmPath(): string {
  return resolveWasm();
}
