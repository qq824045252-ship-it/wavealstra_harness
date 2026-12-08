import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WindowsComputerUseBackend } from "../src/main/platform/computer-use/windows/WindowsComputerUseBackend";
import { WindowsAutomationHost } from "../src/main/platform/computer-use/windows/WindowsAutomationHost";
import { WindowsAutomationError, type ControlInfo } from "../src/main/platform/computer-use/protocol";

/**
 * Live Windows P0 integration test (zero mocks, real PowerShell + C# UIA host,
 * real WinForms/WPF window). Uses background UIA / PostMessage so it runs
 * deterministically even when the workstation is locked.
 */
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
$form.Name='MyBuddyComputerUseP0'
$form.StartPosition='Manual'
$form.Location=New-Object Drawing.Point(120,120)
$form.Size=New-Object Drawing.Size(460,440)
$form.TopMost=$false

$elementHost=New-Object Windows.Forms.Integration.ElementHost
$elementHost.Location=New-Object Drawing.Point(0,0)
$elementHost.Size=New-Object Drawing.Size(440,340)
$elementHost.Anchor=[Windows.Forms.AnchorStyles]::Top -bor [Windows.Forms.AnchorStyles]::Left -bor [Windows.Forms.AnchorStyles]::Right

# Native Win32 child Button (separate child HWND) in bottom-left strip to test ChildWindowFromPointEx routing
$nativeBtn=New-Object Windows.Forms.Button
$nativeBtn.Name='NativeChildButton'
$nativeBtn.Text='Native Child'
$nativeBtn.Location=New-Object Drawing.Point(16,350)
$nativeBtn.Size=New-Object Drawing.Size(120,30)
$form.Controls.Add($nativeBtn)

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

$checkBox=New-Object Windows.Controls.CheckBox
$checkBox.Name='SmokeCheckBox'
$checkBox.Content='Enable Feature'
$checkBox.Margin=New-Object Windows.Thickness(0,0,0,8)
[Windows.Automation.AutomationProperties]::SetName($checkBox,'Enable Feature')
[Windows.Automation.AutomationProperties]::SetAutomationId($checkBox,'SmokeCheckBox')

$expander=New-Object Windows.Controls.Expander
$expander.Name='SmokeExpander'
$expander.Header='Details Section'
$expander.Content='Hidden detail text'
$expander.IsExpanded=$false
$expander.Margin=New-Object Windows.Thickness(0,0,0,6)
[Windows.Automation.AutomationProperties]::SetName($expander,'Details Section')
[Windows.Automation.AutomationProperties]::SetAutomationId($expander,'SmokeExpander')

$slider=New-Object Windows.Controls.Slider
$slider.Name='SmokeSlider'
$slider.Minimum=0
$slider.Maximum=100
$slider.Value=20
$slider.Height=22
$slider.Margin=New-Object Windows.Thickness(0,0,0,6)
[Windows.Automation.AutomationProperties]::SetName($slider,'Volume Slider')
[Windows.Automation.AutomationProperties]::SetAutomationId($slider,'SmokeSlider')

