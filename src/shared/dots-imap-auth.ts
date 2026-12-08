/**
 * IMAP / CalDAV 凭据契约：渲染层只能知道「有没有存」和「加密是否可用」，读不回明文。
 */
export interface DotsImapAccountState {
  id: string;
  hasPassword: boolean;
  hasCalDavPassword: boolean;
}

export interface DotsImapCredentialState {
  encryptionAvailable: boolean;
  accounts: DotsImapAccountState[];
}

export interface DotsImapDiscoveredServer {
  provider: string;
  host: string;
  port: number;
  secure: boolean;
  caldavUrl?: string;
  authGuide: string;
  source: "preset" | "srv" | "mx" | "dns-guess";
}

export const DotsImapAuthIpc = {
  state: "dots-imap-auth:state",
  save: "dots-imap-auth:save",
  clear: "dots-imap-auth:clear",
  discover: "dots-imap-auth:discover",
} as const;

export interface DotsImapAuthApi {
  state(): Promise<DotsImapCredentialState>;
  save(request: { accountId: string; password?: string; caldavPassword?: string }): Promise<DotsImapCredentialState>;
  clear(accountId: string): Promise<DotsImapCredentialState>;
  discover(emailOrDomain: string): Promise<DotsImapDiscoveredServer | null>;
}
