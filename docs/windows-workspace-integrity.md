# Windows 工作区低完整性标签（Low IL）问题

本文记录一类只在 Windows 上出现、且很容易被误判成“某个工具没有权限”的故障：
工作区目录被写入 **Low 强制完整性标签** 后，从该目录启动的每一个可执行文件都以
Low 完整性级别运行，于是它写工作区之外的任何位置都会得到 `拒绝访问 (os error 5)`。

## 症状

- 从仓库内启动的原生程序（`vendor/craft-office` 下的 `gridcraft-cli.exe`、`wordcraft-cli.exe`、
  `deckcraft-cli.exe`，以及 `node_modules/electron/dist/electron.exe`）**能读**任意文件，
  但**创建**任何文件都失败。
- 换成全新的文件名、换目录（`%TEMP%`、`Documents`、`~/.mybuddy/task-worktrees`）同样失败。
- 同一路径由 PowerShell、Node、`cmd.exe` 写入正常；由系统目录下的程序（Excel、`C:\Program Files` 下的可执行文件）写入也正常。
- 于是表现为“GridCraft 的 `save_workbook` 一律拒绝访问，而改用 Excel COM 就正常”。

## 机理

Windows 的完整性级别取自**进程映像文件自身**的强制完整性标签：映像带 Low 标签，新进程就以
Low 运行。Low 进程受 no-write-up 约束，只能写同样带 Low 标签的对象，写默认的 Medium 对象
（`%TEMP%`、用户目录、任务工作目录）会被强制完整性检查拒绝，返回 `ERROR_ACCESS_DENIED`
（Rust 报 `os error 5`，Node 报 `EPERM`）。读操作不受完整性级别限制，所以“能读不能写”。

标签是谁写上去的**还没查清**，但有一点确定：这不是本仓库、也不是某个特定工具的专利。
本机至少在 2026-10-20 就出现过完全相同的三项组合（`C:\Users\servi\Documents\GitHub\_acl-backup\wavealstra-bridge-acl.txt`
里，另一个仓库 `wavealstra-bridge` 根目录的 SDDL 与本仓库逐项一致：`(D;CI;DT;;;WD)` +
`(A;OICI;0x110156;;;S-1-4-…)` + `S:AI(ML;OICI;NW;;;LW)`，连多出来的那条
`S-1-5-21-…-1002:(RX)` 都一样）。本仓库自己在 2026-10-05 的初始提交里就有
`scripts/after-pack-windows.cjs` 针对这个现象打补丁，2026-11-20 又给 CADCraft 加了同样的补丁。
所以要把"谁打的标签"当成一个独立问题去抓，别默认成某一个工具。

这三项的形状（能力 SID 允许 ACE + Everyone 删除子目录拒绝 + Low 标签）出现在工作区根目录，
并且 Low 标签带 `(OI)(CI)`，因此会继承到整棵树：

| 内容 | icacls 形态 | 影响 |
| --- | --- | --- |
| 能力 SID 允许 ACE | `S-1-4-<machine>-<n>:(OI)(CI)(W,D,DC)` | 给受限令牌的写授权，权限本身无害 |
| Everyone 删除子目录拒绝 ACE | `Everyone:(CI)(DENY)(DC)` | 对普通删除无实际影响 |
| Low 强制完整性标签 | `Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)` | **继承到整棵树，是故障根因** |

前两项是残留痕迹，真正致命的是第三项：它带 `(OI)(CI)`，会让整棵树里的每个文件都带上
Low 标签，包括构建产物和原生二进制。

已知的一个**复发来源**：DSH 的 Windows 沙箱后端（`@deepseek-ai/dsh-sandbox-windows-acl`）
源码里写的就是这三项，逐字节同形（`0x110156` 掩码 + Everyone `(CI)` 拒绝 `DC` + Low `(OI)(CI)(NW)`）。
所以在本目录里跑 `workspace-write` 会话，会把这三项重新写回来——但它是"重复施加者"，
不是最早来源（DSH 在 2026-11-30 才装上，而上述痕迹早于它）。

## 判定

