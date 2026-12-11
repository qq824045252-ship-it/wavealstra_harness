/** 测试用 electron 桩（ModeProfileStore 等仅引用 shell，测试不触发真实 Electron）。 */
export const shell = {
  openPath: async (): Promise<string> => "",
  openExternal: async (): Promise<void> => undefined,
};
export const app = {
  getAppPath: (): string => process.cwd(),
};
/** AgentService 集成测试：broadcast 需要 BrowserWindow.getAllWindows()（返回空列表即可） */
export class BrowserWindow {
  contentView = {
    addChildView: (): void => undefined,
    removeChildView: (): void => undefined,
  };

  static getAllWindows(): unknown[] {
    return [];
  }
}
export class WebContentsView {
  webContents = {
    loadURL: async (): Promise<void> => undefined,
    setWindowOpenHandler: (): void => undefined,
    on: (): void => undefined,
  };

  setVisible(): void {}
  setBounds(): void {}
}
export class BaseWindow {
  contentView = {
    addChildView: (): void => undefined,
    removeChildView: (): void => undefined,
  };
  isDestroyed(): boolean { return false; }
  destroy(): void {}
}
export const session = {
  fromPartition: () => ({ setPermissionRequestHandler: () => undefined }),
  defaultSession: { setPermissionRequestHandler: () => undefined },
};
export default { app, shell, BrowserWindow, WebContentsView, BaseWindow, session };
export const dialog = { showSaveDialog: async () => ({ canceled: true }) };

/** No encryption available in this non-Electron fixture. Never silently store plaintext. */
export const safeStorage = {
  isEncryptionAvailable: () => false,
  getSelectedStorageBackend: () => "basic_text",
  encryptString: (_value: string): Buffer => { throw new Error("Encryption unavailable in architecture fixture"); },
  decryptString: (_value: Buffer): string => { throw new Error("Encryption unavailable in architecture fixture"); },
};

/** 资料操作分发测试只要模块能加载：IPC 注册、主题、屏幕均为空实现。 */
export const ipcMain = {
  handle: (): void => undefined,
  removeHandler: (): void => undefined,
  on: (): void => undefined,
};
export const nativeTheme = {
  shouldUseDarkColors: false,
  on: (): void => undefined,
};
export const screen = {
  getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 }, scaleFactor: 1 }),
  getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }],
  on: (): void => undefined,
};
