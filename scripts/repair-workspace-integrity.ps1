<#
.SYNOPSIS
清除工作区目录树上由 DSH Windows 沙箱写授权留下的 Low 强制完整性标签。

.DESCRIPTION
某些带写限制的沙箱工具在授予工作区写权限时，会在根目录一次性写入三项内容：
  1. 能力 SID 允许 ACE（形如 S-1-4-<machine>-<n>:(OI)(CI)(W,D,DC)）；
  2. Everyone 的 (CI)(DENY)(DC)；
  3. Low 强制完整性标签 (OI)(CI)(NW)，并继承到整棵树。
本机 2026-10-20 的另一份 ACL 备份（_acl-backup\wavealstra-bridge-acl.txt）里，另一个仓库
已出现逐项相同的三项，说明这套方案在本机早于任何单一工具；具体施加上层程序尚未查明。

Windows 用进程映像文件（.exe）的完整性标签决定新进程的完整性级别。标签是 Low 时，
从该树启动的任何可执行文件都以 Low 运行，只能写同样带 Low 标签的位置；写 %TEMP%、
用户目录、任务工作目录等默认 Medium 位置会得到“拒绝访问 (os error 5)”。这正是
GridCraft / WordCraft / DeckCraft 原生 CLI 保存必失败、而 Excel COM 正常的原因。

本脚本把完整性标签恢复为 Medium，并移除上面两项残留在根目录的 ACE。可以重复执行：
目录树健康时直接退出 0。

.PARAMETER Root
工作区根目录，默认是本脚本所在仓库的根目录。

.PARAMETER CheckOnly
只报告状态，不修改安全描述符。

.PARAMETER ExecutablesOnly
只修“会被执行”的对象：三个上游引擎目录、Electron 与 esbuild 的目录（约百来个对象，秒级完成）。
用来在 `pnpm dev` 之前把被沙箱重新打上 Low 标签的可执行文件拉回 Medium。

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/repair-workspace-integrity.ps1 -CheckOnly

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/repair-workspace-integrity.ps1 -ExecutablesOnly
#>
[CmdletBinding()]
param(
  [string]$Root = "",
  [switch]$CheckOnly,
  [switch]$ExecutablesOnly
)

$ErrorActionPreference = "Stop"

if (-not $Root) { $Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path }
if (-not (Test-Path -LiteralPath $Root -PathType Container)) {
  Write-Error "工作区目录不存在：$Root"
  exit 2
}
$Root = (Resolve-Path -LiteralPath $Root).Path

# 进程的完整性级别只取自它自己的映像文件，所以“能让程序跑起来”只需要把这些 .exe 拉回 Medium；
# 同时把它们的目录也置为 Medium，让重新生成/复制进来的文件继承正确的标签。整树遍历留给默认模式。
if ($ExecutablesOnly) {
  $roots = @(
    "vendor\craft-office\assets\native",
    "node_modules\electron\dist",
    "node_modules\@esbuild\win32-x64"
  ) | ForEach-Object { Join-Path $Root $_ } | Where-Object { Test-Path -LiteralPath $_ }
  foreach ($path in $roots) {
    & icacls $path /setintegritylevel "(OI)(CI)M" /T /C /Q | Out-Null
  }
  $exes = @(Get-ChildItem $roots -Recurse -Filter *.exe -File -Force -ErrorAction SilentlyContinue)
  $low = @($exes | Where-Object {
    $line = (& icacls $_.FullName 2>&1 | Select-String -Pattern "Mandatory" | Select-Object -First 1)
    $line -and $line.Line -match "Low Mandatory"
  })
  if ($low.Count -gt 0) {
    Write-Host "仍有 $($low.Count) 个可执行文件带 Low 标签："
    $low | Select-Object -First 5 | ForEach-Object { Write-Host "  $($_.FullName)" }
    exit 1
  }
  Write-Host "可执行文件完整性级别正常：$($exes.Count) 个 .exe 均为 Medium。"
  exit 0
}

