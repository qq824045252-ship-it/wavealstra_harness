/**
 * GitHub 常驻能力的令牌契约。
 *
 * 令牌永远不进 settings.json：优先读本机 `gh auth token`，手填的 PAT 用 safeStorage 加密后
 * 单独存盘。渲染层只能看到「当前用哪种来源」和「能不能测通」，读不回明文。
 */
export type DotsGitHubTokenSource = "gh-cli" | "stored" | "none";

export interface DotsGitHubTokenState {
  source: DotsGitHubTokenSource;
  /** gh CLI 是否可用（可执行 + 已登录）。 */
  ghCliAvailable: boolean;
  /** stored 状态下给出末 4 位，方便确认存的是不是那把。 */
  hint?: string;
}

export interface DotsGitHubRepoSummary {
  fullName: string;
  private: boolean;
  description?: string;
  updatedAt?: string;
}

export const DotsGitHubAuthIpc = {
  state: "dots-github-auth:state",
  saveToken: "dots-github-auth:save",
  clearToken: "dots-github-auth:clear",
  listRepos: "dots-github-auth:listRepos",
} as const;

export interface DotsGitHubAuthApi {
  state(): Promise<DotsGitHubTokenState>;
  saveToken(token: string): Promise<DotsGitHubTokenState>;
  clearToken(): Promise<DotsGitHubTokenState>;
  listRepos(): Promise<DotsGitHubRepoSummary[]>;
}
