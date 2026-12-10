import { resolveMx } from "node:dns/promises";
import type { MailDiscoveredServer } from "../../shared/mail-domain";
import { inferImapPreset, matchMxToImapPreset } from "../../shared/dots-residents";

export type MxResolver = (domain: string) => Promise<Array<{ exchange: string; priority: number }>>;

/**
 * 邮箱服务器识别：先查内置预设，查不到再看域名 MX 记录。
 *
 * 企业邮箱的自建域名（`@mycompany.com` 托管在阿里 / 腾讯 / 网易）不可能全部预置，
 * 但 MX 一定指向服务商 —— 这一步能救「阿里企业邮箱无法登录」这类问题。
 */
export async function discoverMailServer(
  emailOrDomain: string,
  resolve: MxResolver = resolveMx,
): Promise<MailDiscoveredServer | null> {
  const cleaned = emailOrDomain.trim().toLowerCase();
  if (!cleaned) return null;
  const preset = inferImapPreset(cleaned);
  if (preset) {
    return {
      provider: preset.provider,
      host: preset.host,
      port: preset.port,
      secure: preset.secure,
      smtp: preset.smtp ? { ...preset.smtp } : null,
      authGuide: preset.authGuide,
      source: "preset",
    };
  }
  const at = cleaned.lastIndexOf("@");
  const domain = at >= 0 ? cleaned.slice(at + 1) : cleaned;
  if (!domain || !domain.includes(".")) return null;
  let records: Array<{ exchange: string; priority: number }>;
  try {
    records = await resolve(domain);
  } catch {
    return null;
  }
  for (const record of [...records].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))) {
    const mapped = matchMxToImapPreset(record.exchange ?? "");
    if (!mapped) continue;
    return {
      provider: mapped.provider,
      host: mapped.host,
      port: mapped.port,
      secure: mapped.secure,
      smtp: mapped.smtp ? { ...mapped.smtp } : null,
      authGuide: mapped.authGuide,
      source: "mx",
    };
  }
  return null;
}
