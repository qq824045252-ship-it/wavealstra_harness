import { dialog, type IpcMain, type IpcMainInvokeEvent } from "electron";
import { shell } from "electron";
import type { MailAccountInput, MailDraftReplyRequest, MailGroupInput, MailListQuery, MailSendInput } from "../../shared/mail-domain";
import { MailIpc, type MailFlagRequest } from "../../shared/mail-ipc";
import type { MailService } from "./MailService";

export interface MailIpcHost {
  ipcMain: IpcMain;
  service: MailService;
  /** 只接受主窗口主框架的请求；与 Google/Dots 设置通道同一套校验。 */
  assertSender: (event: IpcMainInvokeEvent) => void;
}

/**
 * `mail:*` 通道注册。全部是薄转发：参数守卫 + 调 `MailService`，
 * 业务判断留在服务层，方便脱离 Electron 单测。
 */
export function registerMailIpc({ ipcMain, service, assertSender }: MailIpcHost): void {
  ipcMain.handle(MailIpc.snapshot, async (event) => {
    assertSender(event);
    return service.snapshot();
  });

  ipcMain.handle(MailIpc.list, (event, query: MailListQuery) => {
    assertSender(event);
    if (!query || typeof query.view !== "string") throw new Error("请指定邮箱视图。");
    return service.list(query);
  });

  ipcMain.handle(MailIpc.detail, async (event, request: { messageId?: string; markRead?: boolean }) => {
    assertSender(event);
    if (!request || typeof request.messageId !== "string" || !request.messageId.trim()) throw new Error("请指定要读取的邮件。");
    return service.detail(request.messageId.trim(), { markRead: request.markRead });
  });

  ipcMain.handle(MailIpc.setFlags, async (event, request: MailFlagRequest) => {
    assertSender(event);
    if (!request || !Array.isArray(request.messageIds)) throw new Error("请指定要修改的邮件。");
    return service.setFlags(request.messageIds, request.action);
  });

  ipcMain.handle(MailIpc.createGroup, async (event, input: MailGroupInput) => {
    assertSender(event);
    return service.createGroup(input ?? { name: "" });
  });

  ipcMain.handle(MailIpc.updateGroup, async (event, request: { id?: string; input?: MailGroupInput }) => {
    assertSender(event);
    if (!request || typeof request.id !== "string") throw new Error("请指定要修改的分组。");
    return service.updateGroup(request.id, request.input ?? { name: "" });
  });

  ipcMain.handle(MailIpc.deleteGroup, async (event, id: unknown) => {
    assertSender(event);
    if (typeof id !== "string") throw new Error("请指定要删除的分组。");
    return service.deleteGroup(id);
  });

  ipcMain.handle(MailIpc.addAccount, async (event, input: MailAccountInput) => {
    assertSender(event);
    if (!input || typeof input.email !== "string") throw new Error("请填写邮箱地址。");
    return service.addAccount(input);
  });

  ipcMain.handle(MailIpc.discover, async (event, emailOrDomain: unknown) => {
    assertSender(event);
    if (typeof emailOrDomain !== "string" || !emailOrDomain.trim()) return null;
    return service.discoverServer(emailOrDomain.trim());
  });

  ipcMain.handle(MailIpc.updateAccount, async (event, request: { id?: string; input?: MailAccountInput }) => {
    assertSender(event);
    if (!request || typeof request.id !== "string" || !request.input) throw new Error("请指定要修改的账号。");
    return service.updateAccount(request.id, request.input);
  });

  ipcMain.handle(MailIpc.removeAccount, async (event, id: unknown) => {
    assertSender(event);
    if (typeof id !== "string") throw new Error("请指定要删除的账号。");
    return service.removeAccount(id);
  });

  ipcMain.handle(MailIpc.testAccount, async (event, request) => {
    assertSender(event);
    return service.testAccount(request ?? {});
  });

  ipcMain.handle(MailIpc.startOAuth, async (event, request) => {
    assertSender(event);
    return service.startOAuth(request ?? { protocol: "google" });
  });

  ipcMain.handle(MailIpc.cancelOAuth, async (event) => {
    assertSender(event);
    service.cancelOAuth();
  });

  ipcMain.handle(MailIpc.connectGws, async (event, request: { groupId?: string | null }) => {
    assertSender(event);
    return service.connectGwsGoogle({ groupId: request?.groupId ?? null });
  });

  // 只放行固定的两个控制台地址：不给通用 openExternal 开洞。
  ipcMain.handle(MailIpc.openSetupPage, async (event, url: unknown) => {
    assertSender(event);
    const target = typeof url === "string" ? url.trim() : "";
    const allowed = [
      "https://console.cloud.google.com/",
      "https://portal.azure.com/",
    ].some((prefix) => target.startsWith(prefix));
    if (!allowed) throw new Error("这个地址不在允许打开的范围内。");
    await shell.openExternal(target);
  });

  ipcMain.handle(MailIpc.oauthConfig, async (event) => {
    assertSender(event);
    return service.oauthConfig();
  });

  ipcMain.handle(MailIpc.saveOAuthConfig, async (event, patch: unknown) => {
    assertSender(event);
    const source = patch && typeof patch === "object" ? patch as Record<string, unknown> : {};
    const pick = (value: unknown): { clientId?: string; clientSecret?: string; tenantId?: string; proxyUrl?: string } => {
      const entry = value && typeof value === "object" ? value as Record<string, unknown> : {};
      const text = (key: string): string | undefined => (typeof entry[key] === "string" ? entry[key] as string : undefined);
      return {
        clientId: text("clientId"),
        clientSecret: text("clientSecret"),
        tenantId: text("tenantId"),
        proxyUrl: text("proxyUrl"),
      };
    };
    return service.saveOAuthConfig({ google: pick(source.google), microsoft: pick(source.microsoft) });
  });

  ipcMain.handle(MailIpc.sync, async (event, request) => {
    assertSender(event);
    return service.sync(request ?? {});
  });

  ipcMain.handle(MailIpc.syncSettings, async (event) => {
    assertSender(event);
    return service.syncSettings();
  });

  ipcMain.handle(MailIpc.updateSyncSettings, async (event, patch: unknown) => {
    assertSender(event);
    const source = patch && typeof patch === "object" ? patch as Record<string, unknown> : {};
    // 只接受这两个字段：间隔与开关，其余值交给服务层归一。
    return service.updateSyncSettings({
      ...(typeof source.autoSyncEnabled === "boolean" ? { autoSyncEnabled: source.autoSyncEnabled } : {}),
      ...(typeof source.intervalMinutes === "number" ? { intervalMinutes: source.intervalMinutes } : {}),
    });
  });

  ipcMain.handle(MailIpc.send, async (event, input: MailSendInput) => {
    assertSender(event);
    if (!input || typeof input.accountId !== "string") throw new Error("请选择发件账号。");
    return service.send(input);
  });

  ipcMain.handle(MailIpc.saveAttachment, async (event, request: { messageId?: string; attachmentId?: string }) => {
    assertSender(event);
    if (!request || typeof request.messageId !== "string" || typeof request.attachmentId !== "string") {
      throw new Error("请指定要保存的附件。");
    }
    let source: { filename: string; sourcePath: string };
    try {
      source = service.attachmentSource(request.messageId, request.attachmentId);
    } catch (error) {
      return { ok: false, path: null, error: (error as Error).message };
    }
    const picked = await dialog.showSaveDialog({
      title: "保存邮件附件",
      defaultPath: source.filename,
      filters: [{ name: "所有文件", extensions: ["*"] }],
    });
    if (picked.canceled || !picked.filePath) return { ok: false, path: null, error: null };
    try {
      await service.saveAttachmentTo(request.messageId, request.attachmentId, picked.filePath);
      return { ok: true, path: picked.filePath, error: null };
    } catch (error) {
      return { ok: false, path: null, error: (error as Error).message };
    }
  });

  ipcMain.handle(MailIpc.draftReply, async (event, request: MailDraftReplyRequest) => {
    assertSender(event);
    if (!request || typeof request.messageId !== "string") throw new Error("请指定要回复的邮件。");
    return service.draftReply(request);
  });

  ipcMain.handle(MailIpc.translate, async (event, request: { messageId?: string; target?: string }) => {
    assertSender(event);
    if (!request || typeof request.messageId !== "string") throw new Error("请指定要翻译的邮件。");
    return service.translate(request.messageId, request.target);
  });

  ipcMain.handle(MailIpc.trackMessage, async (event, request: { messageId?: string }) => {
    assertSender(event);
    if (!request || typeof request.messageId !== "string") throw new Error("请指定要追踪的邮件。");
    return service.trackMessage(request.messageId);
  });

  ipcMain.handle(MailIpc.createTask, async (event, request: { messageId?: string }) => {
    assertSender(event);
    if (!request || typeof request.messageId !== "string") throw new Error("请指定要转成任务的邮件。");
    return service.createTask(request.messageId);
  });
}