# 只用 icacls：它不依赖 Microsoft.PowerShell.Security 模块，在 PowerShell 5.1 与 7 上行为一致。
# 强制标签与 Everyone 的伪账户名在中文系统上仍以英文输出，权限串（(CI)(DENY)(DC)、W,D,DC）不受语言影响。
function Get-WorkspaceAclState {
  param([string]$Path)
  $lines = @(& icacls $Path 2>&1 | ForEach-Object { "$_" })
  $label = "none"
  if ($lines -match "Mandatory Label\\Low Mandatory Level") { $label = "low" }
  elseif ($lines -match "Mandatory Label\\") { $label = "other" }
  $artifacts = @()
  if ($lines -match "\(CI\)\(DENY\)\(DC\)") { $artifacts += [pscustomobject]@{ Kind = "everyone-delete-deny"; Sid = "S-1-1-0" } }
  $capability = [regex]::Match(($lines -join "`n"), '(S-1-4-\d+-\d+(?:-\d+)?):\(OI\)\(CI\)\(W,D,DC\)')
  if ($capability.Success) { $artifacts += [pscustomobject]@{ Kind = "capability-allow"; Sid = $capability.Groups[1].Value } }
  [pscustomobject]@{ Label = $label; Artifacts = $artifacts }
}

$state = Get-WorkspaceAclState $Root
$label = $state.Label
$artifacts = @($state.Artifacts)

Write-Host "工作区：$Root"
Write-Host $(switch ($label) {
  "low" { "完整性标签：Low（树内 .exe 会以 Low 运行，无法向 Medium 目录写入）" }
  "other" { "完整性标签：已设置且不是 Low" }
  default { "完整性标签：未设置（继承自父目录的 Medium）" }
})
if ($artifacts.Count -eq 0) {
  Write-Host "沙箱授权痕迹：无"
} else {
  foreach ($item in $artifacts) { Write-Host "沙箱授权痕迹：$($item.Kind) $($item.Sid)" }
}

# 能力 SID 允许 ACE 是 DSH 复用授权的缓存，普通进程没有该 SID，留着不产生任何权限；
# 移除它要重写整棵树的 DACL，因此只报告、不处理。
$blocking = @($artifacts | Where-Object { $_.Kind -ne "capability-allow" })

if ($label -ne "low" -and $blocking.Count -eq 0) {
  Write-Host "无需修复。"
  exit 0
}
if ($CheckOnly) {
  Write-Host "仅检查模式，未修改任何内容。"
  exit 1
}

foreach ($item in $blocking) {
  Write-Host "移除 Everyone 删除子目录拒绝 ACE"
  & icacls $Root /remove:d "*S-1-1-0" | Out-Null
}

if ($label -eq "low") {
  Write-Host "把完整性标签恢复为 Medium（递归整棵树，约每千个对象数秒）"
  & icacls $Root /setintegritylevel "(OI)(CI)M" /T /C /Q | Out-Null
}

$afterState = Get-WorkspaceAclState $Root
$after = $afterState.Label
$remaining = @($afterState.Artifacts | Where-Object { $_.Kind -ne "capability-allow" })
if ($after -eq "low" -or $remaining.Count -gt 0) {
  Write-Error "修复未完成：标签=$after，剩余待清除痕迹=$($remaining.Count)。请以该目录的所有者重试（需要 WRITE_DAC）。"
  exit 1
}

$probe = Join-Path $Root ".integrity-probe.exe"
Copy-Item (Join-Path $env:SystemRoot "System32\cmd.exe") $probe -Force
$target = Join-Path $env:TEMP ("integrity-probe-" + [guid]::NewGuid().ToString("N") + ".txt")
try {
  & $probe /c "echo ok > `"$target`"" | Out-Null
  $ok = Test-Path -LiteralPath $target
} finally {
  Remove-Item $probe -Force -ErrorAction SilentlyContinue
  Remove-Item $target -Force -ErrorAction SilentlyContinue
}
if (-not $ok) {
  Write-Error "标签已恢复，但树内进程仍无法写入 %TEMP%：请检查是否有其他限制。"
  exit 1
}
Write-Host "修复完成：树内 .exe 已能以 Medium 运行并向 %TEMP% 写入。"
Write-Host "提示：DSH 以 workspace-write 运行命令时会重新写入这三项，届时重跑本脚本即可。"
exit 0
