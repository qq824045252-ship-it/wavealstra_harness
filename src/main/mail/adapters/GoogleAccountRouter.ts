import type { MailAccount, MailFlagAction } from "../../../shared/mail-domain";
import type { MailFolderWrite } from "../MailRepository";
import type {
  MailAdapter,
  MailAdapterCheck,
  MailAdapterCredentials,
  MailAdapterSyncRequest,
  MailAdapterSyncResult,
  MailBodyPayload,
} from "./MailAdapter";

/**
 * 同一个 `google` 协议下有两套通道：
 * - `providerKey === "gws"`：用本机 gws CLI 已有的 Google 授权，不需要任何 Token；
 * - 其它：应用自己走 OAuth + Gmail REST。
 *
 * 按账号分发，避免「一个协议只能有一个适配器」把两种模式焊死。
 */
export class GoogleAccountRouter implements MailAdapter {
  readonly protocol = "google" as const;

  constructor(
    private readonly oauth: MailAdapter,
    private readonly gws: MailAdapter,
  ) {}

  private pick(account: MailAccount): MailAdapter {
    return account.providerKey === "gws" ? this.gws : this.oauth;
  }

  requiresCredentials(account: MailAccount): boolean {
    return account.providerKey !== "gws";
  }

  listFolders(account: MailAccount, credentials: MailAdapterCredentials): Promise<MailFolderWrite[]> {
    return this.pick(account).listFolders(account, credentials);
  }

  sync(account: MailAccount, credentials: MailAdapterCredentials, request: MailAdapterSyncRequest): Promise<MailAdapterSyncResult> {
    return this.pick(account).sync(account, credentials, request);
  }

  fetchBody(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    ref: Parameters<MailAdapter["fetchBody"]>[2],
  ): Promise<MailBodyPayload> {
    return this.pick(account).fetchBody(account, credentials, ref);
  }

  send(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    message: Parameters<MailAdapter["send"]>[2],
  ): Promise<{ messageId: string | null }> {
    return this.pick(account).send(account, credentials, message);
  }

  setFlags(
    account: MailAccount,
    credentials: MailAdapterCredentials,
    targets: Parameters<MailAdapter["setFlags"]>[2],
    action: MailFlagAction,
  ): Promise<void> {
    return this.pick(account).setFlags(account, credentials, targets, action);
  }

  test(account: MailAccount, credentials: MailAdapterCredentials): Promise<MailAdapterCheck[]> {
    return this.pick(account).test(account, credentials);
  }
}