```powershell
pnpm repair:workspace-integrity:check      # 只读检查，有问题时退出码 1
icacls . | Select-String "Mandatory"       # 直接看根目录标签
```

如果怀疑某个具体程序，把它复制进目录再问它自己的令牌：

```powershell
Copy-Item C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe .\psprobe.exe
.\psprobe.exe -NoProfile -Command "whoami /groups | Select-String 'Mandatory Label'"
Remove-Item .\psprobe.exe
```

输出 `Mandatory Label\Low Mandatory Level` 即为命中。

## 修复

```powershell
pnpm repair:workspace-integrity
```

脚本（`scripts/repair-workspace-integrity.ps1`）做两件事，并在结束时用一个复制进目录的
`cmd.exe` 实测能否写 `%TEMP%`：

1. `icacls <root> /remove:d *S-1-1-0` 移除 Everyone 删除拒绝 ACE；
2. `icacls <root> /setintegritylevel (OI)(CI)M /T` 把标签恢复为 Medium（递归整棵树，对象多时较慢）；
3. 用复制进目录的 `cmd.exe` 实测能否写 `%TEMP%`，确认修复真的生效。

脚本可重复执行；目录树健康时直接退出 0。需要对该目录有 `WRITE_DAC`（仓库目录通常由当前用户拥有）。

能力 SID 允许 ACE **故意保留**：那个 SID 只出现在 DSH 受限令牌里，普通进程没有它，留着不产生任何权限；
DSH 复用工作区授权时把它当缓存。移除它要重写整棵树的 DACL（对象多时耗时以小时计），收益为零。
脚本只报告它，不把它算作待修复项。

对象很多时整树改写会跑上很久（本仓库 64 万个对象，约每分钟数千个）。中途中断不会留下坏状态：
标签是按对象改的，重跑即可继续。

## 复发：自动自愈，不需要人记得

只有 `workspace-write` 会写入这三项（它必须把工作区标成 Low，受限令牌才写得到里面）；
`read-only` 不授予写入，`danger-full-access` 根本不经过沙箱，二者都不会产生标签。
所以只要在本目录里跑过一次 `workspace-write` 会话，Low 标签就会回来。

`pnpm dev` 因此把修复做进了启动链：`scripts/prepare-workspace-integrity.mjs` 在
`electron-vite dev` 之前调用 `repair-workspace-integrity.ps1 -ExecutablesOnly`，
只把**会被执行**的对象拉回 Medium——三个上游引擎目录、Electron 与 esbuild 的目录，
共 8 个 `.exe`、约 1 秒，并且把目录本身也置为 Medium，让重新生成的文件继承正确标签。
进程的完整性级别只取自它自己的映像文件，所以这一步足以让应用和三个引擎恢复正常写盘。

也可以单独跑：

```powershell
pnpm repair:workspace-integrity:fast      # 8 个可执行文件，秒级
pnpm repair:workspace-integrity           # 整棵树，对象多时很慢
```

验证自愈是否真的有效（会造成一次拒绝访问，属预期）：

```powershell
# 1. 人为模拟复发：把 Low 标签打回引擎目录
icacls .\vendor\craft-office\assets\native /setintegritylevel (OI)(CI)L /T
# 2. 此时引擎保存应报 “拒绝访问 (os error 5)”
# 3. 跑自愈，再保存应成功
pnpm repair:workspace-integrity:fast
```

想从源头不触发，需要让本工作区的会话不要用 `workspace-write`：会话权限选
`danger-full-access`（或纯查看用 `read-only`）。这是 DSH 的 profile 配置
（`@deepseek-ai/dsh-sandbox-policy` 的 `mode`），属于安全设置，改之前应明确同意。

## 为什么不在应用里绕开

把引擎复制到工作区外再启动，只能掩盖已存在的标签：标签在整棵树上，应用自身（Electron、
`node_modules` 里的原生模块、构建产物）同样会以 Low 运行并失去写能力，问题会以别的形式复现。
真正的修法是去掉标签，并用上面的脚本把这件事变成一条可执行的操作。
