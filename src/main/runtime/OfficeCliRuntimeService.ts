/**
 * OfficeCLI 托管运行时服务（二进制 + 升级 Skill + 环境探针）。
 *
 * 架构：随包内置 Skill 基线（builtin-skills/officecli）+ 用户可写升级层
 * （~/.mybuddy/runtimes/officecli/skill）；二进制托管在
 * ~/.mybuddy/runtimes/officecli/bin/officecli。
 *
 * 所有网络下载都先落到 .tmp，校验 SHA256SUMS / --version / SKILL.md 后再 rename；
 * 替换失败时用 .bak 回滚。
 */
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  OFFICECLI_SKILL_ID,
  type OfficeCliBinaryStatusDto,
  type OfficeCliBrowserStatusDto,
  type OfficeCliEnvironmentItemDto,
  type OfficeCliOperationResultDto,
  type OfficeCliProgressEvent,
  type OfficeCliSkillStatusDto,
  type OfficeCliStatusDto,
  type OfficeCliUpdateCheckDto,
} from "../../shared/office-cli";
import { currentPlatformId, type PlatformId } from "../platform";
import {
  officeCliAssetName,
  officeCliExecutableName,
  officeCliHostArch,
  officeCliHostPlatform,
  officeCliLibc,
  officeCliPathSeparator,
  officeCliPlatformCandidates,
} from "../platform/office-cli";
import { getBuiltinSkillDir } from "../builtinSkillsPaths";
import { getMyBuddyDir } from "../paths";
import {
  compareOfficeCliVersions,
  normalizeOfficeCliVersion,
  resolveOfficeCliSkillSelection,
} from "./officeCliSkill";
import {
  getOfficeCliBinDir,
  getOfficeCliSkillDir,
  getOfficeCliStatePath,
} from "./officeCliPaths";
import { detectOfficeCliBrowserPath, officeCliPathEntries } from "./officeCliEnvironment";

const OFFICE_CLI_REPO = "iOfficeAI/OfficeCLI";
const MIRROR_BASE = "https://d.officecli.ai";
const GITHUB_RELEASES = `https://github.com/${OFFICE_CLI_REPO}/releases`;
const GITHUB_RAW = `https://raw.githubusercontent.com/${OFFICE_CLI_REPO}`;
const DOWNLOAD_TIMEOUT_MS = 300_000;
const CHECK_TIMEOUT_MS = 30_000;

export interface OfficeCliExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface OfficeCliRuntimeServiceOptions {
  myBuddyDir?: string;
  builtinSkillDir?: string;
  platform?: PlatformId;
  arch?: string;
  libc?: "gnu" | "musl";
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** 测试注入：执行命令。 */
  exec?: (command: string, args: string[], options?: { timeoutMs?: number }) => Promise<OfficeCliExecResult>;
  /** 测试注入：下载。 */
  fetch?: typeof fetch;
  /** 测试注入：内置基线版本（默认读 manifest）。 */
  builtinSkillDirOverride?: string;
  /** 升级/安装完成后的缓存刷新回调（默认由外部注入 SkillsService 失效函数）。 */
  onSkillChanged?: () => void;
  /** 状态缓存 TTL（毫秒，0 = 不缓存）。 */
  statusCacheMs?: number;
}

