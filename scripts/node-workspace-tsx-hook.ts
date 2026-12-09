/**
 * Test-only Node module hook for the source-first workspace package.
 *
 * `@mybuddy/shared` ships TypeScript/TSX sources (no build step), and test
 * bundles compiled with `--packages=external` leave it as a runtime `require`.
 * Node can strip types from `.ts` on its own but cannot evaluate `.tsx`, so any
 * Node-run test that renders a renderer component needs this hook installed
 * before the component graph is required. It compiles the workspace sources with
 * the same esbuild transform the app itself uses, so the test renders the real
 * component tree instead of a stub.
 *
 * Import this module first: esbuild emits module initializers in import order,
 * so the hook is registered before the external `require` of the workspace
 * package runs.
 */
import { registerHooks } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

// Workspace sources import each other without extensions (bundler resolution).
const EXTENSIONS = ["", ".ts", ".tsx", ".js", "/index.ts", "/index.tsx", "/index.js"];

registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith(".") || !context.parentURL?.startsWith("file:")) return next(specifier, context);
    const base = fileURLToPath(new URL(specifier, context.parentURL));
    for (const suffix of EXTENSIONS) {
      const candidate = `${base}${suffix}`;
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith("file:") || !/\.tsx?$/.test(url)) return next(url, context);
    const filename = fileURLToPath(url);
    return {
      format: "module",
      source: transformSync(readFileSync(filename, "utf8"), {
        loader: filename.endsWith(".tsx") ? "tsx" : "ts",
        format: "esm",
        jsx: "automatic",
        sourcefile: filename,
      }).code,
      shortCircuit: true,
    };
  },
});
