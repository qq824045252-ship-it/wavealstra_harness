import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  compareOfficeCliVersions,
  normalizeOfficeCliVersion,
  resolveOfficeCliSkillDir,
  resolveOfficeCliSkillSelection,
} from "../src/main/runtime/officeCliSkill";
import {
  officeCliPathEntries,
  prependOfficeCliPath,
  withOfficeCliPath,
} from "../src/main/runtime/officeCliEnvironment";
import { OfficeCliRuntimeService, type OfficeCliExecResult } from "../src/main/runtime/OfficeCliRuntimeService";
import { officeCliAssetName } from "../src/main/platform/office-cli";
import { officeCliBinDirPath, officeCliSkillDirPath } from "../src/main/runtime/officeCliPaths";

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function skillMd(name: string, version?: string): string {
  return `---\nname: ${name}\ndescription: fixture\n${version ? `version: ${version}\n` : ""}---\n\n# ${name}\n`;
}

function manifest(version: string): string {
  return JSON.stringify({ id: "officecli", name: "OfficeCLI", version, sourceRepo: "iOfficeAI/OfficeCLI" }, null, 2);
}

let passed = 0;
function ok(condition: unknown, label: string): void {
  assert.ok(condition, label);
  passed += 1;
  console.log(`  ✓ ${label}`);
}