function defaultExec(command: string, args: string[], options?: { timeoutMs?: number }): Promise<OfficeCliExecResult> {
  return new Promise((resolve) => {
    execFile(command, args, {
      timeout: options?.timeoutMs ?? CHECK_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const out = String(stdout ?? "");
      const err = String(stderr ?? "");
      if (!error) {
        resolve({ code: 0, stdout: out, stderr: err });
        return;
      }
      const code = typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number"
        ? (error as unknown as { code: number }).code
        : null;
      resolve({ code, stdout: out, stderr: err, error: error.message });
    });
  });
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function binaryLooksReadableExecutable(path: string, platform: PlatformId): boolean {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return false;
    if (platform === "windows") return true;
    // 至少一个执行位，避免把 .tmp 或损坏文本当成可执行文件。
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function listExecutableCandidates(env: NodeJS.ProcessEnv, platform: PlatformId, name: string): string[] {
  const raw = platform === "windows" ? env.PATH ?? env.Path ?? "" : env.PATH ?? "";
  const dirs = raw.split(officeCliPathSeparator(platform)).filter(Boolean);
  return dirs.map((dir) => join(dir, name));
}

function parseChecksum(content: string, assetName: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    if (match[2].trim() === assetName) return match[1].toLowerCase();
  }
  return undefined;
}

async function readResponseBytes(
  response: Response,
  onProgress?: (received: number, total?: number) => void,
): Promise<Uint8Array> {
  const total = Number(response.headers?.get?.("content-length") ?? 0);
  const totalBytes = Number.isFinite(total) && total > 0 ? total : undefined;
  if (totalBytes) onProgress?.(0, totalBytes);
  const body = (response as unknown as { body?: ReadableStream<Uint8Array> | null }).body;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    let lastEmitAt = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        length += value.byteLength;
        // 节流：35MB 二进制逐块回调会把 IPC / 日志刷爆；至多每 250ms 或结束时上报一次。
        const now = Date.now();
        if (now - lastEmitAt >= 250 || length === totalBytes) {
          lastEmitAt = now;
          onProgress?.(length, totalBytes);
        }
      }
    }
    const merged = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }
  return new Uint8Array(await response.arrayBuffer());
}

export class OfficeCliRuntimeService extends EventEmitter {
  private readonly myBuddyDir: string;
  private readonly builtinSkillDir: string;
  private readonly platform: PlatformId;
  private readonly arch: string;
  private readonly libc: "gnu" | "musl";
  private readonly env: NodeJS.ProcessEnv;
  private readonly homeDir: string;
  private readonly exec: NonNullable<OfficeCliRuntimeServiceOptions["exec"]>;
  private readonly fetchImpl: typeof fetch;
  private readonly onSkillChanged?: () => void;
  private readonly statusCacheMs: number;
  private cachedStatus?: { at: number; value: OfficeCliStatusDto };
  private operationInFlight: Promise<OfficeCliOperationResultDto> | null = null;

  constructor(options: OfficeCliRuntimeServiceOptions = {}) {
    super();
    this.myBuddyDir = options.myBuddyDir ?? getMyBuddyDir();
    this.builtinSkillDir = options.builtinSkillDirOverride ?? options.builtinSkillDir ?? getBuiltinSkillDir(OFFICECLI_SKILL_ID);
    this.platform = options.platform ?? currentPlatformId;
    this.arch = options.arch ?? (officeCliHostPlatform() ? officeCliHostArch() : "x64");
    this.libc = options.libc ?? officeCliLibc(this.platform);
    this.env = options.env ?? process.env;
    this.homeDir = options.homeDir ?? homedir();
    this.exec = options.exec ?? defaultExec;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.onSkillChanged = options.onSkillChanged;
    this.statusCacheMs = options.statusCacheMs ?? 0;
  }

  get binDir(): string {
    return getOfficeCliBinDir(this.myBuddyDir);
  }

  get skillDir(): string {
    return getOfficeCliSkillDir(this.myBuddyDir);
  }

  get statePath(): string {
    return getOfficeCliStatePath(this.myBuddyDir);
  }

  get binaryPath(): string {
    return join(this.binDir, officeCliExecutableName(this.platform));
  }

  get assetName(): string {
    return officeCliAssetName(this.platform, this.arch, this.libc);
  }

  private emitProgress(event: OfficeCliProgressEvent): void {
    this.emit("progress", event);
  }

