import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Code Mode runs inside the Pi host process, so its sandbox assets must sit beside the script. */
const CODEMODE_ASSETS = ["codemode-worker.cjs", "quickjs.wasm"] as const;

function hasCodemodeAssets(outFile: string): boolean {
  const directory = dirname(outFile);
  return CODEMODE_ASSETS.every(name => existsSync(join(directory, name)));
}

/**
 * Place the Code Mode worker and its QuickJS image next to `pi-node-host.cjs`.
 *
 * The host owns `CodemodeSandbox`, and `durableSandboxAssets(__dirname)` only answers when
 * both files exist in that directory; otherwise the sandbox falls back to a `./worker.js`
 * that never existed there. electron-vite emits them under `out/main`, so copy from there
 * and fall back to building them from the Pi package when that build has not run yet.
 */
async function ensureCodemodeAssets(root: string, outFile: string): Promise<void> {
  const target = dirname(outFile);
  const built = join(root, "out/main");
  const missing = CODEMODE_ASSETS.filter(name => {
    const source = join(built, name), destination = join(target, name);
    if (!existsSync(source)) return true;
    return !existsSync(destination) || statSync(destination).mtimeMs < statSync(source).mtimeMs;
  });
  if (missing.length === 0) return;
  mkdirSync(target, { recursive: true });
  const copyable = missing.filter(name => existsSync(join(built, name)));
  for (const name of copyable) copyFileSync(join(built, name), join(target, name));
  const remaining = missing.filter(name => !copyable.includes(name));
  if (remaining.length === 0) return;
  const modulePath = join(root, "scripts/build-pi-codemode-assets.mjs");
  if (!existsSync(modulePath)) {
    throw new Error(`Code Mode assets are missing from ${target}: ${remaining.join(", ")}`);
  }
  const builder = await import(/* @vite-ignore */ pathToFileURL(modulePath).href) as {
    buildPiCodemodeAssets(directory: string): Promise<Array<{ type: string; fileName: string; source: string | Uint8Array }>>;
  };
  const assets = await builder.buildPiCodemodeAssets(root);
  for (const name of remaining) {
    const asset = assets.find(item => item.type === "asset" && item.fileName === name);
    if (!asset) throw new Error(`Code Mode asset ${name} could not be built`);
    writeFileSync(join(target, name), asset.source);
  }
}

function resolveRepoRoot(explicitRoot?: string): string {
  if (explicitRoot) return resolve(explicitRoot);
  if (typeof __dirname === "string") {
    let cursor = resolve(__dirname);
    for (let i = 0; i < 6; i++) {
      if (existsSync(join(cursor, "src/main/host/pi-node-host-entry.ts"))) return cursor;
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  return resolve(process.cwd());
}

interface PiNodeHostBundleMeta {
  piVersion: string;
  inputs: string[];
}

function isDevBundleFresh(outFile: string, metaFile: string, piVersion: string): boolean {
  if (!existsSync(outFile) || !existsSync(metaFile) || !hasCodemodeAssets(outFile)) return false;
  try {
    const outMtime = statSync(outFile).mtimeMs;
    const parsed = JSON.parse(readFileSync(metaFile, "utf8")) as Partial<PiNodeHostBundleMeta>;
    if (parsed.piVersion !== piVersion || !Array.isArray(parsed.inputs) || parsed.inputs.length === 0) {
      return false;
    }
    return parsed.inputs.every(file => typeof file === "string" && existsSync(file) && statSync(file).mtimeMs <= outMtime);
  } catch {
    return false;
  }
}

/**
 * Resolve the isolated `pi-node-host.cjs` entry script.
 * In packaged builds (or when TypeScript sources are absent), returns the pre-built asset.
 * In unbuilt dev/test checkouts, bundles on-demand with `esbuild` and validates every
 * transitive input file via `metafile` so stale `out/main/pi-node-host.cjs` never shadows
 * edited `src/` files.
 */
export async function ensurePiNodeHostScript(explicitRoot?: string): Promise<string> {
  const root = resolveRepoRoot(explicitRoot);
  const entrySource = join(root, "src/main/host/pi-node-host-entry.ts");
  const isPackaged = process.env.MYBUDDY_IS_PACKAGED === "1";

  if (isPackaged || !existsSync(entrySource)) {
    const prebuiltCandidates = typeof __dirname === "string"
      ? [
        join(__dirname, "pi-node-host.cjs"),
        join(dirname(__dirname), "main/pi-node-host.cjs"),
      ]
      : [];
    for (const candidate of prebuiltCandidates) {
      if (existsSync(candidate)) return candidate;
    }
    const builtOutMain = join(root, "out/main/pi-node-host.cjs");
    if (existsSync(builtOutMain)) return builtOutMain;
  }

  const outFile = join(root, "out/pi-node-host/pi-node-host.cjs");
  const metaFile = join(root, "out/pi-node-host/pi-node-host.meta.json");
  const piPkgPath = join(root, "node_modules/@earendil-works/pi-coding-agent/package.json");
  const piPkg = JSON.parse(readFileSync(piPkgPath, "utf8")) as { version: string };

  if (isDevBundleFresh(outFile, metaFile, piPkg.version)) {
    await ensureCodemodeAssets(root, outFile);
    return outFile;
  }

  mkdirSync(dirname(outFile), { recursive: true });
  const esbuildPkg = "esbuild";
  const { build } = (await import(/* @vite-ignore */ esbuildPkg)) as typeof import("esbuild");
  const result = await build({
    entryPoints: [entrySource],
    outfile: outFile,
    bundle: true,
    metafile: true,
    platform: "node",
    format: "cjs",
    target: "node22",
    logLevel: "warning",
    define: {
      "import.meta.url": "__piImportMetaUrl",
      "__MYBUDDY_BUNDLED_PI_VERSION__": JSON.stringify(piPkg.version),
    },
    banner: {
      js: 'var __piImportMetaUrl = typeof __filename === "string" ? require("node:url").pathToFileURL(__filename).href : "";',
    },
    external: [
      "better-sqlite3",
      "jiti",
      "node-pty",
      "onnxruntime-node",
      "@napi-rs/keyring",
      "bufferutil",
      "utf-8-validate",
    ],
    alias: {
      electron: join(root, "src/main/shims/node-electron-host.ts"),
      "node:sqlite": join(root, "src/main/shims/node-sqlite.ts"),
      sqlite: join(root, "src/main/shims/node-sqlite.ts"),
      "@shared": join(root, "src/shared"),
    },
  });
  const inputs = Array.from(new Set([
    ...Object.keys(result.metafile?.inputs ?? {}).map(p => resolve(root, p)),
    piPkgPath,
  ]));
  writeFileSync(metaFile, JSON.stringify({ piVersion: piPkg.version, inputs } satisfies PiNodeHostBundleMeta), "utf8");
  await ensureCodemodeAssets(root, outFile);
  return outFile;
}
