import { build } from "esbuild";

const root = process.cwd();
const workerStub = `${root}/scripts/wave5a-worker-stub.ts`;

// Vite's `?worker&inline` suffix has no meaning to esbuild, and the query string
// cannot be expressed as a portable CLI alias (`&` splits the shell command), so
// the fixture bundle mirrors build-saved-preview-desktop.mjs and aliases both
// worker entries to the shared stub.
await build({
  entryPoints: ["scripts/workspace-notes-ui-fixture.tsx"],
  bundle: true,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  // @excalidraw/excalidraw exports its stylesheet only under the development/
  // production conditions; without one esbuild reports "./index.css is not
  // exported" and the fixture never builds. Tests mirror the shipped bundle.
  conditions: ["production"],
  alias: {
    "@": `${root}/src/renderer/src`,
    "@shared": `${root}/src/shared`,
    "@/store/appStore": `${root}/scripts/workspace-notes-ui-store.ts`,
    "@/lib/monacoWorkerEntry?worker&inline": workerStub,
    "@/lib/pdfWorkerEntry?worker&inline": workerStub,
  },
  external: ["@terrastruct/d2"],
  outfile: "out/tests/workspace-notes-ui.js",
  loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
});
