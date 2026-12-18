/**
 * 统一产物扩展名白名单：办公 / CAD / 3D 二进制产物不能被当成 Markdown 预览。
 *
 * 断言的是用户能看到的行为：同一份文件在「推断 kind」时落到哪个预览桶，
 * 以及哪些扩展名会在注册旧产物时被归到 office。
 */
import assert from "node:assert/strict";
import {
  AUTO_REGISTER_EXTRA_EXTENSIONS,
  CAD_ARTIFACT_EXTENSIONS,
  MODEL_3D_ARTIFACT_EXTENSIONS,
  OFFICE_ARTIFACT_EXTENSIONS,
  artifactExtension,
  classifyArtifactExtension,
  isAutoRegisterArtifactFile,
  isLocalOpenArtifactFile,
} from "../src/shared/artifact-extensions";
import { inferArtifactKind } from "../src/renderer/src/lib/workspace";

let passed = 0;
function ok(label: string, condition: unknown): void {
  assert.ok(condition, label);
  passed += 1;
  console.log(`  ✓ ${label}`);
}

// ── 1) 分类：四个类别各命中代表扩展名，PDF 不与办公件混在一起 ─────────────────
ok("docx 属于 office", classifyArtifactExtension("方案.docx") === "office");
ok("doc 属于 office", classifyArtifactExtension("旧合同.doc") === "office");
ok("csv / rtf / odt 都算办公件", [".csv", ".rtf", ".odt"].every(ext => classifyArtifactExtension(`a${ext}`) === "office"));
ok("pdf 单独归类", classifyArtifactExtension("report.PDF") === "pdf");
ok("step / iges 属于 CAD", classifyArtifactExtension("bracket.STEP") === "cad" && classifyArtifactExtension("a.iges") === "cad");
ok("stl / glb 属于 3D 模型", classifyArtifactExtension("part.stl") === "model3d" && classifyArtifactExtension("scene.GLB") === "model3d");
ok("文本与源码不在白名单里", classifyArtifactExtension("readme.md") === null && classifyArtifactExtension("main.ts") === null);

// ── 2) 后缀解析：Windows 路径、点开头的隐藏文件、无后缀 ──────────────────────
ok("Windows 反斜杠路径取到后缀", artifactExtension("C:\\Users\\me\\Desktop\\图纸.DWG") === ".dwg");
ok("POSIX 路径取到后缀", artifactExtension("/tmp/out/report.xlsx") === ".xlsx");
ok("无后缀返回空串", artifactExtension("Makefile") === "");
ok("点开头的隐藏文件不算后缀", artifactExtension(".gitignore") === "");
ok("查询串样子的名字不误判", classifyArtifactExtension("https://x.test/a.docx?raw=1") === null);

// ── 3) 本地打开判定：office/cad/3d 交系统程序，pdf 走阅读器 ─────────────────
ok("office 走本地打开", isLocalOpenArtifactFile("a.docx") && isLocalOpenArtifactFile("a.csv"));
ok("CAD 与 3D 走本地打开", isLocalOpenArtifactFile("a.dwg") && isLocalOpenArtifactFile("a.stl"));
ok("pdf 不算本地打开（有内置阅读器）", !isLocalOpenArtifactFile("a.pdf"));
ok("markdown 不交给系统程序", !isLocalOpenArtifactFile("a.md"));

// ── 4) 白名单本身：三份清单互不重叠，且都带点 ──────────────────────────────
const all = [...OFFICE_ARTIFACT_EXTENSIONS, ...CAD_ARTIFACT_EXTENSIONS, ...MODEL_3D_ARTIFACT_EXTENSIONS];
ok("三份清单互不重叠", new Set(all).size === all.length);
ok("清单里的后缀都带前导点", all.every(ext => ext.startsWith(".") && ext.length > 1));

// ── 5) 推断 kind：用户看到的是哪一种预览 ─────────────────────────────────────
ok("docx 仍走内置 docx 预览", inferArtifactKind("方案.docx", "") === "docx");
ok("xls 仍走内置表格预览", inferArtifactKind("预算.xls", "") === "xlsx");
ok("pptx 仍走内置演示预览", inferArtifactKind("周会.pptx", "") === "pptx");
ok("pdf 仍走内置阅读器", inferArtifactKind("合同.pdf", "") === "pdf");
ok("doc 落到「交系统打开」的桶而不是 markdown", inferArtifactKind("旧合同.doc", "") === "docx");
ok("csv 不再按 markdown 预览", inferArtifactKind("导出.csv", "") !== "markdown");
ok("dwg 落到 CAD 桶", inferArtifactKind("图纸.dwg", "") === "cad");
ok("stl 也落到 CAD 桶", inferArtifactKind("零件.stl", "") === "cad");
ok("markdown 与源码不受影响", inferArtifactKind("说明.md", "") === "markdown"
  && inferArtifactKind("main.ts", "const a = 1;") === "code");

// ── 6) 自动登记白名单：write/edit 顺手改的源码不该自己跳进产物栏 ───────────────
const sourceFiles = ["main.ts", "App.tsx", "index.js", "view.jsx", "mod.mjs", "conf.cjs",
  "train.py", "lib.rs", "main.go", "Makefile"];
ok("源码与无后缀文件不自动登记", sourceFiles.every(name => !isAutoRegisterArtifactFile(name)));
const deliveredFiles = ["方案.docx", "图纸.dwg", "零件.stl", "合同.pdf", "说明.md",
  "截图.png", "页面.html", "打包.zip", "录屏.MP4", "C:\\Users\\me\\Desktop\\报告.xlsx"];
ok("交付型扩展名自动登记（含大小写与 Windows 路径）", deliveredFiles.every(name => isAutoRegisterArtifactFile(name)));
ok("原有 office/cad/3d 分类清单全部仍在自动登记范围内",
  all.every(ext => isAutoRegisterArtifactFile(`file${ext}`)));
ok("额外清单不与三份分类清单重叠",
  AUTO_REGISTER_EXTRA_EXTENSIONS.every(ext => !(all as readonly string[]).includes(ext)));

console.log(`\nartifact-extensions: ${passed} checks PASS`);
