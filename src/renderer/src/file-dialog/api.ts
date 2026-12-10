import type { FileDialogApi } from "@shared/file-dialog";

declare global {
  interface Window {
    fileDialog: FileDialogApi;
  }
}

/** 预加载桥：文件对话框窗口在 preload 暴露的唯一 API。 */
export function fileDialogApi(): FileDialogApi {
  return window.fileDialog;
}
