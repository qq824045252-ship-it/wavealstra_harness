export const FileDialogIpc = {
  start: "file-dialog:start",
  list: "file-dialog:list",
  submit: "file-dialog:submit",
  createFolder: "file-dialog:create-folder",
  setPinned: "file-dialog:set-pinned",
  cancel: "file-dialog:cancel",
} as const;

export interface FileDialogPlace {
  label: string;
  path: string;
  /** 用户固定到侧栏的自定义文件夹；由主进程持久化，常用位置不带此标记。 */
  pinned?: boolean;
}

/**
 * 固定 / 取消固定侧栏文件夹。
 * `directory` 是对话框当前浏览的文件夹，仅用于让返回的常用位置（含盘符根）与界面一致。
 */
export interface FileDialogPinChange {
  path: string;
  pinned: boolean;
  directory?: string;
}

export interface FileDialogEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
  hidden: boolean;
}

export interface FileDialogDirectory {
  path: string;
  parent: string | null;
  entries: FileDialogEntry[];
}

export interface FileDialogState {
  title: string;
  confirmLabel: string;
  mode: "open-file" | "open-directory" | "save";
  multiple: boolean;
  showHidden: boolean;
  theme: "light" | "dark";
  initialName: string;
  filters: Array<{ name: string; extensions: string[] }>;
  places: FileDialogPlace[];
  directory: FileDialogDirectory;
}

export type FileDialogSelection =
  | { kind: "entries"; paths: string[] }
  | { kind: "save"; directory: string; name: string; filter: number; overwrite: boolean };

export type FileDialogSubmission = { state: "accepted" } | { state: "overwrite"; name: string };

export interface FileDialogApi {
  start(): Promise<FileDialogState>;
  list(directory: string): Promise<FileDialogDirectory>;
  submit(selection: FileDialogSelection): Promise<FileDialogSubmission>;
  createFolder(directory: string, name: string): Promise<FileDialogDirectory>;
  setPinned(change: FileDialogPinChange): Promise<FileDialogPlace[]>;
  cancel(): void;
}
