import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { safeStorage } from "electron";
import type { MailCredentialState } from "../../shared/mail-domain";

/**
 * 邮箱凭据：授权码 / OAuth Token 全部经 Electron `safeStorage` 加密落盘，
 * 渲染层只能读「有没有存、过期时间」，明文只在主进程内存里出现。
 *
 * 与 Dots 的 `dots/imap-accounts.json` 同一套安全边界；首次启动会把旧文件里的
 * IMAP 密码按邮箱地址搬迁到 `mail/credentials.json`（原文件保持不动）。
 */
export interface MailSecrets {
  password?: string;
  caldavPassword?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiresAt?: number;
}

/** 便于测试注入的最小加密接口；默认实现走 Electron safeStorage。 */
export interface MailCredentialCipher {
  available(): boolean;
  encrypt(text: string): Buffer;
  decrypt(buffer: Buffer): string;
}

const defaultCipher: MailCredentialCipher = {
  available: () => safeStorage.isEncryptionAvailable(),
  encrypt: (text) => safeStorage.encryptString(text),
  decrypt: (buffer) => safeStorage.decryptString(buffer),
};

interface SealedFile {
  version: number;
  ciphertext: string;
}

const credentialsFile = (dir: string): string => join(dir, "mail", "credentials.json");
const legacyDotsFile = (dir: string): string => join(dir, "dots", "imap-accounts.json");

async function readSealed<T>(path: string, cipher: MailCredentialCipher, fallback: T): Promise<T> {
  if (!cipher.available()) return fallback;
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as Partial<SealedFile>;
    if (!raw.ciphertext || typeof raw.ciphertext !== "string") return fallback;
    return JSON.parse(cipher.decrypt(Buffer.from(raw.ciphertext, "base64"))) as T;
  } catch {
    return fallback;
  }
}

async function writeSealed(path: string, value: unknown, cipher: MailCredentialCipher): Promise<void> {
  if (!cipher.available()) throw new Error("当前系统不支持安全存储，无法保存邮箱密码。");
  await mkdir(dirname(path), { recursive: true });
  const sealed: SealedFile = { version: 1, ciphertext: cipher.encrypt(JSON.stringify(value)).toString("base64") };
  await writeFile(path, JSON.stringify(sealed), "utf8");
}

/** 全部账号的密文内容（内部使用，绝不跨 IPC）。 */
export async function readMailSecrets(
  dir: string,
  cipher: MailCredentialCipher = defaultCipher,
): Promise<Record<string, MailSecrets>> {
  return readSealed<Record<string, MailSecrets>>(credentialsFile(dir), cipher, {});
}

export async function getMailSecret(
  dir: string,
  accountId: string,
  cipher: MailCredentialCipher = defaultCipher,
): Promise<MailSecrets | undefined> {
  const all = await readMailSecrets(dir, cipher);
  return all[accountId];
}

export async function saveMailCredential(
  dir: string,
  accountId: string,
  secrets: MailSecrets,
  cipher: MailCredentialCipher = defaultCipher,
): Promise<void> {
  const all = await readMailSecrets(dir, cipher);
  all[accountId] = { ...all[accountId], ...secrets };
  await writeSealed(credentialsFile(dir), all, cipher);
}

export async function clearMailCredential(
  dir: string,
  accountId: string,
  cipher: MailCredentialCipher = defaultCipher,
): Promise<void> {
  const all = await readMailSecrets(dir, cipher);
  if (!(accountId in all)) return;
  delete all[accountId];
  if (Object.keys(all).length) await writeSealed(credentialsFile(dir), all, cipher);
  else await rm(credentialsFile(dir), { force: true });
}

export async function mailCredentialState(
  dir: string,
  accounts: Array<{ id: string }>,
  cipher: MailCredentialCipher = defaultCipher,
): Promise<MailCredentialState> {
  const all = await readMailSecrets(dir, cipher);
  return {
    encryptionAvailable: cipher.available(),
    accounts: accounts.map((account) => {
      const stored = all[account.id];
      return {
        id: account.id,
        hasPassword: Boolean(stored?.password),
        hasOAuthToken: Boolean(stored?.refreshToken || stored?.accessToken),
        tokenExpiresAt: stored?.tokenExpiresAt ?? null,
      };
    }),
  };
}

export interface LegacyMigrationResult {
  /** 从旧 Dots 文件搬迁成功的邮箱地址。 */
  migrated: string[];
  /** 旧文件存在但没有对应新账号的地址（保留原样，等用户添加账号时再补）。 */
  pending: string[];
}

/** 启动时的一次性迁移：把仓库里已有账号和旧 Dots IMAP 账号对上，搬密码。 */
export async function migrateLegacyForAccounts(
  dir: string,
  accounts: Array<{ id: string; email: string }>,
  dotsAccounts: Array<{ id: string; imap: { user: string } }>,
): Promise<string[]> {
  const byId = new Map(dotsAccounts.map((account) => [account.id, account.imap.user]));
  const result = await migrateLegacyDotsCredentials(dir, accounts, (id) => byId.get(id));
  return result.migrated;
}

/**
 * 把旧 `dots/imap-accounts.json` 里的 IMAP 密码按邮箱地址搬迁到新凭据文件。
 *
 * 只在目标账号还没有密码时写入；`dotsEmailOf` 由调用方用 Dots 设置里的账号表提供，
 * 因为旧文件只按 dots 账号 id 索引，本身不带邮箱地址。
 */
export async function migrateLegacyDotsCredentials(
  dir: string,
  accounts: Array<{ id: string; email: string }>,
  dotsEmailOf: (dotsAccountId: string) => string | undefined,
  cipher: MailCredentialCipher = defaultCipher,
): Promise<LegacyMigrationResult> {
  const legacy = await readSealed<Record<string, MailSecrets>>(legacyDotsFile(dir), cipher, {});
  const entries = Object.entries(legacy).filter(([, secrets]) => Boolean(secrets?.password));
  if (!entries.length) return { migrated: [], pending: [] };

  const byEmail = new Map<string, MailSecrets>();
  for (const [dotsAccountId, secrets] of entries) {
    const email = dotsEmailOf(dotsAccountId)?.trim().toLowerCase();
    if (email) byEmail.set(email, secrets);
  }

  const all = await readMailSecrets(dir, cipher);
  const migrated: string[] = [];
  const matched = new Set<string>();
  for (const account of accounts) {
    const email = account.email.trim().toLowerCase();
    const secrets = byEmail.get(email);
    if (!secrets) continue;
    matched.add(email);
    if (all[account.id]?.password) continue;
    all[account.id] = { ...all[account.id], password: secrets.password, ...(secrets.caldavPassword ? { caldavPassword: secrets.caldavPassword } : {}) };
    migrated.push(account.email);
  }
  if (migrated.length) await writeSealed(credentialsFile(dir), all, cipher);

  const pending = [...byEmail.keys()].filter((email) => !matched.has(email));
  return { migrated, pending };
}
