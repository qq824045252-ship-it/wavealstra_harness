import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

/**
 * pi 的 OAuth 注册表是模块级状态（`dist/auth/oauth/load.js` 里的 `bundledLoaders`），
 * `registerBunOAuthFlows()` 只填自己那一份副本；`ModelRuntime` 读的是另一份时表是空的，
 * 于是回退到 `import(new URL("./xai.ts", import.meta.url))`——单文件 bundle 里就成了
 * 找 `out/tests/xai.ts`。
 *
 * 本仓库里 pnpm 装了**两个** @earendil-works/pi-ai@1.8.0 实例（peer `undici` 8.12.3 vs
 * 8.12.4 让同一版本分叉，dist 字节完全相同）：
 *   - node_modules/@earendil-works/pi-ai       ← 本脚本与 src/main 直接 import 的那份
 *   - pi-coding-agent 依赖图里另行解析出的那份  ← pi-coding-agent 运行时/mode 读的那份
 * 所以「把 pi 打进一个文件」必须先保证只有一份 pi-ai。生产 electron-vite 主进程 bundle
 * 需要同一条约束（见交付报告），本脚本用 esbuild 插件把子路径都钉到仓库根这份。
 */
const piAiPackageDir = dirname(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai"))));

const singleInstancePiAi = {
  name: "single-instance-pi-ai",
  setup(builder) {
    builder.onResolve({ filter: /^@earendil-works\/pi-ai(\/.*)?$/ }, (args) => {
      const subpath = args.path.slice("@earendil-works/pi-ai".length).replace(/^\//, "");
      if (subpath === "") return { path: join(piAiPackageDir, "dist", "index.js") };
      const base = join(piAiPackageDir, "dist", subpath);
      for (const candidate of [`${base}.js`, base]) {
        if (existsSync(candidate)) return { path: candidate };
      }
      // 静默放行会让子路径从导入方自己的 node_modules 解析，重新掉进双实例的坑。
      return {
        errors: [
          {
            text: `single-instance-pi-ai: ${args.path} 在 ${piAiPackageDir}\\dist 下没有对应文件；请更新本插件的映射（不能让 esbuild 回退到导入方的 pi-ai 副本）`,
          },
        ],
      };
    });
  },
};

const stubDir = join(process.cwd(), "out", "tests", "oauth-stubs");
mkdirSync(stubDir, { recursive: true });
const jitiStub = join(stubDir, "jiti-static.cjs");
writeFileSync(jitiStub, "module.exports = {};\n");

await build({
  entryPoints: ["scripts/oauth-bundle-smoke.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: "out/tests/oauth-bundle-smoke.cjs",
  plugins: [singleInstancePiAi],
  external: ["electron", "better-sqlite3", "jiti", "node-pty", "@aws-sdk/*", "@smithy/*"],
  alias: {
    "jiti/static": jitiStub,
  },
  banner: {
    js: "const import_meta_url = require('url').pathToFileURL(__filename).href;",
  },
  define: {
    "import.meta.url": "import_meta_url",
  },
});

