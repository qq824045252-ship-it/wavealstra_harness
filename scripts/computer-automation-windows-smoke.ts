import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { app, nativeImage } from "electron";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WindowsComputerUseBackend as ComputerAutomationService } from "../src/main/platform/computer-use/windows/WindowsComputerUseBackend";
import { WindowsAutomationHost } from "../src/main/platform/computer-use/windows/WindowsAutomationHost";
import { WindowsAutomationError, type ControlInfo, type WindowInfo } from "../src/main/platform/computer-use/protocol";

const profile = mkdtempSync(join(tmpdir(), "mybuddy-cu-native-"));
app.setPath("userData", profile); process.env.HOME = profile; process.env.USERPROFILE = profile;

const FORM_SCRIPT = String.raw`
$ErrorActionPreference='Stop'
$null=Add-Type -AssemblyName System.Windows.Forms
$null=Add-Type -AssemblyName System.Drawing
$null=Add-Type -AssemblyName PresentationFramework
$null=Add-Type -AssemblyName PresentationCore
$null=Add-Type -AssemblyName WindowsBase
$null=Add-Type -AssemblyName WindowsFormsIntegration
$formRefs=@([System.Windows.Forms.Form].Assembly.Location,[System.Drawing.Point].Assembly.Location)
$null=Add-Type -ReferencedAssemblies $formRefs -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public static class SmokeNative {
  [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
}
public class SmokeForm : Form {
  public int BgUpCount = 0;
  public int BgDblCount = 0;
  public Action<int, int> OnBgMessage;
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0202) { BgUpCount++; if (OnBgMessage != null) OnBgMessage(BgUpCount, BgDblCount); }
    else if (m.Msg == 0x0203) { BgDblCount++; if (OnBgMessage != null) OnBgMessage(BgUpCount, BgDblCount); }
    base.WndProc(ref m);
  }
}
'@
$null=[SmokeNative]::ShowWindow([SmokeNative]::GetConsoleWindow(),0)
$null=[SmokeNative]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
[Windows.Forms.Application]::EnableVisualStyles()
$form=New-Object SmokeForm
$form.Text=$env:MYBUDDY_SMOKE_TITLE
$form.Name='MyBuddyComputerUseSmoke'
$form.StartPosition='Manual'
$form.Location=New-Object Drawing.Point(120,120)
$form.Size=New-Object Drawing.Size(460,360)
$form.TopMost=$false

# Keep bottom 40px of form uncovered by ElementHost so direct HWND background clicks land on SmokeForm itself.
$elementHost=New-Object Windows.Forms.Integration.ElementHost
$elementHost.Location=New-Object Drawing.Point(0,0)
$elementHost.Size=New-Object Drawing.Size(440,270)
$elementHost.Anchor=[Windows.Forms.AnchorStyles]::Top -bor [Windows.Forms.AnchorStyles]::Left -bor [Windows.Forms.AnchorStyles]::Right

$stack=New-Object Windows.Controls.StackPanel
$stack.Margin=New-Object Windows.Thickness(16)

$text=New-Object Windows.Controls.TextBox
$text.Name='SmokeTextBox'
$text.Height=26
$text.Margin=New-Object Windows.Thickness(0,0,0,10)
[Windows.Automation.AutomationProperties]::SetName($text,'Smoke TextBox')
[Windows.Automation.AutomationProperties]::SetAutomationId($text,'SmokeTextBox')

$button=New-Object Windows.Controls.Button
$button.Name='SmokeButton'
$button.Content='Smoke Button'
$button.Width=150
$button.Height=32
$button.HorizontalAlignment=[Windows.HorizontalAlignment]::Left
$button.Margin=New-Object Windows.Thickness(0,0,0,10)
[Windows.Automation.AutomationProperties]::SetName($button,'Smoke Button')
[Windows.Automation.AutomationProperties]::SetAutomationId($button,'SmokeButton')

$label=New-Object Windows.Controls.TextBlock
$label.Name='SmokeStatus'
$label.Text='idle'
[Windows.Automation.AutomationProperties]::SetName($label,'idle')
[Windows.Automation.AutomationProperties]::SetAutomationId($label,'SmokeStatus')

$bgLabel=New-Object Windows.Controls.TextBlock
$bgLabel.Name='BgClickStatus'
$bgLabel.Text='up=0,dbl=0'
[Windows.Automation.AutomationProperties]::SetName($bgLabel,'up=0,dbl=0')
[Windows.Automation.AutomationProperties]::SetAutomationId($bgLabel,'BgClickStatus')

$listBox=New-Object Windows.Controls.ListBox
$listBox.Name='SmokeList'
$listBox.Height=72
$listBox.Margin=New-Object Windows.Thickness(0,8,0,0)
[Windows.Controls.VirtualizingPanel]::SetIsVirtualizing($listBox,$false)
[Windows.Automation.AutomationProperties]::SetName($listBox,'Smoke List')
[Windows.Automation.AutomationProperties]::SetAutomationId($listBox,'SmokeList')
for ($i=1; $i -le 30; $i++) {
  $item=New-Object Windows.Controls.ListBoxItem
  $item.Content="List Item $i"
  $item.Height=24
  [Windows.Automation.AutomationProperties]::SetName($item,"List Item $i")
  [Windows.Automation.AutomationProperties]::SetAutomationId($item,"OffscreenItem$i")
  $null=$listBox.Items.Add($item)
}

$listStatus=New-Object Windows.Controls.TextBlock
$listStatus.Name='ListStatus'
$listStatus.Text='selected=none'
[Windows.Automation.AutomationProperties]::SetName($listStatus,'selected=none')
[Windows.Automation.AutomationProperties]::SetAutomationId($listStatus,'ListStatus')
$listBox.Add_SelectionChanged({
  $sel=$listBox.SelectedItem
  $val=if($null -ne $sel){"selected="+$sel.Content}else{"selected=none"}
  $listStatus.Text=$val
  [Windows.Automation.AutomationProperties]::SetName($listStatus,$val)
})

$button.Add_Click({
  $next=if($label.Text -eq 'clicked'){'idle'}else{'clicked'}
  $label.Text=$next
  [Windows.Automation.AutomationProperties]::SetName($label,$next)
})
$form.OnBgMessage=[Action[int,int]]{
  param($up,$dbl)
  $val="up=$up,dbl=$dbl"
  $bgLabel.Text=$val
  [Windows.Automation.AutomationProperties]::SetName($bgLabel,$val)
}

$null=$stack.Children.Add($text)
$null=$stack.Children.Add($button)
$null=$stack.Children.Add($label)
$null=$stack.Children.Add($bgLabel)
$null=$stack.Children.Add($listBox)
$null=$stack.Children.Add($listStatus)
$elementHost.Child=$stack
$form.Controls.Add($elementHost)
[Windows.Forms.Application]::Run($form)
`;

