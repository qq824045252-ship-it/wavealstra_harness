import { pathToFileURL } from "node:url";

/**
 * CJS test bundles inline `@earendil-works/pi-coding-agent`, whose `dist/config.js`
 * derives `__filename` from `import.meta.url`. esbuild rewrites `import.meta.url`
 * to `undefined` for `--format=cjs`, so the bundle dies before any assertion runs.
 *
 * Every CJS test bundle that pulls Pi in passes
 * `--define:import.meta.url=__piImportMetaUrl --inject:scripts/pi-import-meta-shim.ts`
 * so the identifier resolves to this module instead.
 */
export const __piImportMetaUrl = typeof __filename === "string" ? pathToFileURL(__filename).href : "";
