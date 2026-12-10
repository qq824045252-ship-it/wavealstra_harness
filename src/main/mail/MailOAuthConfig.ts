import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { MailOAuthClientConfig, MailOAuthConfigDto, MailOAuthConfigPatch } from "../../shared/mail-domain";

/**
 * OAuth 客户端的全局默认值。
 *
 * Google 桌面客户端换令牌时要带 client_secret（微软公共客户端不需要），
 * 它与 Client ID 一样不是高价值秘密，因此和 Client ID 一起明文存盘；
 * 这里是「填一次，以后所有 Gmail / Microsoft 账号都用它」的地方，账号级高级设置仍然优先。
 */
export type MailOAuthProviderConfig = MailOAuthClientConfig;
export type MailOAuthConfig = MailOAuthConfigDto;

export const EMPTY_OAUTH_CONFIG: MailOAuthConfig = {
  google: { clientId: "", clientSecret: "", tenantId: "", proxyUrl: "" },
  microsoft: { clientId: "", clientSecret: "", tenantId: "", proxyUrl: "" },
};

const configFile = (dir: string): string => join(dir, "mail", "oauth.json");

function providerConfig(raw: unknown): MailOAuthProviderConfig {
  const source = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
  const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
  return {
    clientId: text(source.clientId),
    clientSecret: text(source.clientSecret),
    tenantId: text(source.tenantId),
    proxyUrl: text(source.proxyUrl),
  };
}

export async function readMailOAuthConfig(dir: string): Promise<MailOAuthConfig> {
  try {
    const parsed = JSON.parse(await readFile(configFile(dir), "utf8")) as Record<string, unknown>;
    return { google: providerConfig(parsed.google), microsoft: providerConfig(parsed.microsoft) };
  } catch {
    return { ...EMPTY_OAUTH_CONFIG };
  }
}

/** 只覆盖传进来的字段，其余保持原值；调用方传空串表示「清掉这一项」。 */
export async function saveMailOAuthConfig(dir: string, patch: MailOAuthConfigPatch): Promise<MailOAuthConfig> {
  const current = await readMailOAuthConfig(dir);
  const next: MailOAuthConfig = {
    google: { ...current.google, ...(patch.google ?? {}) },
    microsoft: { ...current.microsoft, ...(patch.microsoft ?? {}) },
  };
  await mkdir(dirname(configFile(dir)), { recursive: true });
  await writeFile(configFile(dir), JSON.stringify(next, null, 2), "utf8");
  return next;
}

/** 账号级覆盖 > 全局默认；合并结果直接喂给 `resolveOAuthClient`。 */
export function mergeOAuthConfig(
  config: MailOAuthConfig,
  provider: "google" | "microsoft",
  override?: { clientId?: string; clientSecret?: string; tenantId?: string; proxyUrl?: string },
): { clientId: string; clientSecret: string; tenantId: string; proxyUrl: string } {
  const base = config[provider] ?? EMPTY_OAUTH_CONFIG[provider];
  const pick = (value: string | undefined, fallback: string): string => (value?.trim() ? value.trim() : fallback);
  return {
    clientId: pick(override?.clientId, base.clientId),
    clientSecret: pick(override?.clientSecret, base.clientSecret),
    tenantId: pick(override?.tenantId, base.tenantId),
    proxyUrl: pick(override?.proxyUrl, base.proxyUrl),
  };
}