async function main(): Promise<void> {
const root = mkdtempSync(join(tmpdir(), "officecli-runtime-test-"));
try {
  // ---------- 1. 版本比较与资产名 ----------
  ok(normalizeOfficeCliVersion("officecli 1.0.166") === "1.0.166", "version 解析 officecli 输出");
  ok(normalizeOfficeCliVersion("v1.0.166") === "1.0.166", "version 解析 tag");
  ok(compareOfficeCliVersions("1.0.167", "1.0.166") > 0, "1.0.167 > 1.0.166");
  ok(compareOfficeCliVersions("1.0.166", "1.0.166") === 0, "同版本比较为 0");
  ok(compareOfficeCliVersions("1.1.0", "1.0.999") > 0, "minor 优先");
  ok(officeCliAssetName("linux", "x64", "gnu") === "officecli-linux-x64", "linux x64 资产名");
  ok(officeCliAssetName("linux", "arm64", "gnu") === "officecli-linux-arm64", "linux arm64 资产名");
  ok(officeCliAssetName("macos", "arm64", "gnu") === "officecli-mac-arm64", "mac arm64 资产名");
  ok(officeCliAssetName("macos", "x64", "gnu") === "officecli-mac-x64", "mac x64 资产名");
  ok(officeCliAssetName("windows", "x64", "gnu") === "officecli-win-x64.exe", "win x64 资产名");
  ok(officeCliAssetName("linux", "arm64", "musl") === "officecli-linux-alpine-arm64", "linux musl 资产名");

  // ---------- 2. Skill 优先级 ----------
  const builtin = join(root, "builtin");
  const upgraded = join(root, "upgraded");
  write(join(builtin, "SKILL.md"), skillMd("officecli"));
  write(join(builtin, "manifest.json"), manifest("1.0.166"));
  const fallback = resolveOfficeCliSkillSelection(builtin, upgraded);
  ok(fallback.source === "builtin" && fallback.version === "1.0.166", "无升级层时使用内置基线");

  write(join(upgraded, "SKILL.md"), skillMd("officecli"));
  write(join(upgraded, "manifest.json"), manifest("1.0.167"));
  const newer = resolveOfficeCliSkillSelection(builtin, upgraded);
  ok(newer.source === "upgraded" && newer.version === "1.0.167" && resolveOfficeCliSkillDir(builtin, upgraded) === upgraded,
    "升级层版本更高时走升级层");

  write(join(upgraded, "manifest.json"), manifest("1.0.166"));
  ok(resolveOfficeCliSkillSelection(builtin, upgraded).source === "upgraded", "同版本升级层优先（允许重装同版本 Skill）");

  write(join(upgraded, "manifest.json"), manifest("1.0.100"));
  const older = resolveOfficeCliSkillSelection(builtin, upgraded);
  ok(older.source === "builtin" && /低于内置基线/.test(older.detail ?? ""), "升级层更旧时回退内置基线");

  write(join(upgraded, "SKILL.md"), "not a skill");
  const broken = resolveOfficeCliSkillSelection(builtin, upgraded);
  ok(broken.source === "builtin", "升级层 SKILL.md 损坏时回退内置基线");

  rmSync(join(upgraded, "SKILL.md"), { force: true });
  write(join(upgraded, "manifest.json"), manifest("1.0.167"));
  ok(resolveOfficeCliSkillSelection(builtin, upgraded).source === "builtin", "升级层缺少 SKILL.md 时回退内置基线");

  // ---------- 3. PATH 注入 ----------
  const fakeHome = join(root, "home");
  const browserDir = join(fakeHome, "browsers");
  const browserPath = join(browserDir, "google-chrome");
  write(browserPath, "#!/bin/sh\n");
  const pathEnv = withOfficeCliPath({ PATH: "/usr/bin:/bin" }, {
    myBuddyDir: join(root, "mybuddy"),
    platform: "linux",
    homeDir: fakeHome,
    env: { PATH: browserDir },
    browserPath,
  });
  const entries = officeCliPathEntries({
    myBuddyDir: join(root, "mybuddy"),
    platform: "linux",
    homeDir: fakeHome,
    env: { PATH: browserDir },
    browserPath,
  });
  const joined = String(pathEnv.PATH);
  ok(entries[0] === officeCliBinDirPath(join(root, "mybuddy")) && entries[1] === browserDir, "PATH 目录含托管 bin 与浏览器目录");
  ok(joined.startsWith(`${entries[0]}:${browserDir}:`), "托管 bin 与浏览器目录前置到 PATH");
  const dedup = prependOfficeCliPath({ PATH: `${entries[0]}:/usr/bin` }, entries, "linux");
  ok(String(dedup.PATH) === `${entries[0]}:${browserDir}:/usr/bin`, "PATH 前置去重且保持顺序");

  const winEnv = prependOfficeCliPath({ Path: "C:\\Windows\\System32" }, ["C:\\MyBuddy\\bin"], "windows");
  ok(winEnv.Path === "C:\\MyBuddy\\bin;C:\\Windows\\System32", "Windows Path 使用分号并保留原名");

  // ---------- 4. 原子安装、校验与回滚 ----------
  const myBuddyDir = join(root, "mb");
  const binDir = officeCliBinDirPath(myBuddyDir);
  const targetBin = join(binDir, "officecli");
  const skillDir = officeCliSkillDirPath(myBuddyDir);
  write(targetBin, "#!/bin/sh\necho old\n");
  chmodSync(targetBin, 0o755);
  write(join(skillDir, "SKILL.md"), skillMd("officecli"));
  write(join(skillDir, "manifest.json"), manifest("1.0.0"));

  const newBinary = Buffer.from("#!/bin/sh\necho new-binary\n");
  const sha = createHash("sha256").update(newBinary).digest("hex");
  const requests: string[] = [];
  let mode: "success" | "checksum" | "version" | "skill-fail" = "success";
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    const response = (body: string | Uint8Array, status = 200, headers: Record<string, string> = {}) =>
      new Response(typeof body === "string" ? body : new Uint8Array(body), { status, headers });
    if (url.endsWith("/releases/latest")) {
      return new Response(null, { status: 302, headers: { location: "https://d.officecli.ai/releases/tag/v1.0.167" } });
    }
    // 用最终的 url 字段模拟重定向后的 tag
    if (mode === "success" || mode === "version" || mode === "skill-fail") {
      if (url.includes("releases/latest")) return new Response(null, { status: 302 });
    }
    if (url.endsWith("/releases/download/v1.0.167/officecli-linux-x64")) {
      return response(newBinary, 200, { "content-length": String(newBinary.length) });
    }
    if (url.endsWith("/releases/download/v1.0.167/SHA256SUMS")) {
      return response(`${mode === "checksum" ? "0".repeat(64) : sha}  officecli-linux-x64\n`);
    }
    if (url.endsWith("/releases/download/v1.0.167/SKILL.md")) {
      return response(mode === "skill-fail" ? "bad" : skillMd("officecli"));
    }
    if (url.includes("raw.githubusercontent.com/iOfficeAI/OfficeCLI/v1.0.167/SKILL.md")) {
      return response(skillMd("officecli"));
    }
    return response("", 404);
  }) as typeof fetch;

  const execCalls: Array<{ path: string; args: string[] }> = [];
  const fakeExec = async (path: string, args: string[]): Promise<OfficeCliExecResult> => {
    execCalls.push({ path, args });
    if (path === "fc-list") return { code: 0, stdout: "Noto Sans CJK SC:style=Regular\n", stderr: "" };
    if (args[0] === "--version") {
      if (path === targetBin && existsSync(targetBin) && readFileSync(targetBin, "utf8").includes("old")) {
        return { code: 0, stdout: "1.0.0\n", stderr: "" };
      }
      if (mode === "version" && path.includes(".tmp")) return { code: 0, stdout: "9.9.9\n", stderr: "" };
      return { code: 0, stdout: "1.0.167\n", stderr: "" };
    }
    if (args[0] === "plugins") return { code: 0, stdout: "No plugins installed.\n", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  let skillsRefreshed = 0;
  const service = new OfficeCliRuntimeService({
    myBuddyDir,
    builtinSkillDirOverride: builtin,
    platform: "linux",
    arch: "x64",
    libc: "gnu",
    env: { PATH: browserDir },
    homeDir: fakeHome,
    fetch: fakeFetch,
    exec: fakeExec,
    onSkillChanged: () => { skillsRefreshed += 1; },
  });

  // resolveLatestTag 在 mock Response 里读 response.url；测试 fetch 不设 url，补一个对象包装不现实，
  // 因此直接调用 installTag 的公开入口：upgrade 依赖 resolveLatestTag；这里注入一个带 url 的响应。
  const fetchWithUrl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/releases/latest")) {
      const res = new Response(null, { status: 200 });
      Object.defineProperty(res, "url", { value: "https://d.officecli.ai/releases/tag/v1.0.167", configurable: true });
      return res;
    }
    return fakeFetch(input, init);
  }) as typeof fetch;
  Object.assign(service as unknown as { fetchImpl: typeof fetch }, { fetchImpl: fetchWithUrl });

  // 校验失败：不落到目标，旧文件保留
  mode = "checksum";
  const checksumFail = await service.upgrade();
  ok(!checksumFail.ok && /SHA256 校验失败/.test(checksumFail.error ?? checksumFail.message), "SHA256 不匹配时升级失败");
  ok(readFileSync(targetBin, "utf8").includes("old"), "校验失败时不替换现有二进制");
  ok(!existsSync(`${targetBin}.tmp`), "校验失败时清理 .tmp");

  // --version 校验失败（新二进制版本与 tag 不一致）：回滚旧文件
  mode = "version";
  const versionFail = await service.upgrade();
  ok(!versionFail.ok && /--version 校验失败/.test(versionFail.error ?? versionFail.message), "新二进制 --version 不符时升级失败");
  ok(readFileSync(targetBin, "utf8").includes("old"), "版本校验失败时保留旧二进制");

  // Skill 写入失败：二进制也回滚
  mode = "skill-fail";
  const skillFail = await service.upgrade();
  ok(!skillFail.ok && /SKILL\.md/.test(skillFail.error ?? skillFail.message), "同 tag SKILL.md 缺失时升级失败");
  ok(readFileSync(targetBin, "utf8").includes("old"), "Skill 获取失败时不改动旧二进制");
  ok(readFileSync(join(skillDir, "SKILL.md"), "utf8").includes("name: officecli"), "Skill 获取失败时保留旧 Skill");

  // 成功安装：二进制与 Skill 同步原子替换，SHA256 校验通过
  mode = "success";
  const upgradedResult = await service.upgrade();
  ok(upgradedResult.ok, `升级成功：${upgradedResult.message}`);
  ok(readFileSync(targetBin, "utf8").includes("new-binary"), "目标二进制已原子替换");
  ok(existsSync(`${targetBin}.bak`), "保留 .bak 备份供回滚");
  const installedManifest = JSON.parse(readFileSync(join(skillDir, "manifest.json"), "utf8")) as { version: string };
  ok(installedManifest.version === "1.0.167", "升级 Skill manifest 与二进制同版本");
  ok(skillsRefreshed === 1, "升级完成后刷新 SkillsService 缓存回调触发");
  ok(requests.some((url) => url.endsWith("/releases/download/v1.0.167/SHA256SUMS")), "请求不可变版本 SHA256SUMS");
  ok(execCalls.some((call) => call.args[0] === "--version"), "升级前执行 --version 校验");

  // 状态探针：已装成功时报告 ready 与升级 Skill
  const status = await service.status({ fresh: true });
  ok(status.ready, "status 报告 ready");
  ok(status.binary.source === "managed" && status.binary.version === "1.0.167", "二进制来源 managed 且版本正确");
  ok(status.skill.source === "upgraded" && status.skill.version === "1.0.167", "Skill 来源 upgraded");
  ok(status.pathEntries[0] === binDir, "status 暴露托管 bin 作为 PATH 前置");
  ok(status.browser.found && status.browser.path === browserPath, "探测到 Headless 浏览器");
  ok(status.cjkFonts.ok, "本机 Linux 中文字体探测为可用");
  ok(status.soffice.found === false && /可选/.test(status.soffice.detail), "soffice 缺失只给可选提示");
  ok(status.plugins.ok && /未安装可选插件/.test(status.plugins.detail), "plugins list 状态可读");

  // 已是最新时的幂等 checkUpdate/upgrade
  const check = await service.checkUpdate();
  ok(check.latestVersion === "1.0.167" && check.updateAvailable === false, "同版本 checkUpdate 不提示更新");

  console.log(`\nofficecli-runtime-test: ${passed} checks PASS`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
}
void main().catch((error) => { console.error(error); process.exitCode = 1; });
