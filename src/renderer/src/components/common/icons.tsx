import { UiIcon, createUiIcon, type UiIconProps } from "@mybuddy/shared/icons";

export type IconProps = UiIconProps;

export const IconPiLogo = createUiIcon("pi");

export const IconPlus = createUiIcon("add");
export const IconSquarePlus = createUiIcon("add-square");
export const IconPencil = createUiIcon("edit");
export const IconSearch = createUiIcon("search");
export const IconPanel = createUiIcon("panel-left");
export const IconFilter = createUiIcon("filter");
export const IconFolder = createUiIcon("folder");
export const IconFolderOpen = createUiIcon("folder-open");
export const IconFolderKanban = createUiIcon("projects");
export const IconOpenExternal = createUiIcon("open-external");
export const IconChevronDown = createUiIcon("chevron-down");
export const IconChevronUp = createUiIcon("chevron-up");
export const IconChevronRight = createUiIcon("chevron-right");
export const IconChevronLeft = createUiIcon("chevron-left");
export const IconBell = createUiIcon("notifications");
export const IconSettings = createUiIcon("settings");
export const IconSettingsGear = createUiIcon("settings-gear");
export const IconDiagnostics = createUiIcon("diagnostics");
export const IconConversation = createUiIcon("conversation");
export const IconMessages = createUiIcon("messages");
export const IconNewConversation = createUiIcon("new-conversation");
export const IconWand = createUiIcon("wand");
export const IconBrain = createUiIcon("brain");
export const IconZap = createUiIcon("run-overview");
export const IconUsers = createUiIcon("users");
export const IconBlocks = createUiIcon("tools");
export const IconPuzzle = createUiIcon("extensions");
export const IconLink = createUiIcon("link");
export const IconBook = createUiIcon("book");
export const IconSparkles = createUiIcon("sparkles");
export const IconGrid = createUiIcon("workbench");
export const IconCompass = createUiIcon("compass");
export const IconArrowUp = createUiIcon("send");
export const IconMic = createUiIcon("microphone");
export const IconCopy = createUiIcon("copy");
export const IconThumbsUp = createUiIcon("thumbs-up");
export const IconThumbsDown = createUiIcon("thumbs-down");
export const IconRefresh = createUiIcon("refresh");
export const IconShare = createUiIcon("share");
export const IconMore = createUiIcon("more");
export const IconPlay = createUiIcon("play");
export const IconPause = createUiIcon("pause");
export function IconPin(props: IconProps): React.JSX.Element {
  return <UiIcon name={props.fill === "currentColor" ? "tab-active" : "pin"} {...props} />;
}
export const IconArchive = createUiIcon("archive");
export const IconAt = createUiIcon("mention");
export const IconTrash = createUiIcon("trash");
export const IconRotate = createUiIcon("history");
export const IconX = createUiIcon("close");
export const IconCheck = createUiIcon("check");
export const IconClock = createUiIcon("clock");
export const IconMail = createUiIcon("mail");
export const IconTarget = createUiIcon("goal");
export const IconDownload = createUiIcon("download");
export const IconExpand = createUiIcon("expand");
export const IconUpload = createUiIcon("upload");
export const IconZoomIn = createUiIcon("zoom-in");
export const IconZoomOut = createUiIcon("zoom-out");
export const IconMaximize = createUiIcon("maximize");
export const IconMinimize = createUiIcon("minimize");
export const IconShield = createUiIcon("shield");
export const IconAlert = createUiIcon("alert");
export const IconCode = createUiIcon("hooks");
export const IconFile = createUiIcon("task-results");
export const IconFileText = createUiIcon("task-results");
export const IconFileGeneric = createUiIcon("file-generic");
export const IconFileSpreadsheet = createUiIcon("file-spreadsheet");
export const IconFileCode = createUiIcon("file-code");
export const IconFileJson = createUiIcon("file-json");
export const IconPresentation = createUiIcon("presentation");
export const IconImage = createUiIcon("image");
export const IconFileArchive = createUiIcon("file-archive");
export const IconFileBox = createUiIcon("artifact");
export const IconStop = createUiIcon("stop");
export const IconEraser = createUiIcon("eraser");
export const IconBroom = createUiIcon("broom");
export const IconList = createUiIcon("list");
export const IconListTodo = createUiIcon("checklist");
export const IconTable = createUiIcon("table");
export const IconColumns = createUiIcon("columns");
export const IconKanban = createUiIcon("task-board-compact");
export const IconCircle = createUiIcon("circle");
export const IconCircleCheck = createUiIcon("circle-check");
export const IconCirclePause = createUiIcon("circle-pause");
export const IconCalendar = createUiIcon("calendar");
export const IconGantt = createUiIcon("gantt");
export const IconArrowUpRight = createUiIcon("arrow-up-right");
export const IconQr = createUiIcon("qr");
export const IconGlobe = createUiIcon("globe");
export const IconGitBranch = createUiIcon("git-branch");
// 剪藏到笔记：一页纸 + 书签角标（图标集 note-bookmark），与右栏工具栏同一套 128 网格
export const IconClipNote = createUiIcon("note-bookmark");
export const IconTerminal = createUiIcon("terminal-compact");
export const IconHardDrive = createUiIcon("drive");
export const IconAppWindow = createUiIcon("app-window");
export const IconBarChart = createUiIcon("usage");
export const IconKeyRound = createUiIcon("secure-key");
export const IconPalette = createUiIcon("palette");
export const IconBtw = createUiIcon("message-dashed");
export const IconMessageDashed = createUiIcon("message-dashed");
export const IconBot = createUiIcon("assistant");
export const IconDots = IconPiLogo;
export const IconPanelRight = createUiIcon("panel-right");
export const IconEye = createUiIcon("eye");
export const IconArrowLeft = createUiIcon("arrow-left");
export const IconArrowRight = createUiIcon("arrow-right");
export const IconFolderPlus = createUiIcon("folder-plus");
export const IconAlertCircle = createUiIcon("alert-circle");
export const IconPermission = createUiIcon("permission");

// 导出 Markdown：图标集里只有 download / upload / share / open-external，语义都不是「导出 md」。
// 这里按同一套 128 网格、同样约 9 单位的笔画自绘：一页带两行正文的纸，右侧留缺口让箭头穿出。
const EXPORT_MARKDOWN_PATHS =
  "M10 16H70V66H61V25H19V107H61V90H70V116H10Z M26 34H56V42H26Z M26 48H50V56H26Z M38 72H88V58L120 78L88 98V84H38Z";

export function IconExportMarkdown({ size = 16, ...props }: IconProps): React.JSX.Element {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 128 128"
      width={size}
      height={size}
      aria-hidden="true"
      focusable="false"
      {...props}
      data-icon="export-markdown"
    >
      <path d={EXPORT_MARKDOWN_PATHS} fill="currentColor" />
    </svg>
  );
}