  private async runVersion(path: string): Promise<{ valid: boolean; version?: string; problem?: string }> {
    const result = await this.exec(path, ["--version"], { timeoutMs: CHECK_TIMEOUT_MS });
    if (result.code !== 0) {
      return { valid: false, problem: result.error || result.stderr.trim() || `--version 退出码 ${result.code}` };
    }
    const version = normalizeOfficeCliVersion(result.stdout) ?? normalizeOfficeCliVersion(result.stderr);
    if (!version) return { valid: false, problem: "--version 未输出可解析的版本号" };
    return { valid: true, version };
  }

  private async probeBinary(): Promise<OfficeCliBinaryStatusDto> {
    const managed = this.binaryPath;
    const systemCandidates = listExecutableCandidates(this.env, this.platform, officeCliExecutableName(this.platform));
    const candidates: Array<{ path: string; source: "managed" | "system" }> = [
      { path: managed, source: "managed" },
      ...systemCandidates.map((path) => ({ path, source: "system" as const })),
    ];
    let invalid: { path: string; source: "managed" | "system"; problem: string } | undefined;
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate.path)) continue;
      seen.add(candidate.path);
      if (!existsSync(candidate.path)) continue;
      const check = await this.runVersion(candidate.path);
      if (check.valid && check.version) {
        return { found: true, path: candidate.path, source: candidate.source, version: check.version, valid: true };
      }
      if (!invalid) invalid = { ...candidate, problem: check.problem ?? "可执行性校验失败" };
    }
    if (invalid) {
      return {
        found: true,
        path: invalid.path,
        source: invalid.source,
        valid: false,
        problem: invalid.problem,
      };
    }
    return { found: false, source: null, valid: false };
  }

  private readSkillSelection() {
    return resolveOfficeCliSkillSelection(this.builtinSkillDir, this.skillDir);
  }

  private probeBrowser(): OfficeCliBrowserStatusDto {
    const browserPath = detectOfficeCliBrowserPath(this.platform, this.env, this.homeDir);
    if (!browserPath) {
      return {
        found: false,
        detail: this.platform === "windows"
          ? "未检测到 Chrome / Chromium / Edge，截图与 HTML 预览不可用（不影响核心 OOXML 编辑）。"
          : "未检测到 Chrome / Chromium / Edge，截图与 HTML 预览不可用（不影响核心 OOXML 编辑）。",
      };
    }
    return {
      found: true,
      path: browserPath,
      pathDir: dirname(browserPath),
      detail: `已检测到 Headless 浏览器：${browserPath}`,
    };
  }

  private async probeCjkFonts(): Promise<{ ok: boolean; detail: string }> {
    const candidates = officeCliPlatformCandidates(this.platform, this.env, this.homeDir);
    if (this.platform !== "linux") {
      const hit = candidates.knownCjkFontFiles.find((file) => existsSync(file));
      if (hit) return { ok: true, detail: `已检测到中文字体：${hit}` };
      const found = this.scanFontDirs(candidates.fontDirs);
      return found
        ? { ok: true, detail: `已检测到中文字体：${found}` }
        : { ok: false, detail: "未检测到中文字体（Windows/macOS 建议安装微软雅黑/苹方；排版可能回退）。" };
    }
    const fc = await this.exec("fc-list", [":lang=zh"], { timeoutMs: 10_000 });
    if (fc.code === 0 && fc.stdout.trim()) {
      const count = fc.stdout.split(/\r?\n/).filter((line) => line.trim()).length;
      return { ok: true, detail: `fc-list :lang=zh 检测到 ${count} 款中文字体。` };
    }
    const found = this.scanFontDirs(candidates.fontDirs);
    if (found) return { ok: true, detail: `已检测到中文字体文件：${found}` };
    return {
      ok: false,
      detail: "未检测到中文字体（Linux 建议安装 fonts-noto-cjk / 文泉驿；OfficeCLI 截图与排版中文可能显示为方框）。",
    };
  }

  private scanFontDirs(dirs: string[]): string | undefined {
    const cjkHint = /(cjk|noto.*(sc|tc|jp|kr|hk)|sourcehan|wqy|wenquanyi|simsun|simhei|msyh|deng|pingfang|hei)/i;
    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      const queue: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
      while (queue.length) {
        const current = queue.shift()!;
        let entries: string[];
        try {
          entries = readdirSync(current.dir);
        } catch {
          continue;
        }
        for (const name of entries) {
          const full = join(current.dir, name);
          const lower = name.toLowerCase();
          if (/\.(ttf|otf|ttc|otc)$/.test(lower) && cjkHint.test(lower)) return full;
          if (current.depth < 2) {
            try {
              if (statSync(full).isDirectory()) queue.push({ dir: full, depth: current.depth + 1 });
            } catch { /* ignore */ }
          }
        }
      }
    }
    return undefined;
  }

  private probeSoffice(): OfficeCliEnvironmentItemDto {
    const candidates = officeCliPlatformCandidates(this.platform, this.env, this.homeDir).soffice;
    const hit = candidates.find((candidate) => existsSync(candidate));
    if (hit) return { found: true, path: hit, detail: `已检测到 LibreOffice：${hit}` };
    return { found: false, detail: "未检测到 LibreOffice（soffice，可选；仅部分旧格式/导出场景需要）。" };
  }

  private async probePlugins(binary: OfficeCliBinaryStatusDto): Promise<{ ok: boolean; detail: string }> {
    if (!binary.found || !binary.valid || !binary.path) {
      return { ok: false, detail: "OfficeCLI 未就绪，无法读取插件列表。" };
    }
    const result = await this.exec(binary.path, ["plugins", "list"], { timeoutMs: 15_000 });
    if (result.code !== 0) {
      return { ok: false, detail: `officecli plugins list 失败：${result.error || result.stderr.trim() || result.stdout.trim()}` };
    }
    const output = `${result.stdout}\n${result.stderr}`.trim();
    if (/no plugins installed/i.test(output)) {
      return { ok: true, detail: "未安装可选插件（PDF 导出等插件可按需安装，不影响核心编辑）。" };
    }
    const lines = output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
      .filter((line) => !/^plugins extend|^see:\s/i.test(line));
    return { ok: true, detail: lines.length > 0 ? `已安装插件：${lines.slice(0, 6).join("；")}` : (output || "插件列表为空") };
  }

  async status(options: { fresh?: boolean } = {}): Promise<OfficeCliStatusDto> {
    if (!options.fresh && this.statusCacheMs > 0 && this.cachedStatus && Date.now() - this.cachedStatus.at < this.statusCacheMs) {
      return this.cachedStatus.value;
    }
    const binary = await this.probeBinary();
    const selection = this.readSkillSelection();
    const skill: OfficeCliSkillStatusDto = {
      source: selection.source,
      ...(selection.dir ? { path: join(selection.dir, "SKILL.md") } : {}),
      ...(selection.version ? { version: selection.version } : {}),
      ...(selection.builtinVersion ? { builtinVersion: selection.builtinVersion } : {}),
      ...(selection.upgradedVersion ? { upgradedVersion: selection.upgradedVersion } : {}),
      ...(selection.detail ? { detail: selection.detail } : {}),
    };
    const browser = this.probeBrowser();
    const cjkFonts = await this.probeCjkFonts();
    const soffice = this.probeSoffice();
    const plugins = await this.probePlugins(binary);
    const pathEntries = officeCliPathEntries({
      myBuddyDir: this.myBuddyDir,
      platform: this.platform,
      env: this.env,
      homeDir: this.homeDir,
      browserPath: browser.path,
    });
    const value: OfficeCliStatusDto = {
      binary,
      skill,
      browser,
      cjkFonts,
      soffice,
      plugins,
      pathEntries,
      managedBinDir: this.binDir,
      ready: Boolean(binary.found && binary.valid && skill.source !== "missing"),
      checkedAt: Date.now(),
    };
    if (this.statusCacheMs > 0) this.cachedStatus = { at: Date.now(), value };
    return value;
  }

  /* ------------------------------ 网络下载与升级 ------------------------------ */

  private async fetchResponse(url: string, timeoutMs: number, redirect: RequestRedirect = "follow"): Promise<Response> {
    const response = await this.fetchImpl(url, {
      redirect,
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "user-agent": "MyBuddy-OfficeCLI-Runtime" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    return response;
  }

  private parseTagFromUrl(url: string): string | undefined {
    const match = url.match(/\/releases\/tag\/(v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)(?:$|[?#/])/);
    return match?.[1];
  }

  /** 解析远端最新版本 tag：镜像跳转优先，失败回退 GitHub Releases。 */
  async resolveLatestTag(): Promise<{ tag: string; version: string }> {
    const attempts = [`${MIRROR_BASE}/releases/latest`, `${GITHUB_RELEASES}/latest`];
    let lastError: unknown;
    for (const url of attempts) {
      try {
        const response = await this.fetchImpl(url, {
          redirect: "follow",
          signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
          headers: { "user-agent": "MyBuddy-OfficeCLI-Runtime" },
        });
        const finalUrl = String((response as unknown as { url?: string }).url ?? url);
        const tag = this.parseTagFromUrl(finalUrl);
        const version = normalizeOfficeCliVersion(tag);
        if (tag && version) return { tag, version };
        if (response.body) {
          try { await response.body.cancel(); } catch { /* ignore */ }
        }
        lastError = new Error(`无法从 ${url} 解析最新版本（最终地址：${finalUrl || "无"}）`);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private mirrorAssetUrl(tag: string, file: string): string {
    return `${MIRROR_BASE}/releases/download/${tag}/${file}`;
  }

  private githubAssetUrl(tag: string, file: string): string {
    return `${GITHUB_RELEASES}/download/${tag}/${file}`;
  }

  private async downloadFromMirrorOrGithub(
    tag: string,
    file: string,
    options: { timeoutMs?: number; onProgress?: (received: number, total?: number) => void } = {},
  ): Promise<{ bytes: Uint8Array; source: "mirror" | "github" }> {
    const urls: Array<{ url: string; source: "mirror" | "github" }> = [
      { url: this.mirrorAssetUrl(tag, file), source: "mirror" },
      { url: this.githubAssetUrl(tag, file), source: "github" },
    ];
    let lastError: unknown;
    for (const entry of urls) {
      try {
        const response = await this.fetchResponse(entry.url, options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS);
        const bytes = await readResponseBytes(response, (received, total) => options.onProgress?.(received, total));
        options.onProgress?.(bytes.byteLength, bytes.byteLength);
        return { bytes, source: entry.source };
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(`下载 ${file} 失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  private async downloadTextWithFallback(tag: string, file: string, rawPath?: string): Promise<string | undefined> {
    const urls: string[] = [this.mirrorAssetUrl(tag, file), this.githubAssetUrl(tag, file)];
    if (rawPath) urls.push(`${GITHUB_RAW}/${tag}/${rawPath}`);
    for (const url of urls) {
      try {
        const response = await this.fetchResponse(url, CHECK_TIMEOUT_MS);
        return await response.text();
      } catch { /* try next source */ }
    }
    return undefined;
  }

  private async verifyChecksum(tag: string, file: string, bytes: Uint8Array): Promise<{ verified: boolean; detail?: string }> {
    const sums = await this.downloadTextWithFallback(tag, "SHA256SUMS");
    if (!sums) return { verified: false, detail: "未获取到 SHA256SUMS，跳过校验" };
    const expected = parseChecksum(sums, file);
    if (!expected) return { verified: false, detail: `SHA256SUMS 中没有 ${file} 的条目` };
    const actual = sha256(bytes);
    if (expected !== actual) throw new Error(`SHA256 校验失败：期望 ${expected}，实际 ${actual}`);
    return { verified: true, detail: `SHA256 校验通过（${actual.slice(0, 12)}…）` };
  }

  private writeFileAtomic(target: string, content: string | Uint8Array): void {
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.tmp`;
    rmSync(tmp, { force: true });
    writeFileSync(tmp, content);
    try {
      renameSync(tmp, target);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  private async fetchSkillForTag(tag: string): Promise<{ content: string; version: string }> {
    const content = await this.downloadTextWithFallback(tag, "SKILL.md", "SKILL.md");
    if (!content || !content.trim()) throw new Error(`无法获取 ${tag} 的 SKILL.md`);
    if (!/^---\s*\r?\n[\s\S]*?name\s*:\s*officecli\b[\s\S]*?\r?\n---/m.test(content)) {
      throw new Error(`${tag} 的 SKILL.md 缺少 name: officecli`);
    }
    const version = normalizeOfficeCliVersion(tag);
    if (!version) throw new Error(`无效版本 tag：${tag}`);
    return { content, version };
  }

  private writeSkillUpgrade(tag: string, version: string, content: string): void {
    const skillDir = this.skillDir;
    mkdirSync(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    const manifestPath = join(skillDir, "manifest.json");
    const skillBackup = `${skillPath}.bak`;
    const manifestBackup = `${manifestPath}.bak`;
    if (existsSync(skillPath)) {
      rmSync(skillBackup, { force: true });
      renameSync(skillPath, skillBackup);
    }
    if (existsSync(manifestPath)) {
      rmSync(manifestBackup, { force: true });
      renameSync(manifestPath, manifestBackup);
    }
    try {
      this.writeFileAtomic(skillPath, content);
      this.writeFileAtomic(manifestPath, JSON.stringify({
        id: OFFICECLI_SKILL_ID,
        name: "OfficeCLI",
        version,
        tag,
        sourceRepo: OFFICE_CLI_REPO,
        updatedAt: new Date().toISOString(),
        skillFile: "SKILL.md",
      }, null, 2));
    } catch (error) {
      if (existsSync(skillBackup)) {
        rmSync(skillPath, { force: true });
        renameSync(skillBackup, skillPath);
      }
      if (existsSync(manifestBackup)) {
        rmSync(manifestPath, { force: true });
        renameSync(manifestBackup, manifestPath);
      }
      throw error;
    }
    rmSync(skillBackup, { force: true });
    rmSync(manifestBackup, { force: true });
  }

  private writeState(input: Record<string, unknown>): void {
    this.writeFileAtomic(this.statePath, JSON.stringify(input, null, 2));
  }

  private readState(): Record<string, unknown> | null {
    try {
      return JSON.parse(readFileSync(this.statePath, "utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  /** 下载、校验并原子安装指定 tag 的二进制与 Skill。 */
  private async installTag(tag: string, version: string, options: { forceBinary?: boolean } = {}): Promise<{ binaryInstalled: boolean; skillInstalled: boolean; checksumDetail?: string; source?: string }> {
    const asset = this.assetName;
    this.emitProgress({ phase: "downloading", detail: `下载 OfficeCLI ${tag}（${asset}）…` });
    const downloaded = await this.downloadFromMirrorOrGithub(tag, asset, {
      onProgress: (received, total) => this.emitProgress({
        phase: "downloading",
        detail: `下载 OfficeCLI ${tag}（${asset}）…`,
        receivedBytes: received,
        totalBytes: total,
      }),
    });
    this.emitProgress({ phase: "verifying", detail: "校验 SHA256 与可执行性…" });
    const checksum = await this.verifyChecksum(tag, asset, downloaded.bytes);
    // 同 tag 的 SKILL.md 在替换前拿到：任一资源失败都不改动当前已装版本。
    const skill = await this.fetchSkillForTag(tag);

    mkdirSync(this.binDir, { recursive: true });
    const target = this.binaryPath;
    const tmp = `${target}.tmp`;
    const backup = `${target}.bak`;
    rmSync(tmp, { force: true });
    try {
      writeFileSync(tmp, downloaded.bytes);
      if (this.platform !== "windows") chmodSync(tmp, 0o755);
      const check = await this.runVersion(tmp);
      if (!check.valid || check.version !== version) {
        throw new Error(`新二进制 --version 校验失败：期望 ${version}，实际 ${check.version ?? "无法解析"}（${check.problem ?? "未知"}）`);
      }
      rmSync(backup, { force: true });
      if (existsSync(target)) renameSync(target, backup);
      try {
        renameSync(tmp, target);
        if (this.platform !== "windows") chmodSync(target, 0o755);
      } catch (error) {
        if (existsSync(backup)) {
          rmSync(target, { force: true });
          renameSync(backup, target);
        }
        throw error;
      }
      this.emitProgress({ phase: "skill", detail: `写入 officecli Skill（${version}）…` });
      try {
        this.writeSkillUpgrade(tag, version, skill.content);
      } catch (error) {
        // 二进制已替换但 Skill 写入失败：回滚二进制，保持版本一致。
        if (existsSync(backup)) {
          rmSync(target, { force: true });
          renameSync(backup, target);
        } else {
          rmSync(target, { force: true });
        }
        throw error;
      }
      this.writeState({
        version,
        tag,
        asset,
        source: downloaded.source,
        checksumVerified: checksum.verified,
        installedAt: new Date().toISOString(),
        skillVersion: version,
      });
      this.onSkillChanged?.();
      this.cachedStatus = undefined;
      return {
        binaryInstalled: true,
        skillInstalled: true,
        checksumDetail: checksum.detail,
        source: downloaded.source,
      };
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  private async syncSkillForInstalledBinary(tag: string, version: string): Promise<boolean> {
    const selection = this.readSkillSelection();
    if (selection.source !== "missing" && selection.version === version) return false;
    const skill = await this.fetchSkillForTag(tag);
    this.emitProgress({ phase: "skill", detail: `写入 officecli Skill（${version}）…` });
    this.writeSkillUpgrade(tag, version, skill.content);
    this.onSkillChanged?.();
    this.cachedStatus = undefined;
    return true;
  }

  /** 一键安装 / 修复环境：已就绪时补齐 Skill；缺失或损坏时下载最新版。 */
  async install(): Promise<OfficeCliOperationResultDto> {
    return this.serializeOperation(async () => {
      this.emitProgress({ phase: "checking", detail: "检查本机 OfficeCLI 环境…" });
      const current = await this.status({ fresh: true });
      try {
        if (current.binary.found && current.binary.valid && current.binary.version) {
          const version = current.binary.version;
          const tag = `v${version}`;
          const skillSynced = await this.syncSkillForInstalledBinary(tag, version);
          this.emitProgress({ phase: "done", detail: skillSynced ? `已使用本机 OfficeCLI ${version} 并同步 Skill` : `OfficeCLI ${version} 已就绪` });
          const status = await this.status({ fresh: true });
          return {
            ok: true,
            message: skillSynced
              ? `已检测到 OfficeCLI ${version}，并已同步同版本 Skill。`
              : `OfficeCLI ${version} 已就绪（二进制来自${current.binary.source === "managed" ? "托管目录" : "系统 PATH"}）。`,
            status,
          };
        }
        const latest = await this.resolveLatestTag();
        const installed = await this.installTag(latest.tag, latest.version);
        const status = await this.status({ fresh: true });
        this.emitProgress({ phase: "done", detail: `OfficeCLI ${latest.version} 安装完成` });
        return {
          ok: true,
          message: `已安装 OfficeCLI ${latest.version}（来自${installed.source === "mirror" ? "镜像" : "GitHub"}，${installed.checksumDetail ?? ""}）并同步 Skill。`,
          status,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.emitProgress({ phase: "error", detail: message });
        return { ok: false, message: `OfficeCLI 安装失败：${message}`, error: message, status: await this.status({ fresh: true }) };
      }
    });
  }

  async checkUpdate(): Promise<OfficeCliUpdateCheckDto> {
    const current = await this.status({ fresh: true });
    const currentVersion = current.binary.valid ? current.binary.version : undefined;
    const skillVersion = current.skill.version;
    try {
      const latest = await this.resolveLatestTag();
      const binaryOutdated = !currentVersion || compareOfficeCliVersions(latest.version, currentVersion) > 0;
      const skillOutdated = !skillVersion || compareOfficeCliVersions(latest.version, skillVersion) > 0
        || current.skill.source !== "upgraded";
      return {
        currentVersion,
        latestVersion: latest.version,
        latestTag: latest.tag,
        skillVersion,
        updateAvailable: binaryOutdated || skillOutdated,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        currentVersion,
        skillVersion,
        updateAvailable: false,
        error: `检查更新失败：${message}`,
      };
    }
  }

  /** 升级二进制与 Skill 到远端最新 release tag（严格同版本）。 */
  async upgrade(): Promise<OfficeCliOperationResultDto> {
    return this.serializeOperation(async () => {
      this.emitProgress({ phase: "checking", detail: "检查 OfficeCLI 更新…" });
      try {
        const latest = await this.resolveLatestTag();
        const current = await this.status({ fresh: true });
        const currentVersion = current.binary.valid ? current.binary.version : undefined;
        const skillSelection = this.readSkillSelection();
        const binaryNeeds = !current.binary.found || !current.binary.valid || !currentVersion
          || compareOfficeCliVersions(latest.version, currentVersion) > 0;
        const skillNeeds = skillSelection.source !== "upgraded" || skillSelection.version !== latest.version;
        if (!binaryNeeds && !skillNeeds) {
          this.emitProgress({ phase: "done", detail: `已是最新版本 ${latest.version}` });
          return {
            ok: true,
            message: `OfficeCLI 已是最新版本 ${latest.version}。`,
            status: current,
            update: { currentVersion, latestVersion: latest.version, latestTag: latest.tag, skillVersion: skillSelection.version, updateAvailable: false },
          };
        }
        if (!binaryNeeds && currentVersion && compareOfficeCliVersions(currentVersion, latest.version) === 0 && skillNeeds) {
          // 二进制已是目标版本（例如系统安装的当前版本），只同步 Skill 到同一 tag，保持严格一致。
          const skill = await this.fetchSkillForTag(latest.tag);
          this.emitProgress({ phase: "skill", detail: `写入 officecli Skill（${latest.version}）…` });
          this.writeSkillUpgrade(latest.tag, latest.version, skill.content);
          this.onSkillChanged?.();
          this.cachedStatus = undefined;
        } else {
          await this.installTag(latest.tag, latest.version);
        }
        const status = await this.status({ fresh: true });
        this.emitProgress({ phase: "done", detail: `已升级到 ${latest.version}` });
        return {
          ok: true,
          message: `已升级到 OfficeCLI ${latest.version}，二进制与 Skill 已同步。`,
          status,
          update: { currentVersion, latestVersion: latest.version, latestTag: latest.tag, skillVersion: status.skill.version, updateAvailable: false },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.emitProgress({ phase: "error", detail: message });
        return { ok: false, message: `OfficeCLI 升级失败：${message}`, error: message, status: await this.status({ fresh: true }) };
      }
    });
  }

  private serializeOperation(run: () => Promise<OfficeCliOperationResultDto>): Promise<OfficeCliOperationResultDto> {
    if (this.operationInFlight) return Promise.resolve({ ok: false, message: "OfficeCLI 操作正在进行中，请稍候。", error: "busy" });
    const task = run().finally(() => {
      if (this.operationInFlight === task) this.operationInFlight = null;
    });
    this.operationInFlight = task;
    return task;
  }
}

/** 清理已安装升级层（测试/诊断用；不影响用户主动环境时请勿直接调用）。 */
export function resetOfficeCliRuntime(stateDir: string): void {
  rmSync(stateDir, { recursive: true, force: true });
}