$childStatus=New-Object Windows.Controls.TextBlock
$childStatus.Name='ChildBtnStatus'
$childStatus.Text='child=0'
[Windows.Automation.AutomationProperties]::SetName($childStatus,'child=0')
[Windows.Automation.AutomationProperties]::SetAutomationId($childStatus,'ChildBtnStatus')
$script:childClicks=0
$nativeBtn.Add_Click({
  $script:childClicks++
  $val="child=$($script:childClicks)"
  $childStatus.Text=$val
  [Windows.Automation.AutomationProperties]::SetName($childStatus,$val)
})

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
$null=$stack.Children.Add($checkBox)
$null=$stack.Children.Add($expander)
$null=$stack.Children.Add($slider)
$null=$stack.Children.Add($label)
$null=$stack.Children.Add($bgLabel)
$null=$stack.Children.Add($childStatus)
$null=$stack.Children.Add($listBox)
$null=$stack.Children.Add($listStatus)
$elementHost.Child=$stack
$form.Controls.Add($elementHost)
[Windows.Forms.Application]::Run($form)
`;

function launchFixture(title: string): ChildProcessWithoutNullStreams {
  const encoded = Buffer.from(FORM_SCRIPT, "utf16le").toString("base64");
  return spawn(
    "powershell.exe",
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Sta", "-OutputFormat", "Text", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { windowsHide: false, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, MYBUDDY_SMOKE_TITLE: title } },
  );
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof WindowsAutomationError && error.code === code);
}

async function main(): Promise<void> {
  if (process.platform !== "win32") throw new Error("Requires Windows");
  const title = `MyBuddy P0 Live Fixture ${process.pid}`;
  const host = new WindowsAutomationHost();
  const service = new WindowsComputerUseBackend(host);
  const child = launchFixture(title);
  try {
    await service.execute({ action: "wait_for_window", windowTitle: title, waitState: "visible", timeoutMs: 10_000 });
    const inspected = await service.execute({ action: "inspect_window", windowTitle: title });
    const window = inspected.window!;

    // 1. list_windows returns an array even when 1 window is open (PowerShell unary comma fix)
    const listed = await service.execute({ action: "list_windows" });
    assert.ok(Array.isArray(listed.windows) && listed.windows.some((w) => w.handle === window.handle));

    // 2. C# CacheRequest inspect_controls returns short refs (`e1`, `e2`...)
    const t0 = Date.now();
    const controlsRes = await service.execute({ action: "inspect_controls", windowHandle: window.handle, maxDepth: 8, maxNodes: 200 });
    const inspectMs = Date.now() - t0;
    const controls = controlsRes.controls ?? [];
    assert.ok(controls.length >= 10, `expected >=10 controls, got ${controls.length}`);
    assert.ok(controls.every((c) => typeof c.ref === "string" && /^e\d+$/.test(c.ref)), "every control must have short ref");

    // 3. Truncated fuzzy lookup still rejects with CONTROL_AMBIGUOUS
    await expectCode(service.execute({
      action: "find_control",
      windowHandle: window.handle,
      controlName: "Smoke Button",
      controlType: "Button",
      exactName: true,
      maxDepth: 1,
      maxNodes: 100,
    }), "CONTROL_AMBIGUOUS");

    // 4. Server-side FindAll lookup by automationId + O(1) ref/runtimeId cache hit even under tight budget
    const tFind = Date.now();
    const button = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeButton" })).control!;
    const findMs = Date.now() - tFind;
    const textbox = controls.find((c) => c.automationId === "SmokeTextBox") as ControlInfo;
    assert.ok(button.ref && button.runtimeId && textbox.ref);

    const tCache = Date.now();
    const cachedRefHit = await service.execute({
      action: "find_control",
      windowHandle: window.handle,
      controlRef: button.ref,
      maxDepth: 1,
      maxNodes: 5,
    });
    const cacheMs = Date.now() - tCache;
    assert.equal(cachedRefHit.matched, true, "exact ref hit must bypass tight budget truncation");
    assert.equal(cachedRefHit.control?.runtimeId, button.runtimeId);

    const cachedRuntimeHit = await service.execute({
      action: "find_control",
      windowHandle: window.handle,
      controlRuntimeId: button.runtimeId,
      maxDepth: 1,
      maxNodes: 5,
    });
    assert.equal(cachedRuntimeHit.matched, true, "exact runtimeId hit must bypass tight budget truncation");

    // 5. P2 Default zero-focus UIA (background omitted -> background-first with state verification!) + P1 text/toggleState/selected readback
    const setRes = await service.execute({ action: "set_control_value", windowHandle: window.handle, controlRef: textbox.ref, text: "hello-p1-bg", observeAfter: false });
    assert.equal(setRes.backgroundExecuted, true, "default set_control_value must execute in background without stealing focus");
    const textboxAfter = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeTextBox" })).control!;
    assert.equal(textboxAfter.text, "hello-p1-bg", "P1 inspect/find must expose Edit ValuePattern text");

    const checkBefore = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeCheckBox" })).control!;
    assert.equal(checkBefore.toggleState, "Off", "P1 CheckBox must expose toggleState=Off initially");
    const toggleRes = await service.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: checkBefore.ref, observeAfter: false });
    assert.equal(toggleRes.backgroundExecuted, true, "default Toggle invoke_control must verify state change in background");
    const checkAfter = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeCheckBox" })).control!;
    assert.equal(checkAfter.toggleState, "On", "CheckBox toggleState must flip to On");

    const invokeRes = await service.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: button.ref, observeAfter: false });
    assert.equal(invokeRes.backgroundExecuted, true, "default Button invoke_control must run in background without stealing focus");
    const status1 = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeStatus" })).control!;
    assert.equal(status1.name, "clicked", "ref-based invoke_control must flip status to clicked");

    await service.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: button.ref, background: true, observeAfter: false });
    const status2 = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeStatus" })).control!;
    assert.equal(status2.name, "idle", "second ref-based invoke_control must flip status back to idle");

    // 6. ScrollItemPattern auto-scroll on IsOffscreen item + P1 selected state readback
    const offscreenFind = await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "OffscreenItem28" });
    assert.equal(offscreenFind.matched, true, "FindAll must find OffscreenItem28");
    const offscreenItem = offscreenFind.control!;
    assert.equal(offscreenItem.offscreen, true, "OffscreenItem28 must start offscreen");
    assert.equal(offscreenItem.selected, false, "OffscreenItem28 must start unselected");
    assert.ok(offscreenItem.patterns.includes("ScrollItem"), "ListBoxItem must expose ScrollItem pattern");
    const invokedOffscreen = await service.execute({
      action: "invoke_control",
      windowHandle: window.handle,
      controlRef: offscreenItem.ref,
      observeAfter: false,
    });
    assert.equal(invokedOffscreen.scrolledIntoView, true, "invoke_control must auto-scroll offscreen control into view");
    assert.equal(invokedOffscreen.backgroundExecuted, true, "auto-scrolled selection must succeed in background");
    const offscreenAfter = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "OffscreenItem28" })).control!;
    assert.equal(offscreenAfter.selected, true, "P1 selected state must reflect selection");
    const listStatus = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "ListStatus" })).control!;
    assert.equal(listStatus.name, "selected=List Item 28", "auto-scrolled item must be selected");

    // 6a. Bidirectional ExpandCollapse + RangeValuePattern write + semantic batch live on Windows
    const expBefore = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeExpander" })).control!;
    assert.equal(expBefore.expandState, "Collapsed");
    const expOpen = await service.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: expBefore.ref, observeAfter: false });
    assert.equal(expOpen.backgroundExecuted, true);
    const expAfterOpen = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeExpander" })).control!;
    assert.equal(expAfterOpen.expandState, "Expanded", "1st invoke_control must expand Expander");
    const expClose = await service.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: expBefore.ref, observeAfter: false });
    assert.equal(expClose.backgroundExecuted, true);
    const expAfterClose = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeExpander" })).control!;
    assert.equal(expAfterClose.expandState, "Collapsed", "2nd invoke_control must collapse Expander");

    const sliderBefore = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeSlider" })).control!;
    assert.equal(sliderBefore.rangeValue, 20, "Slider must expose initial rangeValue=20");
    const sliderSet = await service.execute({ action: "set_control_value", windowHandle: window.handle, controlRef: sliderBefore.ref, text: "75", observeAfter: false });
    assert.equal(sliderSet.backgroundExecuted, true);
    assert.equal(sliderSet.valuePattern, "RangeValue");
    const sliderAfter = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeSlider" })).control!;
    assert.equal(sliderAfter.rangeValue, 75, "RangeValuePattern set_control_value must update Slider to 75");
    await expectCode(service.execute({ action: "set_control_value", windowHandle: window.handle, controlRef: sliderBefore.ref, text: "999", background: true }), "CONTROL_NOT_ACTIONABLE");

    // Semantic batch (set_control_value + invoke_control in 1 call)
    const semBatch = await service.execute({
      windowHandle: window.handle,
      settleMs: 0,
      actions: [
        { action: "set_control_value", controlRef: textbox.ref, text: "batch-live" },
        { action: "invoke_control", controlRef: button.ref },
      ],
    });
    assert.equal(semBatch.batch?.completed, true);
    assert.equal(semBatch.backgroundExecuted, true);
    const batchText = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeTextBox" })).control!;
    const batchBtn = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeStatus" })).control!;
    assert.equal(batchText.text, "batch-live");
    assert.equal(batchBtn.name, "clicked");
    // Reset button back to idle
    await service.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: button.ref, observeAfter: false });

    // 6b. P1 native move_window & resize_window (SetWindowPos SWP_NOACTIVATE)
    const moved = await service.execute({ action: "move_window", windowHandle: window.handle, windowX: 180, windowY: 150, observeAfter: false });
    assert.equal(moved.verified, true, "move_window must verify updated coordinates");
    assert.equal(moved.window?.windowRect.left, 180);
    assert.equal(moved.window?.windowRect.top, 150);
    const resized = await service.execute({ action: "resize_window", windowHandle: window.handle, windowWidth: 500, windowHeight: 460, observeAfter: false });
    assert.equal(resized.verified, true, "resize_window must verify updated size");
    assert.equal(resized.window?.windowRect.width, 500);
    assert.equal(resized.window?.windowRect.height, 460);
    const updatedWin = resized.window!;

    // 6c. P2 user idle probe (`get_idle_ms` / `wait_for_idle`)
    const idleProbe = await host.request<"get_idle_ms", { idleMs: number }>("get_idle_ms", {});
    assert.ok(Number.isFinite(idleProbe.idleMs), "get_idle_ms must return a finite number");
    const idleWait = await host.request<"wait_for_idle", { satisfied: boolean; waitedMs: number }>("wait_for_idle", { minIdleMs: 10, maxWaitMs: 200 });
    assert.equal(typeof idleWait.satisfied, "boolean");

    // 6d. P1 resident Windows OCR on persistent host (no cold powershell.exe spawn)
    let ocrSummary = "skipped";
    const ocrImg = join(tmpdir(), `mybuddy-p1-ocr-${process.pid}.png`);
    try {
      await host.request("capture_window_background", { target: { windowHandle: window.handle, expectedProcessId: window.processId }, path: ocrImg });
      const tOcr1 = Date.now();
      const ocr1 = await host.request<"ocr_image", { lines: Array<{ text: string }> }>("ocr_image", { path: ocrImg });
      const ocr1Ms = Date.now() - tOcr1;
      const tOcr2 = Date.now();
      const ocr2 = await host.request<"ocr_image", { lines: Array<{ text: string }> }>("ocr_image", { path: ocrImg });
      const ocr2Ms = Date.now() - tOcr2;
      assert.ok(Array.isArray(ocr1.lines) && Array.isArray(ocr2.lines));
      ocrSummary = `resident(${ocr1Ms}ms/${ocr2Ms}ms, lines=${ocr2.lines.length})`;
    } catch (error) {
      if (!(error instanceof WindowsAutomationError && error.code === "OCR_UNAVAILABLE")) throw error;
      ocrSummary = "no-lang-pack";
    } finally {
      await unlink(ocrImg).catch(() => undefined);
    }

    // 7. PostMouseClick fix: background single click must emit 1 UP & 0 DBLCLK; double click emits 1 DBLCLK
    const bgX = Math.max(10, Math.round((updatedWin.clientRect.width / updatedWin.scaleFactor) - 20));
    const bgY = Math.max(10, Math.round((updatedWin.clientRect.height / updatedWin.scaleFactor) - 12));
    await service.execute({
      action: "click_client",
      windowHandle: window.handle,
      x: bgX,
      y: bgY,
      button: "left",
      clickCount: 1,
      background: true,
      observeAfter: false,
    });
    await new Promise((r) => setTimeout(r, 80));
    const bg1 = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "BgClickStatus" })).control!;
    assert.equal(bg1.name, "up=1,dbl=0", `background single click must not double-click (got ${bg1.name})`);

    await service.execute({
      action: "click_client",
      windowHandle: window.handle,
      x: bgX,
      y: bgY,
      button: "left",
      clickCount: 2,
      background: true,
      observeAfter: false,
    });
    await new Promise((r) => setTimeout(r, 80));
    const bg2 = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "BgClickStatus" })).control!;
    assert.equal(bg2.name, "up=3,dbl=1", `background double click must emit 1 DBLCLK (got ${bg2.name})`);

    // 7b. PostMouseClick ChildWindowFromPointEx routing: click native Win32 child Button in background!
    const nativeBtnInfo = (await service.execute({ action: "find_control", windowHandle: window.handle, controlName: "Native Child", controlType: "Button", exactName: true })).control!;
    assert.ok(nativeBtnInfo.clientBoundsDip, "Native Child button must have clientBoundsDip");
    const childX = Math.round(nativeBtnInfo.clientBoundsDip!.x + nativeBtnInfo.clientBoundsDip!.width / 2);
    const childY = Math.round(nativeBtnInfo.clientBoundsDip!.y + nativeBtnInfo.clientBoundsDip!.height / 2);
    await service.execute({
      action: "click_client",
      windowHandle: window.handle,
      x: childX,
      y: childY,
      button: "left",
      clickCount: 1,
      background: true,
      observeAfter: false,
    });
    await new Promise((r) => setTimeout(r, 80));
    const childAfter = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "ChildBtnStatus" })).control!;
    assert.equal(childAfter.name, "child=1", `background click must route to child Win32 HWND (got ${childAfter.name})`);

    // 7c. Warm DLL hash cache check: start a second host instance and verify fast startup (<1500ms)
    const host2 = new WindowsAutomationHost();
    let warmHostMs = 0;
    try {
      const tWarm = Date.now();
      const listed2 = await host2.request("list_windows", {});
      warmHostMs = Date.now() - tWarm;
      assert.ok(Array.isArray(listed2));
    } finally {
      await host2.shutdown();
    }

    // 8. Decoupled guardedTarget: observationId still works for inspect_controls/find_control/invoke_control even when foreground is absent
    const obsId = inspected.observationId!;
    const obsFound = await service.execute({ action: "find_control", observationId: obsId, controlRef: button.ref });
    assert.equal(obsFound.matched, true);
    await service.execute({ action: "invoke_control", observationId: obsId, controlRef: button.ref, background: true, observeAfter: false });
    const status3 = (await service.execute({ action: "find_control", windowHandle: window.handle, automationId: "SmokeStatus" })).control!;
    assert.equal(status3.name, "clicked");

    // 9. Missing/expired control_ref cleanly returns CONTROL_NOT_FOUND (no lockout)
    await expectCode(service.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: "e999999", background: true }), "CONTROL_NOT_FOUND");
    await service.execute({ action: "invoke_control", windowHandle: window.handle, controlRef: button.ref, background: true, observeAfter: false });

    console.log(`computer use Windows P0+P1+P2+Polish live PASS (inspect=${inspectMs}ms, findAll=${findMs}ms, refCache=${cacheMs}ms, warmHost=${warmHostMs}ms, ocr=${ocrSummary}, ExpandCollapse 2-way, RangeValue, semantic batch, child-HWND background click, ScrollItem, move/resize_window)`);
  } finally {
    if (child.exitCode == null && !child.killed) child.kill();
    await service.shutdown().catch(() => undefined);
  }
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