function launchSmoke(title: string): ChildProcessWithoutNullStreams {
  const encoded = Buffer.from(FORM_SCRIPT, "utf16le").toString("base64");
  const child = spawn(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Sta", "-OutputFormat", "Text", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { windowsHide: false, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, MYBUDDY_SMOKE_TITLE: title } },
  );
  let diagnostics = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { diagnostics += chunk; });
  child.once("exit", (code) => {
    const detail = diagnostics.replace(/^#< CLIXML\s*/i, "").trim();
    if (code !== 0 && detail) console.error(`[smoke-form] exit=${String(code)} ${detail}`);
  });
  return child;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof WindowsAutomationError && error.code === code);
}

async function waitForCount(service: ComputerAutomationService, title: string, count: number): Promise<WindowInfo[]> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const listed = await service.execute({ action: "list_windows" });
    const matches = (listed.windows ?? []).filter((item) => item.title === title);
    if (matches.length === count) return matches;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${count} smoke windows`);
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    try { process.kill(pid, 0); } catch { return; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Process ${pid} did not exit`);
}

async function main(): Promise<void> {
  if (process.platform !== "win32") throw new Error("Windows smoke requires Windows");
  await app.whenReady();
  const title = `MyBuddy Computer Use Smoke ${process.pid}`;
  const host = new WindowsAutomationHost();
  const service = new ComputerAutomationService(host);
  const processes: ChildProcessWithoutNullStreams[] = [];
  try {
    processes.push(launchSmoke(title));
    await service.execute({ action: "wait_for_window", windowTitle: title, waitState: "visible", timeoutMs: 10_000 });

    const pids = new Set<number>();
    for (let i = 0; i < 20; i++) {
      await service.execute({ action: "list_windows" });
      assert.ok(host.pid);
      pids.add(host.pid!);
    }
    assert.equal(pids.size, 1, "20 readonly requests must reuse one host process");

    const inspected = await service.execute({ action: "inspect_window", windowTitle: title });
    const window = inspected.window!;
    assert.ok(window.windowRect.width > 0 && window.clientRect.width > 0);
    assert.ok(window.dpi >= 96 && window.scaleFactor >= 1);
    const focused = await service.execute({ action: "focus_window", windowHandle: window.handle, processId: window.processId });
    assert.equal((focused.window as WindowInfo).foreground, true);

    // 1. C# CacheRequest inspect_controls returns short refs (`e1`, `e2`...)
    const inspectStarted = Date.now();
    const controlsResult = await service.execute({ action: "inspect_controls", windowHandle: window.handle, maxDepth: 8, maxNodes: 200 });
    const inspectMs = Date.now() - inspectStarted;
    const controls = controlsResult.controls ?? [];
    assert.ok(controls.some((control) => control.controlType === "Button"), "must find Button");
    assert.ok(controls.some((control) => control.controlType === "Edit"), "must find Edit");
    assert.ok(controls.every((control) => typeof control.ref === "string" && /^e\d+$/.test(control.ref)), "every control must have a short ref");

    // 2. Truncated fuzzy/name lookup still rejects with CONTROL_AMBIGUOUS when control isn't proven absent/unique
    await expectCode(service.execute({
      action: "find_control",
      windowHandle: window.handle,
      controlName: "Smoke Button",
      controlType: "Button",
      exactName: true,
      maxDepth: 1,
      maxNodes: 100,
    }), "CONTROL_AMBIGUOUS");
    await expectCode(service.execute({
      action: "find_control",
      windowHandle: window.handle,
      controlName: "Smoke Button",
      controlType: "Button",
      exactName: true,
      maxDepth: 6,
      maxNodes: 5,
    }), "CONTROL_AMBIGUOUS");

    // 3. Server-side FindAll lookup by automationId / exactName + O(1) cache lookup by ref/runtimeId even under tight budget
    const button = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeButton" })).control!;
    const textbox = controls.find((control) => control.automationId === "SmokeTextBox") as ControlInfo;
    assert.ok(button.ref && button.runtimeId && textbox.ref && textbox.runtimeId);

    const byRefUnderTightBudget = await service.execute({
      action: "find_control",
      windowHandle: window.handle,
      controlRef: button.ref,
      maxDepth: 1,
      maxNodes: 5,
    });
    assert.equal(byRefUnderTightBudget.matched, true, "exact ref hit must NOT fail under tight budget");
    assert.equal(byRefUnderTightBudget.control?.runtimeId, button.runtimeId);

    const byRuntimeUnderTightBudget = await service.execute({
      action: "find_control",
      windowHandle: window.handle,
      controlRuntimeId: button.runtimeId,
      maxDepth: 1,
      maxNodes: 5,
    });
    assert.equal(byRuntimeUnderTightBudget.matched, true, "exact runtimeId hit must NOT fail under tight budget");

    // 4. Semantic set_control_value & invoke_control using ONLY short ref (O(1) cache, no redundant tree walk)
    await service.execute({ action: "set_control_value", windowHandle: window.handle, controlRef: textbox.ref, text: "hello-p0" });
    await service.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: button.ref });
    const statusAfterInvoke = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeStatus" })).control!;
    assert.equal(statusAfterInvoke.name, "clicked", "ref-based invoke_control must flip status to clicked");

    // Opt-in background invoke_control (no Focus-Target)
    await service.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: button.ref, background: true });
    const statusAfterReset = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeStatus" })).control!;
    assert.equal(statusAfterReset.name, "idle", "background invoke_control must reset status to idle");

    // 5. P0 ScrollItemPattern auto-scroll: item #28 starts offscreen and must auto-scroll and select!
    const offscreenFind = await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "OffscreenItem28" });
    assert.equal(offscreenFind.matched, true, "server-side FindAll must locate OffscreenItem28");
    const offscreenItem = offscreenFind.control!;
    assert.equal(offscreenItem.offscreen, true, "OffscreenItem28 should start offscreen in the 72px ListBox");
    assert.ok(offscreenItem.patterns.includes("ScrollItem"), "ListBoxItem must report ScrollItem pattern");
    const invokeOffscreen = await service.execute({
      action: "invoke_control",
      windowHandle: window.handle,
      controlRef: offscreenItem.ref,
    });
    assert.equal(invokeOffscreen.scrolledIntoView, true, "offscreen control must auto-scroll via ScrollItemPattern");
    const listStatus = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "ListStatus" })).control!;
    assert.equal(listStatus.name, "selected=List Item 28", "auto-scrolled item must be selected");

    // 6. P0 PostMouseClick bug fix: background single click must NOT fire WM_LBUTTONDBLCLK!
    const bgX = Math.max(10, Math.round((window.clientRect.width / window.scaleFactor) - 20));
    const bgY = Math.max(10, Math.round((window.clientRect.height / window.scaleFactor) - 12));
    await service.execute({
      action: "click_client",
      windowHandle: window.handle,
      x: bgX,
      y: bgY,
      button: "left",
      clickCount: 1,
      background: true,
    });
    const bgAfterSingle = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "BgClickStatus" })).control!;
    assert.equal(bgAfterSingle.name, "up=1,dbl=0", "background single click must emit 1 UP and 0 DBLCLK");

    await service.execute({
      action: "click_client",
      windowHandle: window.handle,
      x: bgX,
      y: bgY,
      button: "left",
      clickCount: 2,
      background: true,
    });
    const bgAfterDouble = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "BgClickStatus" })).control!;
    assert.equal(bgAfterDouble.name, "up=3,dbl=1", "background double click must emit exactly 1 DBLCLK (2 more UPs)");

    // 7. DIP screenshot + physical client click
    const screenshot = await service.execute({ action: "screenshot_window", windowHandle: window.handle, processId: window.processId, clientOnly: true });
    assert.ok((screenshot.screenshot?.byteLength ?? 0) > 100);
    const imageSize = nativeImage.createFromBuffer(Buffer.from(screenshot.screenshot!)).getSize();
    assert.equal(imageSize.width, Math.round(window.clientRect.width / window.scaleFactor));
    assert.equal(imageSize.height, Math.round(window.clientRect.height / window.scaleFactor));
    assert.ok(button.clientBoundsDip && button.screenBoundsPhysical);
    const buttonCenter = {
      x: button.clientBoundsDip!.x + button.clientBoundsDip!.width / 2,
      y: button.clientBoundsDip!.y + button.clientBoundsDip!.height / 2,
    };
    await service.execute({
      action: "click_client",
      windowHandle: window.handle,
      processId: window.processId,
      observationId: screenshot.observationId,
      x: buttonCenter.x,
      y: buttonCenter.y,
    });
    const afterPhysicalClick = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeStatus" })).control!;
    assert.equal(afterPhysicalClick.name, "clicked", "physical client click must hit Smoke Button");

    // 8. Stale recreated HWND rejection + WINDOW_AMBIGUOUS
    const staleObservation = (await service.execute({ action: "inspect_window", windowHandle: window.handle })).observationId!;
    processes[0].kill();
    await service.execute({ action: "wait_for_window", windowHandle: window.handle, waitState: "closed", timeoutMs: 8_000 });
    processes.push(launchSmoke(title));
    const recreated = (await waitForCount(service, title, 1))[0];
    assert.notEqual(recreated.handle, window.handle);
    await expectCode(service.execute({
      action: "click_client",
      windowHandle: recreated.handle,
      observationId: staleObservation,
      x: 10,
      y: 10,
    }), "STALE_OBSERVATION");

    processes.push(launchSmoke(title));
    await waitForCount(service, title, 2);
    await expectCode(service.execute({ action: "inspect_window", windowTitle: title }), "WINDOW_AMBIGUOUS");

    // 9. Cancellation + crash recovery + clean shutdown
    const cancelController = new AbortController();
    const cancelledHostPid = host.pid!;
    const cancelStartedAt = Date.now();
    const cancelledWait = service.execute(
      { action: "wait_for_window", windowTitle: "__MyBuddy cancel target__", waitState: "visible", timeoutMs: 30_000 },
      cancelController.signal,
    );
    setTimeout(() => cancelController.abort(), 100);
    await expectCode(cancelledWait, "REQUEST_CANCELLED");
    assert.ok(Date.now() - cancelStartedAt < 2_000);
    await waitForProcessExit(cancelledHostPid);
    await service.execute({ action: "list_windows" });
    assert.ok(host.pid && host.pid !== cancelledHostPid);

    const originalHostPid = host.pid!;
    const pending = host.request("wait_for_window", { target: { windowTitle: "__MyBuddy never appears__" }, timeoutMs: 5_000 }, 7_000);
    setTimeout(() => host.simulateCrashForTest(), 100);
    await expectCode(pending, "HOST_UNAVAILABLE");
    await waitForProcessExit(originalHostPid);
    await service.execute({ action: "list_windows" });
    assert.ok(host.pid && host.pid !== originalHostPid);

    const restartedHostPid = host.pid!;
    await service.shutdown();
    assert.equal(host.running, false);
    await waitForProcessExit(restartedHostPid);
    console.log(`computer automation Windows smoke PASS (inspect=${inspectMs}ms, C# CacheRequest + FindAll, short ref cache, ScrollItem auto-scroll, PostMouseClick single/double fix, DIP screenshot, physical click, stale target, cancel/crash/restart)`);
  } finally {
    for (const child of processes) if (child.exitCode == null && !child.killed) child.kill();
    await service.shutdown().catch(() => undefined);
    app.quit();
  }
}

void main().catch((error) => {
  console.error(error);
  app.exit(1);
});
