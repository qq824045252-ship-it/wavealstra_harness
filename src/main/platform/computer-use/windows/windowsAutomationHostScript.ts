import { WINDOWS_SHELL_OVERLAY_NATIVE_MATCH } from "./windowsShellOverlayPolicy";
import { WINDOWS_OWNED_INPUT_SCRIPT } from "./windowsOwnedInputScript";
import { WINDOWS_UIA_SCRIPT } from "./windowsUiaScript";

/**
 * Persistent Windows automation host. Stdout is reserved for one NDJSON
 * response per request; diagnostics use stderr so protocol framing is stable.
 */
export const WINDOWS_AUTOMATION_HOST_SCRIPT = String.raw`
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$null = Add-Type -AssemblyName UIAutomationClient
$null = Add-Type -AssemblyName UIAutomationTypes
$null = Add-Type -AssemblyName WindowsBase
$null = Add-Type -AssemblyName System.Windows.Forms
$null = Add-Type -AssemblyName System.Drawing

$source = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;

public static class MyBuddyWindowsAutomation {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Auto)] public struct MONITORINFO {
    public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags;
  }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public InputUnion U; }
  [StructLayout(LayoutKind.Explicit)] public struct InputUnion { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public UIntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public UIntPtr dwExtraInfo; }

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr hWnd, bool altTab);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetActiveWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int key);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern uint GetWindowsDirectory(StringBuilder buffer, uint size);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint access, bool inheritHandle, uint processId);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] public static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder path, ref uint size);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr handle);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint source, uint target, bool attach);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int command);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT point);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFO info);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT point);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("kernel32.dll")] public static extern ulong GetTickCount64();
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll", SetLastError=true)] public static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll", SetLastError=true)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, IntPtr lParam, uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll")] public static extern IntPtr ChildWindowFromPointEx(IntPtr hWndParent, POINT pt, uint flags);
  [DllImport("user32.dll")] public static extern int MapWindowPoints(IntPtr hWndFrom, IntPtr hWndTo, ref POINT pt, uint count);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint flags);
  [DllImport("user32.dll", SetLastError=true)] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

  public static void EnablePerMonitorDpi() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
  }
  public static string Title(IntPtr hWnd) {
    int length = GetWindowTextLength(hWnd); if (length <= 0) return "";
    var text = new StringBuilder(length + 1); GetWindowText(hWnd, text, text.Capacity); return text.ToString();
  }
  public static string ClassName(IntPtr hWnd) {
    var text = new StringBuilder(512); GetClassName(hWnd, text, text.Capacity); return text.ToString();
  }
  public static uint ProcessId(IntPtr hWnd) { uint pid; GetWindowThreadProcessId(hWnd, out pid); return pid; }
  public static string WindowsDirectory() {
    var directory = new StringBuilder(32768);
    uint size = GetWindowsDirectory(directory, (uint)directory.Capacity);
    return size > 0 && size < directory.Capacity ? directory.ToString() : "";
  }
  public static string ProcessImagePath(uint processId) {
    IntPtr process = OpenProcess(0x1000, false, processId);
    if (process == IntPtr.Zero) return "";
    try {
      var path = new StringBuilder(32768); uint size = (uint)path.Capacity;
      return QueryFullProcessImageName(process, 0, path, ref size) ? path.ToString() : "";
    } finally { CloseHandle(process); }
  }
  public static string ProcessNameFast(uint processId) {
    string path = ProcessImagePath(processId);
    if (!String.IsNullOrEmpty(path)) {
      int slash = path.LastIndexOf('\\');
      string file = slash >= 0 ? path.Substring(slash + 1) : path;
      int dot = file.LastIndexOf('.');
      return dot > 0 ? file.Substring(0, dot) : file;
    }
    try { return System.Diagnostics.Process.GetProcessById((int)processId).ProcessName; } catch { return ""; }
  }
  public static void WakeChromiumAccessibility(IntPtr hWnd) {
    try {
      UIntPtr ignored;
      // WM_GETOBJECT (0x003D) with OBJID_CLIENT (-4) triggers Chromium/Electron/WebView2 lazy UIA tree creation.
      SendMessageTimeout(hWnd, 0x003Du, UIntPtr.Zero, new IntPtr(-4), 0x0002u, 400u, out ignored);
    } catch { }
  }
  public static bool MoveWindowNoActivate(IntPtr hWnd, int x, int y) {
    return SetWindowPos(hWnd, IntPtr.Zero, x, y, 0, 0, 0x0001u | 0x0004u | 0x0010u);
  }
  public static bool ResizeWindowNoActivate(IntPtr hWnd, int width, int height) {
    return SetWindowPos(hWnd, IntPtr.Zero, 0, 0, width, height, 0x0002u | 0x0004u | 0x0010u);
  }
  public static long GetUserIdleMs() {
    var info = new LASTINPUTINFO();
    info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
    if (!GetLastInputInfo(ref info)) return -1;
    uint now32 = unchecked((uint)GetTickCount64());
    uint delta = unchecked(now32 - info.dwTime);
    return (long)delta;
  }
  public static Dictionary<string, object> WaitForBriefIdle(int minIdleMs, int maxWaitMs) {
    if (minIdleMs < 0) minIdleMs = 0;
    if (maxWaitMs < 0) maxWaitMs = 0;
    if (maxWaitMs > 5000) maxWaitMs = 5000;
    var sw = System.Diagnostics.Stopwatch.StartNew();
    long idle = GetUserIdleMs();
    while (idle >= 0 && idle < minIdleMs && sw.ElapsedMilliseconds < maxWaitMs) {
      int sleep = (int)Math.Min(50, Math.Max(10, Math.Min(minIdleMs - idle, maxWaitMs - sw.ElapsedMilliseconds)));
      System.Threading.Thread.Sleep(sleep);
      idle = GetUserIdleMs();
    }
    var res = new Dictionary<string, object>();
    res["idleMs"] = idle;
    res["waitedMs"] = sw.ElapsedMilliseconds;
    res["satisfied"] = (idle < 0 || idle >= minIdleMs);
    return res;
  }
  private static bool SameWindowIdentity(IntPtr hWnd, uint processId, string className) {
    return hWnd != IntPtr.Zero && IsWindow(hWnd) && ProcessId(hWnd) == processId && ClassName(hWnd) == className;
  }
  private static bool IsKnownShellOverlay(IntPtr hWnd) {
    string className = ClassName(hWnd), imagePath = ProcessImagePath(ProcessId(hWnd));
    if (String.IsNullOrEmpty(WindowsDirectory()) || String.IsNullOrEmpty(imagePath)) return false;
    return ${WINDOWS_SHELL_OVERLAY_NATIVE_MATCH};
  }
  public static bool TryDismissShellOverlay(IntPtr target, uint targetPid, string targetClass,
      IntPtr overlay, uint overlayPid, string overlayClass, string overlayPath) {
    if (target == overlay || !SameWindowIdentity(target, targetPid, targetClass) || !IsWindowVisible(target)
        || !SameWindowIdentity(overlay, overlayPid, overlayClass) || !IsWindowVisible(overlay)
        || GetForegroundWindow() != overlay || !IsKnownShellOverlay(overlay)
        || !String.Equals(ProcessImagePath(overlayPid), overlayPath, StringComparison.OrdinalIgnoreCase)) return false;
    // Never turn Escape into a chord, or release input held by the user/another task.
    for (int key = 1; key < 255; key++) if ((GetAsyncKeyState(key) & 0x8000) != 0) return false;
    // No async work between this last identity/foreground check and the atomic key pair.
    if (!SameWindowIdentity(target, targetPid, targetClass) || !SameWindowIdentity(overlay, overlayPid, overlayClass)
        || !IsKnownShellOverlay(overlay) || GetForegroundWindow() != overlay) return false;
    return SendKeyChord(new byte[] { 0x1B });
  }
  public static bool ForceForeground(IntPtr hWnd) {
    uint ignored;
    uint currentThread = GetCurrentThreadId();
    uint targetThread = GetWindowThreadProcessId(hWnd, out ignored);
    IntPtr foreground = GetForegroundWindow();
    uint foregroundThread = foreground == IntPtr.Zero ? 0 : GetWindowThreadProcessId(foreground, out ignored);
    bool attachedForeground = false;
    bool attachedTarget = false;
    try {
      if (foregroundThread != 0 && foregroundThread != currentThread) attachedForeground = AttachThreadInput(currentThread, foregroundThread, true);
      if (targetThread != 0 && targetThread != currentThread) attachedTarget = AttachThreadInput(currentThread, targetThread, true);
      BringWindowToTop(hWnd);
      bool requested = SetForegroundWindow(hWnd);
      if (GetForegroundWindow() != hWnd) {
        // This explicit Computer Use action is allowed to switch windows, but
        // must not synthesize Alt and accidentally activate either app's menu.
        // The host still verifies the actual foreground HWND before success.
        try { SwitchToThisWindow(hWnd, false); } catch { }
        requested = SetForegroundWindow(hWnd) || requested;
      }
      if (GetForegroundWindow() == hWnd) {
        SetActiveWindow(hWnd);
        SetFocus(hWnd);
        return true;
      }
      return requested;
    } finally {
      if (attachedTarget) AttachThreadInput(currentThread, targetThread, false);
      if (attachedForeground) AttachThreadInput(currentThread, foregroundThread, false);
    }
  }
  public static IntPtr[] TopLevelWindows() {
    var result = new List<IntPtr>();
    EnumWindows((h, p) => { result.Add(h); return true; }, IntPtr.Zero);
    return result.ToArray();
  }
  private static INPUT Mouse(uint flags, int x, int y, int data) {
    var input = new INPUT(); input.type = 0;
    input.U.mi.dx = x; input.U.mi.dy = y; input.U.mi.mouseData = unchecked((uint)data); input.U.mi.dwFlags = flags;
    return input;
  }
  private static INPUT AbsoluteMove(int x, int y) {
    int left = GetSystemMetrics(76), top = GetSystemMetrics(77);
    int width = Math.Max(2, GetSystemMetrics(78)), height = Math.Max(2, GetSystemMetrics(79));
    int nx = (int)Math.Round((x - left) * 65535.0 / (width - 1));
    int ny = (int)Math.Round((y - top) * 65535.0 / (height - 1));
    return Mouse(0x0001 | 0x8000 | 0x4000, nx, ny, 0);
  }
  private static void CompensatePartial(INPUT[] inputs, uint inserted) {
    var mouseReleases = new HashSet<uint>();
    var keyReleases = new Dictionary<string, INPUT>();
    int count = Math.Min(inputs.Length, (int)inserted);
    for (int index = 0; index < count; index++) {
      INPUT input = inputs[index];
      if (input.type == 0) {
        uint flags = input.U.mi.dwFlags;
        if ((flags & 0x0002) != 0) mouseReleases.Add(0x0004);
        if ((flags & 0x0004) != 0) mouseReleases.Remove(0x0004);
        if ((flags & 0x0008) != 0) mouseReleases.Add(0x0010);
        if ((flags & 0x0010) != 0) mouseReleases.Remove(0x0010);
        if ((flags & 0x0020) != 0) mouseReleases.Add(0x0040);
        if ((flags & 0x0040) != 0) mouseReleases.Remove(0x0040);
      } else if (input.type == 1) {
        uint flags = input.U.ki.dwFlags;
        string key = input.U.ki.wVk.ToString() + ":" + input.U.ki.wScan.ToString() + ":" + ((flags & 0x0004) != 0).ToString();
        if ((flags & 0x0002) != 0) keyReleases.Remove(key);
        else keyReleases[key] = input;
      }
    }
    var releases = new List<INPUT>();
    foreach (uint flags in mouseReleases) releases.Add(Mouse(flags, 0, 0, 0));
    foreach (var pair in keyReleases) {
      INPUT release = pair.Value; release.U.ki.dwFlags |= 0x0002; releases.Add(release);
    }
    if (releases.Count == 0) return;
    for (int attempt = 0; attempt < 2; attempt++) {
      var stillOwned = new List<INPUT>();
      foreach (INPUT release in releases) { string control = InputControl(release); if (control != null && OwnsControl(control)) stillOwned.Add(release); }
      INPUT[] releaseArray = stillOwned.ToArray();
      if (releaseArray.Length == 0) break;
      uint released = SendInput((uint)releaseArray.Length, releaseArray, Marshal.SizeOf(typeof(INPUT)));
      RecordInserted(releaseArray, released);
      if (released == (uint)releaseArray.Length) break;
    }
  }
${WINDOWS_OWNED_INPUT_SCRIPT}
  private static bool SendBatch(IList<INPUT> inputs) {
    var array = PrepareOwnedInput(inputs);
    if (array == null) return false;
    if (array.Length == 0) return true;
    uint inserted = SendInput((uint)array.Length, array, Marshal.SizeOf(typeof(INPUT)));
    RecordInserted(array, inserted);
    if (inserted == (uint)array.Length) return true;
    if (inserted > 0) CompensatePartial(array, inserted);
    return false;
  }
  public static bool SendMouseClickAt(int x, int y, uint down, uint up) {
    return SendBatch(new INPUT[] { AbsoluteMove(x, y), Mouse(down, 0, 0, 0), Mouse(up, 0, 0, 0) });
  }
  public static bool SendMouseClickCurrent(uint down, uint up) {
    return SendBatch(new INPUT[] { Mouse(down, 0, 0, 0), Mouse(up, 0, 0, 0) });
  }
  public static bool SendMouseClickAtCount(int x, int y, uint down, uint up, int count, int gapMs) {
    if (count < 1 || count > 3) return false;
    // Inject all clicks in one atomic batch so the system sees a double/triple
    // click (an interleaved absolute move can break double-click detection).
    var inputs = new List<INPUT>(); inputs.Add(AbsoluteMove(x, y));
    for (int click = 0; click < count; click++) {
      inputs.Add(Mouse(down, 0, 0, 0));
      inputs.Add(Mouse(up, 0, 0, 0));
    }
    return SendBatch(inputs);
  }
  public static bool SendMouseDownAt(int x, int y, uint down) {
    return SendBatch(new INPUT[] { AbsoluteMove(x, y), Mouse(down, 0, 0, 0) });
  }
  public static bool SendMouseUpAt(int x, int y, uint up) {
    return SendBatch(new INPUT[] { AbsoluteMove(x, y), Mouse(up, 0, 0, 0) });
  }
  public static bool SendMouseDragTimed(int x, int y, int x2, int y2, uint down, uint up, int steps, int durationMs) {
    if (steps < 1) steps = 1;
    if (steps > 60) steps = 60;
    int delay = durationMs > 0 ? Math.Max(0, durationMs / steps) : 0;
    if (!SendMouseDownAt(x, y, down)) return false;
    for (int step = 1; step <= steps; step++) {
      if (delay > 0) System.Threading.Thread.Sleep(delay);
      if (!SendBatch(new INPUT[] { AbsoluteMove(
        (int)Math.Round(x + (x2 - x) * (double)step / steps),
        (int)Math.Round(y + (y2 - y) * (double)step / steps)
      ) })) return false;
    }
    return SendBatch(new INPUT[] { Mouse(up, 0, 0, 0) });
  }
  public static bool SendScrollAtNotches(int x, int y, int notches, bool horizontal) {
    if (notches == 0) return false;
    int direction = notches > 0 ? 1 : -1;
    var inputs = new List<INPUT>(); inputs.Add(AbsoluteMove(x, y));
    uint flag = horizontal ? 0x1000u : 0x0800u;
    for (int index = 0; index < Math.Abs(notches); index++) inputs.Add(Mouse(flag, 0, 0, 120 * direction));
    return SendBatch(inputs);
  }
  public static bool SendKeyStates(byte[] downs, byte[] ups) {
    var inputs = new List<INPUT>();
    foreach (byte key in downs) { var input = new INPUT(); input.type = 1; input.U.ki.wVk = key; inputs.Add(input); }
    for (int index = ups.Length - 1; index >= 0; index--) { var input = new INPUT(); input.type = 1; input.U.ki.wVk = ups[index]; input.U.ki.dwFlags = 0x0002; inputs.Add(input); }
    return SendBatch(inputs);
  }
  public static bool PostMouseClick(IntPtr hwnd, int x, int y, int button, int count) {
    if (count < 1 || count > 3) return false;
    // Resolve deepest visible/enabled Win32 child HWND so classic multi-HWND apps receive the click.
    IntPtr targetHwnd = hwnd;
    POINT pt = new POINT { X = x, Y = y };
    for (int depth = 0; depth < 16; depth++) {
      IntPtr child = ChildWindowFromPointEx(targetHwnd, pt, 0x0001u | 0x0002u);
      if (child == IntPtr.Zero || child == targetHwnd) break;
      MapWindowPoints(targetHwnd, child, ref pt, 1u);
      targetHwnd = child;
    }
    uint down = button == 2 ? 0x0204u : (button == 3 ? 0x0207u : 0x0201u);
    uint up = button == 2 ? 0x0205u : (button == 3 ? 0x0208u : 0x0202u);
    uint doubleClick = button == 2 ? 0x0206u : (button == 3 ? 0x0209u : 0x0203u);
    int wparam = button == 1 ? 1 : (button == 2 ? 2 : 16);
    IntPtr lparam = (IntPtr)(((pt.Y & 0xFFFF) << 16) | (pt.X & 0xFFFF));
    if (!PostMessage(targetHwnd, 0x0200u, IntPtr.Zero, lparam)) return false;
    if (!PostMessage(targetHwnd, down, (IntPtr)wparam, lparam)) return false;
    if (!PostMessage(targetHwnd, up, IntPtr.Zero, lparam)) return false;
    if (count >= 2) {
      if (!PostMessage(targetHwnd, doubleClick, (IntPtr)wparam, lparam)) return false;
      if (!PostMessage(targetHwnd, up, IntPtr.Zero, lparam)) return false;
    }
    if (count >= 3) {
      if (!PostMessage(targetHwnd, down, (IntPtr)wparam, lparam)) return false;
      if (!PostMessage(targetHwnd, up, IntPtr.Zero, lparam)) return false;
    }
    return true;
  }
  public static bool SendMouseDrag(int x, int y, int x2, int y2, uint down, uint up) {
    var inputs = new List<INPUT>(); inputs.Add(AbsoluteMove(x, y)); inputs.Add(Mouse(down, 0, 0, 0));
    for (int step = 1; step <= 12; step++) {
      inputs.Add(AbsoluteMove(
        (int)Math.Round(x + (x2 - x) * step / 12.0),
        (int)Math.Round(y + (y2 - y) * step / 12.0)
      ));
    }
    inputs.Add(Mouse(up, 0, 0, 0));
    return SendBatch(inputs);
  }
  public static bool SendScrollAt(int x, int y, int deltaX, int deltaY) {
    var inputs = new List<INPUT>(); inputs.Add(AbsoluteMove(x, y));
    if (deltaY != 0) inputs.Add(Mouse(0x0800, 0, 0, deltaY));
    if (deltaX != 0) inputs.Add(Mouse(0x1000, 0, 0, deltaX));
    return SendBatch(inputs);
  }
  public static bool SendScrollCurrent(int deltaX, int deltaY) {
    var inputs = new List<INPUT>();
    if (deltaY != 0) inputs.Add(Mouse(0x0800, 0, 0, deltaY));
    if (deltaX != 0) inputs.Add(Mouse(0x1000, 0, 0, deltaX));
    return SendBatch(inputs);
  }
  public static bool SendKeyChord(byte[] keys) {
    var inputs = new List<INPUT>();
    foreach (byte key in keys) { var down = new INPUT(); down.type = 1; down.U.ki.wVk = key; inputs.Add(down); }
    for (int index = keys.Length - 1; index >= 0; index--) { var up = new INPUT(); up.type = 1; up.U.ki.wVk = keys[index]; up.U.ki.dwFlags = 0x0002; inputs.Add(up); }
    return SendBatch(inputs);
  }
  private static bool SendCharUnit(char ch) {
    if (ch == '\r' || ch == '\n') {
      return SendKeyChord(new byte[] { 0x0D });
    }
    if (ch == '\t') {
      return SendKeyChord(new byte[] { 0x09 });
    }
    INPUT down = new INPUT(); down.type = 1; down.U.ki.wScan = ch; down.U.ki.dwFlags = 0x0004;
    INPUT up = down; up.U.ki.dwFlags = 0x0006;
    return SendBatch(new INPUT[] { down, up });
  }
  public static bool SendUnicode(string text) {
    for (int i = 0; i < text.Length; i++) {
      char ch = text[i];
      if (!SendCharUnit(ch)) return false;
      if (ch == '\r' && i + 1 < text.Length && text[i + 1] == '\n') i++;
    }
    return true;
  }
  private static Dictionary<string, object> CheckTargetedInput(IntPtr hWnd, uint expectedPid) {
    if (!IsWindow(hWnd)) {
      var err = new Dictionary<string, object>();
      err["code"] = "TARGET_CHANGED";
      err["message"] = "Target closed before input injection";
      return err;
    }
    uint actualPid = ProcessId(hWnd);
    if (actualPid != expectedPid) {
      var err = new Dictionary<string, object>();
      err["code"] = "TARGET_CHANGED";
      err["message"] = "Target handle changed process before input injection";
      return err;
    }
    if (GetForegroundWindow() != hWnd) {
      var err = new Dictionary<string, object>();
      err["code"] = "FOCUS_FAILED";
      err["message"] = "Target lost foreground before input injection";
      return err;
    }
    return null;
  }
  public static Dictionary<string, object> SendTargetedUnicode(IntPtr hWnd, uint expectedPid, string text) {
    int typedLength = 0;
    int total = text.Length;
    for (int i = 0; i < total; i++) {
      var preErr = CheckTargetedInput(hWnd, expectedPid);
      if (preErr != null) {
        if (typedLength == 0) {
          var wrap = new Dictionary<string, object>();
          wrap["__error"] = preErr;
          return wrap;
        }
        var partial = new Dictionary<string, object>();
        partial["targeted"] = true;
        partial["completed"] = false;
        partial["typedLength"] = typedLength;
        partial["requestedLength"] = total;
        partial["stopReason"] = preErr;
        return partial;
      }
      char ch = text[i];
      bool crlf = (ch == '\r' && i + 1 < total && text[i + 1] == '\n');
      if (!SendCharUnit(ch)) {
        var failErr = new Dictionary<string, object>();
        failErr["code"] = "TARGET_CHANGED";
        failErr["message"] = "Atomic Unicode input injection failed";
        if (typedLength == 0) {
          var wrap = new Dictionary<string, object>();
          wrap["__error"] = failErr;
          return wrap;
        }
        var partial = new Dictionary<string, object>();
        partial["targeted"] = true;
        partial["completed"] = false;
        partial["typedLength"] = typedLength;
        partial["requestedLength"] = total;
        partial["stopReason"] = failErr;
        return partial;
      }
      if (crlf) { i++; typedLength += 2; } else { typedLength++; }
      var postErr = CheckTargetedInput(hWnd, expectedPid);
      if (postErr != null) {
        var partial = new Dictionary<string, object>();
        partial["targeted"] = true;
        partial["completed"] = false;
        partial["typedLength"] = typedLength;
        partial["requestedLength"] = total;
        partial["stopReason"] = postErr;
        return partial;
      }
    }
    var done = new Dictionary<string, object>();
    done["targeted"] = true;
    done["completed"] = true;
    done["typedLength"] = typedLength;
    done["requestedLength"] = total;
    done["length"] = total;
    return done;
  }
}
${WINDOWS_UIA_SCRIPT}
'@

$uiaRefs = @(
  [System.Windows.Automation.AutomationElement].Assembly.Location,
  [System.Windows.Automation.ControlType].Assembly.Location,
  [System.Windows.Rect].Assembly.Location
)
$sha = [System.Security.Cryptography.SHA256]::Create()
$sourceHash = ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($source))) -replace '-', '').Substring(0, 16).ToLowerInvariant()
$sha.Dispose()
$cachedDll = Join-Path ([IO.Path]::GetTempPath()) ("mybuddy-cu-host-" + $sourceHash + ".dll")
$loadedCompiled = $false
if (Test-Path -LiteralPath $cachedDll) {
  try { $null = Add-Type -Path $cachedDll; $loadedCompiled = $true } catch { $loadedCompiled = $false }
}
if (-not $loadedCompiled) {
  $tmpDll = Join-Path ([IO.Path]::GetTempPath()) ("mybuddy-cu-host-" + $sourceHash + "." + [Guid]::NewGuid().ToString('N') + ".tmp.dll")
  try {
    $null = Add-Type -TypeDefinition $source -ReferencedAssemblies $uiaRefs -OutputAssembly $tmpDll
    if (-not (Test-Path -LiteralPath $cachedDll)) {
      try { [IO.File]::Move($tmpDll, $cachedDll) } catch { }
    }
    if (Test-Path -LiteralPath $cachedDll) {
      $null = Add-Type -Path $cachedDll
      $loadedCompiled = $true
    }
  } catch { } finally {
    if (Test-Path -LiteralPath $tmpDll) { Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue }
  }
  if (-not $loadedCompiled) {
    $null = Add-Type -TypeDefinition $source -ReferencedAssemblies $uiaRefs
  }
}
[MyBuddyWindowsAutomation]::EnablePerMonitorDpi()

function New-ErrorResult([string]$code, [string]$message, $details = $null) {
  return @{ __error = @{ code = $code; message = $message; details = $details } }
}

function New-Rect($rect) {
  return [ordered]@{
    left = [int]$rect.Left; top = [int]$rect.Top; right = [int]$rect.Right; bottom = [int]$rect.Bottom
    width = [int]($rect.Right - $rect.Left); height = [int]($rect.Bottom - $rect.Top)
  }
}

function Get-WindowObject([IntPtr]$handle) {
  if (-not [MyBuddyWindowsAutomation]::IsWindow($handle)) { return $null }
  $windowRect = New-Object MyBuddyWindowsAutomation+RECT
  $clientRect = New-Object MyBuddyWindowsAutomation+RECT
  if (-not [MyBuddyWindowsAutomation]::GetWindowRect($handle, [ref]$windowRect)) { return $null }
  if (-not [MyBuddyWindowsAutomation]::GetClientRect($handle, [ref]$clientRect)) { return $null }
  $origin = New-Object MyBuddyWindowsAutomation+POINT
  $origin.X = 0; $origin.Y = 0
  if (-not [MyBuddyWindowsAutomation]::ClientToScreen($handle, [ref]$origin)) { return $null }
  $windowProcessId = [MyBuddyWindowsAutomation]::ProcessId($handle)
  $processName = [MyBuddyWindowsAutomation]::ProcessNameFast([uint32]$windowProcessId)
  if ([string]::IsNullOrEmpty($processName)) { $processName = $null }
  $dpi = 96
  try { $dpi = [int][MyBuddyWindowsAutomation]::GetDpiForWindow($handle); if ($dpi -le 0) { $dpi = 96 } } catch { $dpi = 96 }
  $monitor = [MyBuddyWindowsAutomation]::MonitorFromWindow($handle, 2)
  $monitorRect = $null
  if ($monitor -ne [IntPtr]::Zero) {
    $monitorInfo = New-Object MyBuddyWindowsAutomation+MONITORINFO
    $monitorInfo.cbSize = [Runtime.InteropServices.Marshal]::SizeOf($monitorInfo)
    if ([MyBuddyWindowsAutomation]::GetMonitorInfo($monitor, [ref]$monitorInfo)) { $monitorRect = New-Rect $monitorInfo.rcMonitor }
  }
  return [ordered]@{
    handle = $handle.ToInt64().ToString()
    processId = [int]$windowProcessId
    processName = $processName
    title = [MyBuddyWindowsAutomation]::Title($handle)
    className = [MyBuddyWindowsAutomation]::ClassName($handle)
    visible = [MyBuddyWindowsAutomation]::IsWindowVisible($handle)
    minimized = [MyBuddyWindowsAutomation]::IsIconic($handle)
    foreground = ([MyBuddyWindowsAutomation]::GetForegroundWindow() -eq $handle)
    windowRect = New-Rect $windowRect
    clientRect = [ordered]@{ x = 0; y = 0; width = [int]($clientRect.Right - $clientRect.Left); height = [int]($clientRect.Bottom - $clientRect.Top) }
    clientOrigin = [ordered]@{ x = [int]$origin.X; y = [int]$origin.Y }
    dpi = $dpi
    scaleFactor = [Math]::Round($dpi / 96.0, 4)
    monitorHandle = if ($monitor -eq [IntPtr]::Zero) { $null } else { $monitor.ToInt64().ToString() }
    monitorRect = $monitorRect
  }
}

function Get-TopWindows([bool]$visibleOnly = $true) {
  $items = [Collections.Generic.List[object]]::new()
  foreach ($handle in [MyBuddyWindowsAutomation]::TopLevelWindows()) {
    if ($visibleOnly -and -not [MyBuddyWindowsAutomation]::IsWindowVisible($handle)) { continue }
    $item = Get-WindowObject $handle
    if ($null -eq $item) { continue }
    if ([string]$item.title -like "__MYBUDDY_COMPUTER_USE_*") { continue }
    if (-not $visibleOnly -or -not [string]::IsNullOrWhiteSpace([string]$item.title)) { $items.Add($item) }
  }
  return @($items)
}

function Resolve-Target($target, [bool]$allowMissing = $false) {
  if ($null -eq $target) { return New-ErrorResult 'WINDOW_NOT_FOUND' 'Window target is required' }
  $handleText = [string]$target.windowHandle
  if (-not [string]::IsNullOrWhiteSpace($handleText)) {
    $number = 0L
    if (-not [Int64]::TryParse($handleText, [ref]$number)) { return New-ErrorResult 'WINDOW_NOT_FOUND' 'Invalid window handle' @{ handle = $handleText } }
    $handle = [IntPtr]::new($number)
    if (-not [MyBuddyWindowsAutomation]::IsWindow($handle)) {
      if ($allowMissing) { return $null }
      return New-ErrorResult 'WINDOW_NOT_FOUND' 'Window handle no longer exists' @{ handle = $handleText }
    }
    $item = Get-WindowObject $handle
    $expectedPid = if ($null -ne $target.expectedProcessId) { [int]$target.expectedProcessId } elseif ($null -ne $target.processId) { [int]$target.processId } else { 0 }
    if ($expectedPid -gt 0 -and $item.processId -ne $expectedPid) {
      return New-ErrorResult 'TARGET_CHANGED' 'Window handle belongs to a different process' @{ expectedProcessId = $expectedPid; actualProcessId = $item.processId; handle = $handleText }
    }
    if (-not [string]::IsNullOrWhiteSpace([string]$target.windowTitle) -and $item.title.IndexOf([string]$target.windowTitle, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
      return New-ErrorResult 'TARGET_CHANGED' 'Window handle does not match the requested title' @{ target = $target; window = $item }
    }
    if (-not [string]::IsNullOrWhiteSpace([string]$target.className) -and $item.className -cne [string]$target.className) {
      return New-ErrorResult 'TARGET_CHANGED' 'Window handle does not match the requested class' @{ target = $target; window = $item }
    }
    return $item
  }
  $matches = @(Get-TopWindows $true)
  if ($null -ne $target.processId) { $matches = @($matches | Where-Object { $_.processId -eq [int]$target.processId }) }
  if (-not [string]::IsNullOrWhiteSpace([string]$target.windowTitle)) {
    $needle = [string]$target.windowTitle
    $matches = @($matches | Where-Object { $_.title.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 })
  }
  if (-not [string]::IsNullOrWhiteSpace([string]$target.className)) {
    $className = [string]$target.className
    $matches = @($matches | Where-Object { $_.className -eq $className })
  }
  if ($matches.Count -eq 0) { if ($allowMissing) { return $null }; return New-ErrorResult 'WINDOW_NOT_FOUND' 'No window matched the target' $target }
  if ($matches.Count -gt 1) { return New-ErrorResult 'WINDOW_AMBIGUOUS' 'Multiple windows matched the target' @{ candidates = $matches } }
  return $matches[0]
}

function Get-FocusForegroundObject([IntPtr]$handle) {
  $window = Get-WindowObject $handle
  if ($null -eq $window) { return $null }
  $window['processPath'] = [MyBuddyWindowsAutomation]::ProcessImagePath([uint32]$window.processId)
  $window['windowsDirectory'] = [MyBuddyWindowsAutomation]::WindowsDirectory()
  return $window
}

function Confirm-FocusGuard($target, $window) {
  $expected = $target.expectedFocusWindow
  if ($null -eq $expected) { return $null }
  if ($expected.handle -cne $window.handle -or [int]$expected.processId -ne [int]$window.processId -or $expected.className -cne $window.className -or
      $expected.dpi -ne $window.dpi -or $expected.scaleFactor -ne $window.scaleFactor -or
      $expected.clientOrigin.x -ne $window.clientOrigin.x -or $expected.clientOrigin.y -ne $window.clientOrigin.y -or
      $expected.clientRect.width -ne $window.clientRect.width -or $expected.clientRect.height -ne $window.clientRect.height -or
      $expected.windowRect.left -ne $window.windowRect.left -or $expected.windowRect.top -ne $window.windowRect.top -or
      $expected.windowRect.width -ne $window.windowRect.width -or $expected.windowRect.height -ne $window.windowRect.height) {
    return New-ErrorResult 'STALE_OBSERVATION' 'Target changed during native focus recovery; observe again' @{ expected = $expected; current = $window }
  }
  return $null
}

function Focus-Target($target) {
  $window = Resolve-Target $target
  if ($null -ne $window.__error) { return $window }
  $guard = Confirm-FocusGuard $target $window
  if ($null -ne $guard) { return $guard }
  if (-not $window.visible) { return New-ErrorResult 'WINDOW_NOT_VISIBLE' 'Target window is not visible' $window }
  $handle = [IntPtr]::new([Int64]::Parse($window.handle))
  $before = [MyBuddyWindowsAutomation]::GetForegroundWindow().ToInt64().ToString()
  $boundTarget = @{ windowHandle = $window.handle; expectedProcessId = $window.processId; className = $window.className }
  # Restore only the requested target if it is actually minimized. Never minimize
  # other applications or change foreground-lock policy to make focus succeed.
  if ($window.minimized) {
    $current = Resolve-Target $boundTarget
    if ($null -ne $current.__error) { return $current }
    if ($current.minimized) { $null = [MyBuddyWindowsAutomation]::ShowWindow($handle, 9) }
  }
  $null = [MyBuddyWindowsAutomation]::ForceForeground($handle)
  $after = [MyBuddyWindowsAutomation]::GetForegroundWindow()
  for ($attempt = 0; $attempt -lt 20 -and $after -ne $handle; $attempt++) {
    Start-Sleep -Milliseconds 25
    $after = [MyBuddyWindowsAutomation]::GetForegroundWindow()
  }
  if ($after -ne $handle) {
    return New-ErrorResult 'FOCUS_FAILED' 'Target window did not become foreground' @{
      expected = $window.handle; foregroundBefore = $before; foregroundAfter = $after.ToInt64().ToString()
      focusAttempt = @{ beforeInput = $true; targetWindow = $window; foregroundWindow = Get-FocusForegroundObject $after }
    }
  }
  $current = Resolve-Target $boundTarget
  if ($null -ne $current.__error) { return $current }
  $guard = Confirm-FocusGuard $target $current
  if ($null -ne $guard) { return $guard }
  if (-not $current.foreground) { return New-ErrorResult 'FOCUS_FAILED' 'Target lost foreground during focus verification' $current }
  return [ordered]@{ focused = $true; foregroundBefore = $before; foregroundAfter = $after.ToInt64().ToString(); window = $current }
}

function Dismiss-ShellOverlay($target, $overlay) {
  $window = Resolve-Target $target
  if ($null -ne $window.__error) { return $window }
  $targetHandle = [IntPtr]::new([Int64]::Parse($window.handle))
  $overlayHandle = [IntPtr]::new([Int64]::Parse([string]$overlay.handle))
  $sent = [MyBuddyWindowsAutomation]::TryDismissShellOverlay($targetHandle, [uint32]$window.processId, [string]$window.className,
    $overlayHandle, [uint32]$overlay.processId, [string]$overlay.className, [string]$overlay.processPath)
  if (-not $sent) { return @{ dismissed = $false; escapeSent = $false; reason = 'overlay-identity-focus-or-input-changed' } }
  $after = [MyBuddyWindowsAutomation]::GetForegroundWindow()
  for ($attempt = 0; $attempt -lt 12 -and $after -eq $overlayHandle; $attempt++) {
    Start-Sleep -Milliseconds 25
    $after = [MyBuddyWindowsAutomation]::GetForegroundWindow()
  }
  return @{ dismissed = ($after -ne $overlayHandle); escapeSent = $true; foregroundAfter = $after.ToInt64().ToString() }
}

function Get-Controls($window, [int]$maxDepth = 10, [int]$maxNodes = 300) {
  return [MyBuddyWindowsUia]::InspectControls(
    [Int64]::Parse([string]$window.handle),
    [uint32]$window.processId,
    [int]$window.clientOrigin.x,
    [int]$window.clientOrigin.y,
    [double]$window.scaleFactor,
    $maxDepth,
    $maxNodes
  )
}

function Select-Control($window, $selector, [int]$maxDepth = 10, [int]$maxNodes = 1000, [bool]$explicitBudget = $false) {
  return [MyBuddyWindowsUia]::SelectControl(
    [Int64]::Parse([string]$window.handle),
    [uint32]$window.processId,
    [int]$window.clientOrigin.x,
    [int]$window.clientOrigin.y,
    [double]$window.scaleFactor,
    [string]$selector.controlRef,
    [string]$selector.controlRuntimeId,
    [string]$selector.automationId,
    [string]$selector.controlType,
    [string]$selector.controlClassName,
    [string]$selector.controlName,
    [bool]$selector.exactName,
    $maxDepth,
    $maxNodes,
    $explicitBudget
  )
}

function Get-ClientPoint($target, [double]$x, [double]$y) {
  $focused = Focus-Target $target
  if ($null -ne $focused.__error) { return $focused }
  $window = $focused.window
  $physicalX = [Math]::Round($x * $window.scaleFactor)
  $physicalY = [Math]::Round($y * $window.scaleFactor)
  if ($physicalX -lt 0 -or $physicalY -lt 0 -or $physicalX -ge $window.clientRect.width -or $physicalY -ge $window.clientRect.height) {
    return New-ErrorResult 'POINT_OUTSIDE_CLIENT' 'Client point is outside the target window' @{ x = $x; y = $y; physicalX = $physicalX; physicalY = $physicalY; clientRect = $window.clientRect; scaleFactor = $window.scaleFactor }
  }
  $point = New-Object MyBuddyWindowsAutomation+POINT; $point.X = $physicalX; $point.Y = $physicalY
  $handle = [IntPtr]::new([Int64]::Parse($window.handle))
  if (-not [MyBuddyWindowsAutomation]::ClientToScreen($handle, [ref]$point)) { return New-ErrorResult 'TARGET_CHANGED' 'ClientToScreen failed for target' $window }
  return [ordered]@{ window = $window; x = [int]$point.X; y = [int]$point.Y; foregroundBefore = $focused.foregroundBefore; foregroundAfter = $focused.foregroundAfter }
}

function Confirm-InputTarget($window) {
  $handle = [IntPtr]::new([Int64]::Parse([string]$window.handle))
  if (-not [MyBuddyWindowsAutomation]::IsWindow($handle)) { return New-ErrorResult 'TARGET_CHANGED' 'Target closed before input injection' $window }
  $actualProcessId = [int][MyBuddyWindowsAutomation]::ProcessId($handle)
  if ($actualProcessId -ne [int]$window.processId) { return New-ErrorResult 'TARGET_CHANGED' 'Target handle changed process before input injection' @{ expected = $window.processId; actual = $actualProcessId } }
  if ([MyBuddyWindowsAutomation]::GetForegroundWindow() -ne $handle) { return New-ErrorResult 'FOCUS_FAILED' 'Target lost foreground before input injection' $window }
  return $null
}

function Get-MouseFlags([string]$button, [bool]$down) {
  if ($button -eq 'right') { return $(if ($down) { 0x0008 } else { 0x0010 }) }
  if ($button -eq 'middle') { return $(if ($down) { 0x0020 } else { 0x0040 }) }
  return $(if ($down) { 0x0002 } else { 0x0004 })
}

function Invoke-WindowsOcr([string]$imagePath) {
  if ([string]::IsNullOrWhiteSpace($imagePath) -or -not (Test-Path -LiteralPath $imagePath)) {
    return New-ErrorResult 'OCR_UNAVAILABLE' 'OCR image path is missing' @{ path = $imagePath }
  }
  try {
    if ($null -eq $script:WindowsOcrEngine) {
      $null = Add-Type -AssemblyName System.Runtime.WindowsRuntime
      $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
      $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
      $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
      $script:WindowsOcrAsTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
      })[0]
      $script:WindowsOcrEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
      if ($null -eq $script:WindowsOcrEngine) {
        return New-ErrorResult 'OCR_UNAVAILABLE' 'No Windows OCR language pack installed for user profile'
      }
    }
    $await = {
      param($op, $type)
      $task = $script:WindowsOcrAsTask.MakeGenericMethod($type).Invoke($null, @($op))
      $task.Wait()
      return $task.Result
    }
    $file = & $await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imagePath)) ([Windows.Storage.StorageFile])
    $stream = & $await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    try {
      $decoder = & $await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $bitmap = & $await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      try {
        $ocrResult = & $await ($script:WindowsOcrEngine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
        $lines = [Collections.Generic.List[object]]::new()
        foreach ($line in $ocrResult.Lines) {
          $words = @($line.Words)
          if ($words.Count -eq 0) { continue }
          $left = [double]::PositiveInfinity; $top = [double]::PositiveInfinity
          $right = [double]::NegativeInfinity; $bottom = [double]::NegativeInfinity
          foreach ($word in $words) {
            $r = $word.BoundingRect
            if ($r.X -lt $left) { $left = $r.X }
            if ($r.Y -lt $top) { $top = $r.Y }
            if (($r.X + $r.Width) -gt $right) { $right = $r.X + $r.Width }
            if (($r.Y + $r.Height) -gt $bottom) { $bottom = $r.Y + $r.Height }
          }
          $lines.Add([ordered]@{ text = [string]$line.Text; score = 1.0; x = $left; y = $top; width = ($right - $left); height = ($bottom - $top) })
        }
        return [ordered]@{ lines = @($lines) }
      } finally { if ($null -ne $bitmap) { $bitmap.Dispose() } }
    } finally { if ($null -ne $stream) { $stream.Dispose() } }
  } catch {
    return New-ErrorResult 'OCR_UNAVAILABLE' ('Resident Windows OCR failed: ' + $_.Exception.Message)
  }
}

function Invoke-Dispatch([string]$action, $params) {
  switch ($action) {
    'release_owned_input' {
      $ok = [MyBuddyWindowsAutomation]::ReleaseOwnedInput([string]$params.inputOwner, [string]$params.expectedInputHost, [string[]]@($params.controls))
      if (-not $ok) { return New-ErrorResult 'HOST_UNAVAILABLE' 'Original owned input ledger or release proof is unavailable; input remains quarantined' }
      return @{ inputReleased = $true }
    }
    'active_window' { $handle = [MyBuddyWindowsAutomation]::GetForegroundWindow(); return Get-WindowObject $handle }
    'list_windows' { return ,@(Get-TopWindows $true) }
    'get_cursor' {
      $pt = New-Object MyBuddyWindowsAutomation+POINT
      if (-not [MyBuddyWindowsAutomation]::GetCursorPos([ref]$pt)) { return New-ErrorResult 'HOST_UNAVAILABLE' 'GetCursorPos failed' }
      return [ordered]@{ x = [int]$pt.X; y = [int]$pt.Y }
    }
    'set_cursor' {
      if (-not [MyBuddyWindowsAutomation]::SetCursorPos([int]$params.x, [int]$params.y)) { return New-ErrorResult 'TARGET_CHANGED' 'SetCursorPos failed' }
      return [ordered]@{ x = [int]$params.x; y = [int]$params.y }
    }
    'get_idle_ms' {
      return [ordered]@{ idleMs = [MyBuddyWindowsAutomation]::GetUserIdleMs() }
    }
    'wait_for_idle' {
      $minIdle = if ($null -ne $params.minIdleMs) { [int]$params.minIdleMs } else { 600 }
      $maxWait = if ($null -ne $params.maxWaitMs) { [int]$params.maxWaitMs } else { 1500 }
      return [MyBuddyWindowsAutomation]::WaitForBriefIdle($minIdle, $maxWait)
    }
    'inspect_window' { return Resolve-Target $params.target }
    'focus_window' { return Focus-Target $params.target }
    'move_window' {
      $window = Resolve-Target $params.target; if ($null -ne $window.__error) { return $window }
      if ($window.minimized) { return New-ErrorResult 'WINDOW_NOT_VISIBLE' 'Cannot move a minimized window' $window }
      $handle = [IntPtr]::new([Int64]::Parse($window.handle))
      if (-not [MyBuddyWindowsAutomation]::MoveWindowNoActivate($handle, [int][Math]::Round([double]$params.x), [int][Math]::Round([double]$params.y))) {
        return New-ErrorResult 'TARGET_CHANGED' 'SetWindowPos move failed' $window
      }
      return [ordered]@{ window = Get-WindowObject $handle; moved = $true }
    }
    'resize_window' {
      $window = Resolve-Target $params.target; if ($null -ne $window.__error) { return $window }
      if ($window.minimized) { return New-ErrorResult 'WINDOW_NOT_VISIBLE' 'Cannot resize a minimized window' $window }
      $handle = [IntPtr]::new([Int64]::Parse($window.handle))
      $w = [int][Math]::Round([double]$params.width); $h = [int][Math]::Round([double]$params.height)
      if ($w -le 0 -or $h -le 0) { return New-ErrorResult 'POINT_OUTSIDE_CLIENT' 'Window width and height must be positive' }
      if (-not [MyBuddyWindowsAutomation]::ResizeWindowNoActivate($handle, $w, $h)) {
        return New-ErrorResult 'TARGET_CHANGED' 'SetWindowPos resize failed' $window
      }
      return [ordered]@{ window = Get-WindowObject $handle; resized = $true }
    }
    'ocr_image' { return Invoke-WindowsOcr ([string]$params.path) }
    'dismiss_shell_overlay' { return Dismiss-ShellOverlay $params.target $params.overlay }
    'wait_for_window' {
      $timeout = if ($null -ne $params.timeoutMs) { [Math]::Min(30000, [Math]::Max(100, [int]$params.timeoutMs)) } else { 5000 }
      $state = if ([string]::IsNullOrWhiteSpace([string]$params.state)) { 'visible' } else { [string]$params.state }
      $deadline = [DateTime]::UtcNow.AddMilliseconds($timeout)
      do {
        $window = Resolve-Target $params.target $true
        if ($null -ne $window -and $null -ne $window.__error) { return $window }
        if ($state -eq 'closed' -and $null -eq $window) { return [ordered]@{ matched = $true; state = $state; window = $null } }
        if ($null -ne $window -and (($state -eq 'visible' -and $window.visible) -or ($state -eq 'foreground' -and $window.foreground))) { return [ordered]@{ matched = $true; state = $state; window = $window } }
        Start-Sleep -Milliseconds 100
      } while ([DateTime]::UtcNow -lt $deadline)
      return New-ErrorResult 'WAIT_TIMEOUT' 'Timed out waiting for window state' @{ state = $state; timeoutMs = $timeout; target = $params.target }
    }
    'inspect_controls' {
      $window = Resolve-Target $params.target; if ($null -ne $window.__error) { return $window }
      $depth = if ($null -ne $params.maxDepth) { [Math]::Min(32, [Math]::Max(1, [int]$params.maxDepth)) } else { 10 }
      $nodes = if ($null -ne $params.maxNodes) { [Math]::Min(1000, [Math]::Max(1, [int]$params.maxNodes)) } else { 300 }
      $result = Get-Controls $window $depth $nodes; $result['window'] = $window; return $result
    }
    'find_control' {
      $window = Resolve-Target $params.target; if ($null -ne $window.__error) { return $window }
      $depth = if ($null -ne $params.maxDepth) { [Math]::Min(32, [Math]::Max(1, [int]$params.maxDepth)) } else { 10 }
      $nodes = if ($null -ne $params.maxNodes) { [Math]::Min(1000, [Math]::Max(1, [int]$params.maxNodes)) } else { 1000 }
      $explicitBudget = ($null -ne $params.maxDepth -and [int]$params.maxDepth -lt 10) -or ($null -ne $params.maxNodes -and [int]$params.maxNodes -lt 1000)
      $timer = [Diagnostics.Stopwatch]::StartNew()
      $attempts = 0
      do {
        $attempts++
        $control = Select-Control $window $params.selector $depth $nodes $explicitBudget
        if (-not $params.observeOnly) {
          if ($null -ne $control.__error) { return $control }
          return [ordered]@{ window = $window; control = $control }
        }
        $window = Resolve-Target $params.target
        if ($null -ne $window.__error) { return $window }
        if ($null -eq $control.__error) { return [ordered]@{ window = $window; matched = $true; control = $control; attempts = $attempts } }
        if ($control.__error.code -ne 'CONTROL_NOT_FOUND') { return $control }
        $remaining = [long]$params.timeoutMs - $timer.ElapsedMilliseconds
        if ($remaining -le 0) { break }
        Start-Sleep -Milliseconds ([Math]::Min(150L, $remaining))
        $window = Resolve-Target $params.target
        if ($null -ne $window.__error) { return $window }
      } while ($true)
      return [ordered]@{ window = $window; matched = $false; selector = $params.selector; observedControlCount = $control.__error.details.observedControlCount; attempts = $attempts; waitedMs = $timer.ElapsedMilliseconds; truncated = $false; detail = '当前窗口已读取，控件树中没有匹配项。请核对页面是否正确、内容是否已经显示，或只读检查窗口截图。' }
    }
    'invoke_control' {
      $depth = if ($null -ne $params.maxDepth) { [Math]::Min(32, [Math]::Max(1, [int]$params.maxDepth)) } else { 10 }
      $nodes = if ($null -ne $params.maxNodes) { [Math]::Min(1000, [Math]::Max(1, [int]$params.maxNodes)) } else { 1000 }
      $explicitBudget = ($null -ne $params.maxDepth -and [int]$params.maxDepth -lt 10) -or ($null -ne $params.maxNodes -and [int]$params.maxNodes -lt 1000)
      $explicitBg = ($null -ne $params.background)
      $strictBg = ($explicitBg -and [bool]$params.background)
      $explicitFg = ($explicitBg -and -not [bool]$params.background)
      $invoked = $null
      $window = $null
      $usedBackground = $false
      $usedFallback = $false
      if (-not $explicitFg) {
        $window = Resolve-Target $params.target; if ($null -ne $window.__error) { return $window }
        if ($strictBg -or -not $window.minimized) {
          $verifyBg = (-not $strictBg)
          $attempt = [MyBuddyWindowsUia]::InvokeControl(
            [Int64]::Parse([string]$window.handle), [uint32]$window.processId,
            [int]$window.clientOrigin.x, [int]$window.clientOrigin.y, [double]$window.scaleFactor,
            [string]$params.selector.controlRef, [string]$params.selector.controlRuntimeId,
            [string]$params.selector.automationId, [string]$params.selector.controlType,
            [string]$params.selector.controlClassName, [string]$params.selector.controlName,
            [bool]$params.selector.exactName, $depth, $nodes, $explicitBudget, $verifyBg
          )
          if ($null -eq $attempt['needsFocusFallback']) {
            if ($null -ne $attempt.__error) { return $attempt }
            $invoked = $attempt
            $usedBackground = $true
          }
        }
      }
      if ($null -eq $invoked) {
        $focused = Focus-Target $params.target; if ($null -ne $focused.__error) { return $focused }; $window = $focused.window
        $invoked = [MyBuddyWindowsUia]::InvokeControl(
          [Int64]::Parse([string]$window.handle), [uint32]$window.processId,
          [int]$window.clientOrigin.x, [int]$window.clientOrigin.y, [double]$window.scaleFactor,
          [string]$params.selector.controlRef, [string]$params.selector.controlRuntimeId,
          [string]$params.selector.automationId, [string]$params.selector.controlType,
          [string]$params.selector.controlClassName, [string]$params.selector.controlName,
          [bool]$params.selector.exactName, $depth, $nodes, $explicitBudget, $false
        )
        if ($null -ne $invoked.__error) { return $invoked }
        if (-not $explicitFg) { $usedFallback = $true }
      }
      $invoked['window'] = Get-WindowObject ([IntPtr]::new([Int64]::Parse($window.handle)))
      if ($usedBackground) { $invoked['backgroundExecuted'] = $true }
      if ($usedFallback) { $invoked['focusedFallback'] = $true }
      return $invoked
    }
    'set_control_value' {
      $depth = if ($null -ne $params.maxDepth) { [Math]::Min(32, [Math]::Max(1, [int]$params.maxDepth)) } else { 10 }
      $nodes = if ($null -ne $params.maxNodes) { [Math]::Min(1000, [Math]::Max(1, [int]$params.maxNodes)) } else { 1000 }
      $explicitBudget = ($null -ne $params.maxDepth -and [int]$params.maxDepth -lt 10) -or ($null -ne $params.maxNodes -and [int]$params.maxNodes -lt 1000)
      $explicitBg = ($null -ne $params.background)
      $strictBg = ($explicitBg -and [bool]$params.background)
      $explicitFg = ($explicitBg -and -not [bool]$params.background)
      $updated = $null
      $window = $null
      $usedBackground = $false
      $usedFallback = $false
      if (-not $explicitFg) {
        $window = Resolve-Target $params.target; if ($null -ne $window.__error) { return $window }
        if ($strictBg -or -not $window.minimized) {
          $verifyBg = (-not $strictBg)
          $attempt = [MyBuddyWindowsUia]::SetControlValue(
            [Int64]::Parse([string]$window.handle), [uint32]$window.processId,
            [int]$window.clientOrigin.x, [int]$window.clientOrigin.y, [double]$window.scaleFactor,
            [string]$params.selector.controlRef, [string]$params.selector.controlRuntimeId,
            [string]$params.selector.automationId, [string]$params.selector.controlType,
            [string]$params.selector.controlClassName, [string]$params.selector.controlName,
            [bool]$params.selector.exactName, [string]$params.value, $depth, $nodes, $explicitBudget, $verifyBg
          )
          if ($null -eq $attempt['needsFocusFallback']) {
            if ($null -ne $attempt.__error) { return $attempt }
            $updated = $attempt
            $usedBackground = $true
          }
        }
      }
      if ($null -eq $updated) {
        $focused = Focus-Target $params.target; if ($null -ne $focused.__error) { return $focused }; $window = $focused.window
        $updated = [MyBuddyWindowsUia]::SetControlValue(
          [Int64]::Parse([string]$window.handle), [uint32]$window.processId,
          [int]$window.clientOrigin.x, [int]$window.clientOrigin.y, [double]$window.scaleFactor,
          [string]$params.selector.controlRef, [string]$params.selector.controlRuntimeId,
          [string]$params.selector.automationId, [string]$params.selector.controlType,
          [string]$params.selector.controlClassName, [string]$params.selector.controlName,
          [bool]$params.selector.exactName, [string]$params.value, $depth, $nodes, $explicitBudget, $false
        )
        if ($null -ne $updated.__error) { return $updated }
        if (-not $explicitFg) { $usedFallback = $true }
      }
      $updated['window'] = Get-WindowObject ([IntPtr]::new([Int64]::Parse($window.handle)))
      if ($usedBackground) { $updated['backgroundExecuted'] = $true }
      if ($usedFallback) { $updated['focusedFallback'] = $true }
      return $updated
    }
    'move_client' {
      $point = Get-ClientPoint $params.target $params.x $params.y; if ($null -ne $point.__error) { return $point }
      if (-not [MyBuddyWindowsAutomation]::SetCursorPos($point.x, $point.y)) { return New-ErrorResult 'TARGET_CHANGED' 'SetCursorPos failed' $point }
      return $point
    }
    'click_client' {
      $button = if ([string]::IsNullOrWhiteSpace([string]$params.button)) { 'left' } else { [string]$params.button }
      $buttonNumber = if ($button -eq 'right') { 2 } elseif ($button -eq 'middle') { 3 } else { 1 }
      $count = if ($null -ne $params.clickCount) { [Math]::Min(3, [Math]::Max(1, [int]$params.clickCount)) } else { 1 }
      if ([bool]$params.background) {
        $window = Resolve-Target $params.target; if ($null -ne $window.__error) { return $window }
        $physicalX = [Math]::Round([double]$params.x * [double]$window.scaleFactor)
        $physicalY = [Math]::Round([double]$params.y * [double]$window.scaleFactor)
        if ($physicalX -lt 0 -or $physicalY -lt 0 -or $physicalX -ge $window.clientRect.width -or $physicalY -ge $window.clientRect.height) {
          return New-ErrorResult 'POINT_OUTSIDE_CLIENT' 'Client point is outside the target window' @{ x = $params.x; y = $params.y; physicalX = $physicalX; physicalY = $physicalY; clientRect = $window.clientRect; scaleFactor = $window.scaleFactor }
        }
        $handle = [IntPtr]::new([Int64]::Parse($window.handle))
        if (-not [MyBuddyWindowsAutomation]::PostMouseClick($handle, $physicalX, $physicalY, $buttonNumber, $count)) {
          return New-ErrorResult 'TARGET_CHANGED' 'Background click message post failed' $window
        }
        return [ordered]@{ background = $true; posted = $true; window = $window; x = $physicalX; y = $physicalY; button = $button; clickCount = $count }
      }
      $point = Get-ClientPoint $params.target $params.x $params.y; if ($null -ne $point.__error) { return $point }
      $guard = Confirm-InputTarget $point.window; if ($null -ne $guard) { return $guard }
      if ([MyBuddyWindowsAutomation]::OwnsControl('mouse:' + $button)) { return New-ErrorResult 'TARGET_CHANGED' 'Release the owned mouse button before starting a separate click' @{ inputNotStarted = $true } }
      $downs = @(); if ($null -ne $params.modifiers) { $downs = @($params.modifiers | ForEach-Object { [byte][int]$_ } | Where-Object { -not [MyBuddyWindowsAutomation]::OwnsControl('key:' + [string]$_ + ':0:0') }) }
      $ok = $true
      if ($downs.Count -gt 0) { $ok = [MyBuddyWindowsAutomation]::SendKeyStates([byte[]]$downs, [byte[]]@()) }
      if ($ok) {
        $hold = if ($null -ne $params.holdMs) { [Math]::Min(5000, [Math]::Max(0, [int]$params.holdMs)) } else { 0 }
        if ($hold -gt 0) {
          $ok = [MyBuddyWindowsAutomation]::SendMouseDownAt($point.x, $point.y, (Get-MouseFlags $button $true))
          if ($ok) { Start-Sleep -Milliseconds $hold; $ok = [MyBuddyWindowsAutomation]::SendMouseUpAt($point.x, $point.y, (Get-MouseFlags $button $false)) }
        } else {
          $ok = [MyBuddyWindowsAutomation]::SendMouseClickAtCount($point.x, $point.y, (Get-MouseFlags $button $true), (Get-MouseFlags $button $false), $count, 60)
        }
      }
      if ($downs.Count -gt 0) { $ok = [MyBuddyWindowsAutomation]::SendKeyStates([byte[]]@(), [byte[]]$downs) -and $ok }
      if (-not $ok) { return New-ErrorResult 'TARGET_CHANGED' 'Atomic click injection failed' $point }
      return $point
    }
    'mouse_down_client' {
      $point = Get-ClientPoint $params.target $params.x $params.y; if ($null -ne $point.__error) { return $point }
      $guard = Confirm-InputTarget $point.window; if ($null -ne $guard) { return $guard }
      $button = if ([string]::IsNullOrWhiteSpace([string]$params.button)) { 'left' } else { [string]$params.button }
      if (-not [MyBuddyWindowsAutomation]::SendMouseDownAt($point.x, $point.y, (Get-MouseFlags $button $true))) { return New-ErrorResult 'TARGET_CHANGED' 'Atomic mouse down failed' $point }
      return $point
    }
    'mouse_up_client' {
      $point = Get-ClientPoint $params.target $params.x $params.y; if ($null -ne $point.__error) { return $point }
      $guard = Confirm-InputTarget $point.window; if ($null -ne $guard) { return $guard }
      $button = if ([string]::IsNullOrWhiteSpace([string]$params.button)) { 'left' } else { [string]$params.button }
      if (-not [MyBuddyWindowsAutomation]::SendMouseUpAt($point.x, $point.y, (Get-MouseFlags $button $false))) { return New-ErrorResult 'TARGET_CHANGED' 'Atomic mouse up failed' $point }
      return $point
    }
    'drag_client' {
      $start = Get-ClientPoint $params.target $params.x $params.y; if ($null -ne $start.__error) { return $start }
      $finish = Get-ClientPoint $params.target $params.x2 $params.y2; if ($null -ne $finish.__error) { return $finish }
      if ($start.window.handle -ne $finish.window.handle -or $start.window.processId -ne $finish.window.processId) { return New-ErrorResult 'TARGET_CHANGED' 'Target changed while preparing drag' }
      $guard = Confirm-InputTarget $finish.window; if ($null -ne $guard) { return $guard }
      $button = if ([string]::IsNullOrWhiteSpace([string]$params.button)) { 'left' } else { [string]$params.button }
      if ([MyBuddyWindowsAutomation]::OwnsControl('mouse:' + $button)) { return New-ErrorResult 'TARGET_CHANGED' 'Release the owned mouse button before starting a separate drag' @{ inputNotStarted = $true } }
      $steps = if ($null -ne $params.steps) { [Math]::Min(60, [Math]::Max(1, [int]$params.steps)) } else { 12 }
      $duration = if ($null -ne $params.durationMs) { [Math]::Min(10000, [Math]::Max(0, [int]$params.durationMs)) } else { 0 }
      if (-not [MyBuddyWindowsAutomation]::SendMouseDragTimed($start.x, $start.y, $finish.x, $finish.y, (Get-MouseFlags $button $true), (Get-MouseFlags $button $false), $steps, $duration)) { return New-ErrorResult 'TARGET_CHANGED' 'Atomic drag injection failed' $finish }; return $finish
    }
    'drag_screen' {
      $button = if ([string]::IsNullOrWhiteSpace([string]$params.button)) { 'left' } else { [string]$params.button }
      if ([MyBuddyWindowsAutomation]::OwnsControl('mouse:' + $button)) { return New-ErrorResult 'TARGET_CHANGED' 'Release the owned mouse button before starting a separate drag' @{ inputNotStarted = $true } }
      $steps = if ($null -ne $params.steps) { [Math]::Min(60, [Math]::Max(1, [int]$params.steps)) } else { 12 }
      $duration = if ($null -ne $params.durationMs) { [Math]::Min(10000, [Math]::Max(0, [int]$params.durationMs)) } else { 0 }
      if (-not [MyBuddyWindowsAutomation]::SendMouseDragTimed([int]$params.x, [int]$params.y, [int]$params.x2, [int]$params.y2, (Get-MouseFlags $button $true), (Get-MouseFlags $button $false), $steps, $duration)) { return New-ErrorResult 'TARGET_CHANGED' 'Cross-window drag injection failed' }; return @{ legacy = $true; crossWindow = $true }
    }
    'scroll_client' {
      $window = Resolve-Target $params.target; if ($null -ne $window.__error) { return $window }
      $x = if ($null -ne $params.x) { [double]$params.x } else { ($window.clientRect.width / $window.scaleFactor) / 2 }
      $y = if ($null -ne $params.y) { [double]$params.y } else { ($window.clientRect.height / $window.scaleFactor) / 2 }
      $point = Get-ClientPoint $params.target $x $y; if ($null -ne $point.__error) { return $point }
      $guard = Confirm-InputTarget $point.window; if ($null -ne $guard) { return $guard }
      $notches = if ($null -ne $params.notches) { [int]$params.notches } else { 0 }
      if ($notches -ne 0) {
        $notches = [Math]::Min(50, [Math]::Max(-50, $notches))
        if (-not [MyBuddyWindowsAutomation]::SendScrollAtNotches($point.x, $point.y, $notches, $false)) { return New-ErrorResult 'TARGET_CHANGED' 'Atomic scroll injection failed' $point }
        return [ordered]@{ window = $point.window; x = $point.x; y = $point.y; notches = $notches; foregroundBefore = $point.foregroundBefore; foregroundAfter = $point.foregroundAfter }
      }
      $dx = if ($null -ne $params.deltaX) { [int]$params.deltaX } else { 0 }; $dy = if ($null -ne $params.deltaY) { [int]$params.deltaY } else { 0 }
      if ($dx -eq 0 -and $dy -eq 0) { return New-ErrorResult 'POINT_OUTSIDE_CLIENT' 'Scroll delta must be non-zero' }
      if (-not [MyBuddyWindowsAutomation]::SendScrollAt($point.x,$point.y,$dx,$dy)) { return New-ErrorResult 'TARGET_CHANGED' 'Atomic scroll injection failed' $point }; return $point
    }
    'mouse_move' { if (-not [MyBuddyWindowsAutomation]::SetCursorPos([int]$params.x,[int]$params.y)) { return New-ErrorResult 'TARGET_CHANGED' 'Legacy cursor positioning failed' }; return @{ legacy = $true } }
    'mouse_click' {
      $button = if ([string]::IsNullOrWhiteSpace([string]$params.button)) { 'left' } else { [string]$params.button }
      if ([MyBuddyWindowsAutomation]::OwnsControl('mouse:' + $button)) { return New-ErrorResult 'TARGET_CHANGED' 'Release the owned mouse button before starting a separate click' @{ inputNotStarted = $true } }
      $ok = if ($null -ne $params.x -and $null -ne $params.y) { [MyBuddyWindowsAutomation]::SendMouseClickAt([int]$params.x,[int]$params.y,(Get-MouseFlags $button $true),(Get-MouseFlags $button $false)) } else { [MyBuddyWindowsAutomation]::SendMouseClickCurrent((Get-MouseFlags $button $true),(Get-MouseFlags $button $false)) }
      if (-not $ok) { return New-ErrorResult 'TARGET_CHANGED' 'Legacy atomic click injection failed' }; return @{ legacy = $true }
    }
    'mouse_drag' {
      $button = if ([string]::IsNullOrWhiteSpace([string]$params.button)) { 'left' } else { [string]$params.button }
      if ([MyBuddyWindowsAutomation]::OwnsControl('mouse:' + $button)) { return New-ErrorResult 'TARGET_CHANGED' 'Release the owned mouse button before starting a separate drag' @{ inputNotStarted = $true } }
      if (-not [MyBuddyWindowsAutomation]::SendMouseDrag([int]$params.x,[int]$params.y,[int]$params.x2,[int]$params.y2,(Get-MouseFlags $button $true),(Get-MouseFlags $button $false))) { return New-ErrorResult 'TARGET_CHANGED' 'Legacy atomic drag injection failed' }; return @{ legacy = $true }
    }
    'scroll' { if (-not [MyBuddyWindowsAutomation]::SendScrollCurrent([int]$params.deltaX,[int]$params.deltaY)) { return New-ErrorResult 'TARGET_CHANGED' 'Legacy atomic scroll injection failed' }; return @{ legacy = $true } }
    'key_press' {
      if ($null -ne $params.target) {
        $focused = Focus-Target $params.target; if ($null -ne $focused.__error) { return $focused }
        $guard = Confirm-InputTarget $focused.window; if ($null -ne $guard) { return $guard }
      }
      $keys = @([string]$params.key -split '\+' | ForEach-Object { [byte][int][Enum]::Parse([Windows.Forms.Keys], $_, $true) })
      if (-not [MyBuddyWindowsAutomation]::SendKeyChord([byte[]]$keys)) { return New-ErrorResult 'TARGET_CHANGED' 'Atomic key chord injection failed' }; return @{ targeted = ($null -ne $params.target) }
    }
    'type_text' {
      $value = [string]$params.text
      if ($null -eq $params.target) {
        if (-not [MyBuddyWindowsAutomation]::SendUnicode($value)) { return New-ErrorResult 'TARGET_CHANGED' 'Atomic Unicode input injection failed' }
        return @{ targeted = $false; length = $value.Length }
      }
      $focused = Focus-Target $params.target
      if ($null -ne $focused.__error) { return $focused }
      $handle = [IntPtr]::new([Int64]::Parse([string]$focused.window.handle))
      return [MyBuddyWindowsAutomation]::SendTargetedUnicode($handle, [uint32]$focused.window.processId, $value)
    }
    'key_down' {
      if ($null -ne $params.target) {
        $focused = Focus-Target $params.target; if ($null -ne $focused.__error) { return $focused }
        $guard = Confirm-InputTarget $focused.window; if ($null -ne $guard) { return $guard }
      }
      $keys = @([string]$params.key -split '\+' | ForEach-Object { [byte][int][Enum]::Parse([Windows.Forms.Keys], $_, $true) })
      if (-not [MyBuddyWindowsAutomation]::SendKeyStates([byte[]]$keys, [byte[]]@())) { return New-ErrorResult 'TARGET_CHANGED' 'Atomic key down injection failed' }
      return @{ targeted = ($null -ne $params.target); down = $true }
    }
    'key_up' {
      if ($null -ne $params.target) {
        $focused = Focus-Target $params.target; if ($null -ne $focused.__error) { return $focused }
        $guard = Confirm-InputTarget $focused.window; if ($null -ne $guard) { return $guard }
      }
      $keys = @([string]$params.key -split '\+' | ForEach-Object { [byte][int][Enum]::Parse([Windows.Forms.Keys], $_, $true) })
      if (-not [MyBuddyWindowsAutomation]::SendKeyStates([byte[]]@(), [byte[]]$keys)) { return New-ErrorResult 'TARGET_CHANGED' 'Atomic key up injection failed' }
      return @{ targeted = ($null -ne $params.target); up = $true }
    }
    'capture_window_background' {
      $window = Resolve-Target $params.target; if ($null -ne $window.__error) { return $window }
      if ($window.minimized) { return New-ErrorResult 'WINDOW_NOT_VISIBLE' 'Target window is minimized; background capture needs a visible window' $window }
      $handle = [IntPtr]::new([Int64]::Parse($window.handle))
      $width = [int]$window.windowRect.width; $height = [int]$window.windowRect.height
      if ($width -le 0 -or $height -le 0) { return New-ErrorResult 'CAPTURE_FAILED' 'Target window has no drawable size' $window }
      $bitmap = New-Object System.Drawing.Bitmap $width, $height
      $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
      $hdc = $graphics.GetHdc()
      try { $printed = [MyBuddyWindowsAutomation]::PrintWindow($handle, $hdc, 2) } finally { $graphics.ReleaseHdc($hdc); $graphics.Dispose() }
      if (-not $printed) { $bitmap.Dispose(); return New-ErrorResult 'CAPTURE_FAILED' 'PrintWindow failed for the target window' $window }
      $bitmap.Save([string]$params.path, [System.Drawing.Imaging.ImageFormat]::Png)
      $bitmap.Dispose()
      return [ordered]@{ window = $window; path = [string]$params.path; width = $width; height = $height }
    }
    'shutdown' { return @{ shutdown = $true } }
    default { return New-ErrorResult 'HOST_PROTOCOL_ERROR' ('Unsupported action: ' + $action) }
  }
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $request = $null
  try {
    $request = $line | ConvertFrom-Json
    $inputOwner = if ([string]::IsNullOrWhiteSpace([string]$request.params.inputOwner)) { '__direct__' } else { [string]$request.params.inputOwner }
    [MyBuddyWindowsAutomation]::BeginInput($inputOwner)
    if (-not [string]::IsNullOrWhiteSpace([string]$request.params.expectedInputHost) -and [string]$request.params.expectedInputHost -cne [MyBuddyWindowsAutomation]::InputHostInstance) {
      $result = New-ErrorResult 'HOST_UNAVAILABLE' 'Original input host changed; previous held input cannot be assumed released' @{ inputNotStarted = $true }
    } else { $result = Invoke-Dispatch ([string]$request.action) $request.params }
    if ($null -ne $result.__error) { $response = @{ id = [string]$request.id; ok = $false; error = $result.__error } }
    else { $response = @{ id = [string]$request.id; ok = $true; result = $result } }
    $response['inputState'] = @{ hostInstance = [MyBuddyWindowsAutomation]::InputHostInstance; owner = $inputOwner; controls = @([MyBuddyWindowsAutomation]::OwnedInputControls($inputOwner)) }
  } catch {
    $response = @{ id = if ($null -ne $request) { [string]$request.id } else { '' }; ok = $false; error = @{ code = 'HOST_PROTOCOL_ERROR'; message = $_.Exception.Message } }
    [Console]::Error.WriteLine('[WindowsAutomationHost] ' + $_.Exception.ToString())
  }
  [Console]::Out.WriteLine(($response | ConvertTo-Json -Depth 16 -Compress))
  [Console]::Out.Flush()
  if ($null -ne $request -and [string]$request.action -eq 'shutdown') { break }
}
`;
