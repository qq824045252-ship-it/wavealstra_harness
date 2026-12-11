/**
 * 把 Excalidraw 的字体搬进渲染层 public 目录，让白板离线也能用上手绘字体。
 *
 * Excalidraw 不会从包里自己找字体，而是按 window.EXCALIDRAW_ASSET_PATH 拼出
 * `${base}/fonts/<家族>/<文件名>`；默认那个 base 指向 CDN，会被应用的 CSP 挡掉。
 * 这里只做一次同步：目标目录按依赖版本打戳，版本没变就直接跳过。
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SOURCE = join("node_modules", "@excalidraw", "excalidraw", "dist", "dev", "fonts");
const TARGET = join("src", "renderer", "public", "excalidraw-assets", "fonts");
const STAMP = join(TARGET, "..", ".version");

function excalidrawVersion() {
  try {
    const manifest = JSON.parse(readFileSync(join("node_modules", "@excalidraw", "excalidraw", "package.json"), "utf8"));
    return String(manifest.version ?? "unknown");
  } catch {
    return "unknown";
  }
}

export function syncExcalidrawAssets(root = process.cwd()) {
  const source = resolve(root, SOURCE);
  const target = resolve(root, TARGET);
  if (!existsSync(source)) return { synced: false, reason: "source-missing" };
  const version = excalidrawVersion();
  if (existsSync(STAMP) && readFileSync(STAMP, "utf8").trim() === version) {
    return { synced: false, reason: "up-to-date", version };
  }
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  cpSync(source, target, { recursive: true });
  writeFileSync(STAMP, version, "utf8");
  return { synced: true, version };
}

if (process.argv[1]?.endsWith("sync-excalidraw-assets.mjs")) {
  console.log(`[excalidraw-assets] ${JSON.stringify(syncExcalidrawAssets())}`);
}
