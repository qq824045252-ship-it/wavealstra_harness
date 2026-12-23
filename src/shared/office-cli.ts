/**
 * OfficeCLI 托管运行时 / Skill / IPC 契约（Main ↔ Renderer 与 Preload 共用）。
 *
 * - 二进制与升级 Skill 落在 `~/.mybuddy/runtimes/officecli/`；
 * - 随包内置 Skill 基线位于 `builtin-skills/officecli/`；
 * - 不包含任何凭据。
 */

export const OFFICECLI_SKILL_ID = "officecli";

export const OfficeCliIpc = {
  status: "officecli:status",
  install: "officecli:install",
  checkUpdate: "officecli:check-update",
  upgrade: "officecli:upgrade",
  progress: "officecli:progress",
} as const;

export type OfficeCliProgressPhase =
  | "checking"
  | "downloading"
  | "verifying"
  | "replacing"
  | "skill"
  | "done"
  | "error";

export interface OfficeCliProgressEvent {
  phase: OfficeCliProgressPhase;
  detail: string;
  receivedBytes?: number;
  totalBytes?: number;
}

export interface OfficeCliBinaryStatusDto {
  found: boolean;
  path?: string;
  source: "managed" | "system" | null;
  version?: string;
  valid: boolean;
  problem?: string;
}

export interface OfficeCliSkillStatusDto {
  source: "upgraded" | "builtin" | "missing";
  path?: string;
  version?: string;
  builtinVersion?: string;
  upgradedVersion?: string;
  detail?: string;
}

export interface OfficeCliBrowserStatusDto {
  found: boolean;
  path?: string;
  pathDir?: string;
  detail: string;
}

export interface OfficeCliEnvironmentItemDto {
  found: boolean;
  path?: string;
  detail: string;
}

export interface OfficeCliStatusDto {
  binary: OfficeCliBinaryStatusDto;
  skill: OfficeCliSkillStatusDto;
  browser: OfficeCliBrowserStatusDto;
  cjkFonts: { ok: boolean; detail: string };
  soffice: OfficeCliEnvironmentItemDto;
  plugins: { ok: boolean; detail: string };
  /** 注入子进程 PATH 前置的目录（托管 bin 与检测到的无头浏览器目录）。 */
  pathEntries: string[];
  managedBinDir: string;
  ready: boolean;
  checkedAt: number;
}

export interface OfficeCliUpdateCheckDto {
  currentVersion?: string;
  latestVersion?: string;
  latestTag?: string;
  skillVersion?: string;
  updateAvailable: boolean;
  error?: string;
}

export interface OfficeCliOperationResultDto {
  ok: boolean;
  message: string;
  error?: string;
  status?: OfficeCliStatusDto;
  update?: OfficeCliUpdateCheckDto;
}

export interface OfficeCliApi {
  status(): Promise<OfficeCliStatusDto>;
  install(): Promise<OfficeCliOperationResultDto>;
  checkUpdate(): Promise<OfficeCliUpdateCheckDto>;
  upgrade(): Promise<OfficeCliOperationResultDto>;
  onProgress(callback: (event: OfficeCliProgressEvent) => void): () => void;
}
