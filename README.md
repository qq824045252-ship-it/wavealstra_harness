# MyBuddy (`wavealstra_harness`)

MyBuddy (`wavealstra_harness`) 是一个基于 Electron + React + TypeScript 构建的开源桌面级 AI Agent 工作台，底层采用 Pi Durable 1.8.0，深度集成 Pi 的模型、会话与执行能力。

不同于传统的扁平聊天窗口，MyBuddy 将工作流组织为「树形空间（Blueprint / Workspace）→ 任务（Task）」的多层级结构，通过情景模式（Scenario Mode）在会话初始化阶段硬性收紧 Skill 与 MCP 权限边界，并通过统一的 Memory Gateway 让桌面端会话与外部 CLI Agent 共享同一套多层记忆（L1/L2/L3），同时保持对 WorkBuddy / CodeBuddy 插件目录规范的兼容。

## 文档与当前产品边界

从 [文档索引](docs/README.md) 开始。主要入口：

- [Gadget 开发接口](docs/gadgets.md)：HTML、持久数据、Node 后台及 CLI / HTTP API 接入。
- [统一 API 服务设置](docs/api-service-settings.md)：工具连接、联网搜索与模型原生能力。
- [内置浏览器](docs/browser-tabs.md)：标签、页面操作、登录交接与会话续期。
- [渠道能力矩阵](docs/hermes-gateway-parity.md)：已实现能力、协议限制与验证范围。

独立 Bot 产品模式已移除；历史记录、普通任务、子代理、Goal 和本地自动化继续保留。`DurableBotService` 的名称不表示仍有独立 Bot 模式。参见 [退役边界](docs/bot-retirement.md)。

「项目（Project）」模块同样已下线：侧栏、路由、IPC 与 `src/main/project/` 均已删除，历史 `tasks.project_id` 与项目资料空间仅作只读降级保留。参见 [项目模块下线](docs/projects-module-retirement.md)。

## 为什么开源

这个项目最初的目标是探索一套 WorkBuddy 的开源替代方案：沿用「工作区 + 插件生态 + 桌面 Agent」的核心理念，但在工程上按照更严格的项目制层级、权限围栏（Harness）与记忆协同边界来演进。

随着官方 WorkBuddy 生态的快速成熟，靠个人精力继续独立维护一个大而全的商业级桌面客户端已不现实。因此我将可公开的核心代码完整开源——这不是对标宣战，而是把经过实战打磨的半成品与架构设计交出来，欢迎感兴趣的开发者一起拆解、复用或参与改进。

### 1. 树形工作空间与任务编排（Blueprint Tree & Work Graph）

在 MyBuddy 中，AI 协作不是零散的对话列表，而是结构化的工程空间：

- **无限嵌套的空间树**（`src/main/blueprint/`）：Workspace 支持通过 `parentKey` 与 `children` 构建任意深度的树状目录。每个空间节点可独立挂载任务（Task）、本地文件作用域、知识库绑定（Library）以及交互式微件（Gadget）。
- **资料库与检索**（`src/main/library/`、`src/main/retrieval/`）：资料按工作空间或个人归属，任务通过附加、绑定与作用域解析读取同一份真源；语义检索与深度搜索仍服务于任务执行。
- **项目模块已下线**：顶层 Project 抽象、项目事件流与项目专用 IPC 已从主进程、preload 与渲染层移除；历史带 `projectId` 的任务与资料空间按工作空间/独立任务降级展示，`projects` 表与 `tasks.project_id` 列保留以读取历史数据。
- **有向无环任务编排**（`src/main/workgraph/`）：内置 Workgraph 引擎，支持复杂多步任务的依赖追踪、门禁校验（`src/shared/execution-verification.ts`）与失败恢复策略（`src/shared/execution-recovery.ts`）。

### 2. 情景模式与硬性权限收紧（Scenario Mode & Access Filter）

为了防止 Agent 工具爆炸导致的上下文污染与越权调用，系统在 `src/shared/mode-profile.ts` 与 `src/shared/mode-access-filter.ts` 中实现了会话级的能力过滤机制：

| 情景模式 | 标识 (`mode`) | 适用场景 | 策略重点 |
| --- | --- | --- | --- |
| 通用模式 | `general` | 通用 Agent 任务（历史 `working` / `coding` 别名自动收敛） | 按需加载 Skill / MCP，Pi Durable 原生执行 |

- **前置硬隔离**：每个情景模式（及自定义标签预设）均可绑定独立的 `skillPolicy` 与 `mcpPolicy`，支持白名单（`allow`）、黑名单（`hide` / `deny`），其中 MCP 策略支持 `hard` 级别——在会话创建时直接跳过 Adapter 注入，而非仅仅依赖 System Prompt 事后提醒。
- **无内置 Tag**：应用不再出厂任何内置 Tag / Preset；后续能力通过 MCP 或 Skill 扩展，用户仍可按需创建自定义 Tag。

### 3. 多层记忆内核与跨端协同（Multi-Tiered Memory Kernel）

记忆系统（`src/main/memory/`、`src/shared/memory-kernel.ts`、`src/shared/memory-gateway.ts`）彻底摒弃了各工具各自维护一份静态 `MEMORY.md` 的碎片化做法：

- **三级记忆架构**：
  - **L1（`MemoryRecord`）**：存储在本地 SQLite（`~/.mybuddy/app.db`）中的可寻址细粒度事实真源。
  - **L2 / L3（紧凑上下文投影）**：面向 LLM 上下文窗口与 MCP 工具描述自动生成的压缩视图，兼顾召回率与 Token 经济性。
- **严格的作用域与晋升机制**：记忆默认按 `Workspace → Task` 树形定界（历史 `project` 作用域记录只读保留）；跨层级或跨工作区写入必须经过显式 `promote`（晋升）操作，防止单一任务的临时上下文污染全局记忆。
- **自动化演进管道**：内置对话回合记忆抽取、技能自主学习与修订（Skill Learning / Revision）以及混合语义检索管道。
- **桌面端与外部 CLI 共用真源**：外部 CLI Agent（参见 `src/main/external-agent/`）可通过 `shared-memory` 技能或 `mybuddy-memory` 接口接入同一个 Memory Gateway，实现桌面 GUI 与命令行工具的无缝记忆同步。

### 4. WorkBuddy / CodeBuddy 插件生态兼容

插件与专家系统（`src/main/plugins/`、`src/main/experts/`）尽量对齐主流插件目录规范，降低迁移成本：

- **专家包（Expert Packages）**：支持解析并安装标准 `.codebuddy-plugin/plugin.json` 清单、`agents/*.md` 角色定义及可选 `avatars/` 资源。
- **内置技能与市场管理**（`src/main/skills/`）：支持本地技能发现、生命周期管理与元数据同步，默认内置 `dimagent-debug`、`hello-buddy`、`weekly-summary` 等实用技能。
- **官方 pstack Skill 包**（`builtin-skills/pstack/`）：内置 `cursor/plugins` 官方 pstack `0.15.51` 的 59 个 Skill（35 commands + 24 principles；依赖 Cursor Routine 的 `make-bot-ui` 已移除），通过 `integrations/pstack-mybuddy/ADAPTER.md` 适配 MyBuddy 的 subagent、模型、路径与工具；作为纯 Skill 自动加载，不依赖 Tag 或 Cursor 运行时。
- **资产与凭据物理隔离**：所有已安装插件与技能资产统一落盘于 `~/.mybuddy/plugins/`；而模型 API Key 与 OAuth 令牌严格隔离在 `~/.mybuddy/auth.json` 及系统级密钥环中，绝不与插件目录混写。

### 5. 全栈桌面能力与外部连接器

- **Pi 内核深度集成**（`src/main/agent/`）：完整支持 Pi 会话流式映射、Code Mode 资产包装、多模型会诊（Multi-Model Consult，`src/shared/multi-model-consult.ts`）及子代理（Sub-agent）模型分流配置。
- **原生桌面工具箱**（`src/main/professional-tools/` 等）：
  - Computer Use：桌面环境感知与自动化控制（Linux 端使用 TypeScript + AT-SPI / Hyprland，控件发现与输入不依赖截图；见 [Linux Computer Use](docs/linux-computer-use.md)）。
  - 本地视觉与语音：本地 PDF/图像 OCR 路径与本地 Whisper 语音转写（`src/main/voice/`）。
  - 内嵌环境：受控浏览器（`src/main/browser/`）、集成终端 PTY（`src/main/terminal/`）、HTML 编辑与办公文档 / Artifact 预览（`src/main/artifact/`）。
- **多通道网关与远程协同**：
  - 消息连接器（`src/main/connectors/`、`src/main/gateway/`、`src/main/cron/`）：Slack Socket Mode、Webhook 与 Cron 调度。新增 [钉钉企业机器人 Stream](docs/dingtalk-gateway.md)、[Discord 官方 Bot](docs/discord-gateway.md)；以及 [QQ](docs/qq-gateway.md)、[个人微信 iLink](docs/weixin-ilink.md)。渠道支持范围不同：钉钉与 Discord 已实现受限附件收发及 Work 出站，QQ 支持受限文件交付，微信 iLink 不支持主动 Work 通知。需配置平台权限与允许名单，代码实现不等同真实账号验收。
  - 远程配对（`src/main/remote/`）：局域网 / 远程移动端或副屏客户端配对访问。

## 系统边界与已知限制（请勿误读）

在投入使用或二次开发前，请务必了解当前版本的真实工程边界：

1. **云端模型依赖**：本地 OCR 与本地 Whisper 仅负责视觉/语音预处理，不等于整机完全离线运行。若未配置本地推理后端，核心对话与推理仍需配置云端大模型 API Key 或 OAuth 鉴权。
2. **办公文档预览限制**：内置表格预览组件仅做结构与数据渲染，不会动态重算复杂 Excel 公式。
3. **跨平台桌面控制差异**：不同操作系统下的 Computer Use 能力并不完全对等；Linux 原生后端明确支持 Omarchy / Hyprland / Wayland；其他合成器、无可访问树或不可靠控件边界会报告具体能力限制。显式截图是独立观察能力，截图故障不会使语义操作或输入失效。
4. **自动化测试覆盖边界**：仓库中的 `pnpm test:all` 运行的是无头棘轮测试套件（Headless Ratchet Suite，用于锁死回归门禁），测试全绿不代表真实 GUI 交互、真实 Slack 线上连接或真实硬件 OCR 已完成端到端人工验收。
5. **插件生态兼容性**：「兼容 CodeBuddy 插件目录结构」指元数据解析与目录布局对齐，并不代表官方市场中的每一个第三方插件包均已在本项目中逐一回归测试过。

### 环境要求

- Node.js：`>= 26.0.0`（可参考仓库根目录 `.nvmrc`）
- 包管理器：`pnpm@12.14.0`（已在 `package.json` 的 `packageManager` 字段中声明，建议使用 Corepack 启用）
- 操作系统与发行物：v0.2.0 发布 Windows x64 安装包及 Linux x64 AppImage / Debian 包，见 [Releases](https://github.com/qq824045252-ship-it/wavealstra_harness/releases)。打包目标、可启动的桌面环境与 Computer Use 支持不是同一概念。
- Computer Use：Windows 使用 UIA；Linux 原生后端支持 Hyprland / Wayland 与 AT-SPI，其他 Linux 桌面不能视为等价支持；macOS 当前没有 Computer Use 后端，也没有本版本发布包。Linux 发行验收的具体范围以 Release 说明为准。
- Linux 额外依赖：强烈建议安装并启用系统级 `libsecret`（如 GNOME Keyring 或 KWallet），以避免 Electron `safeStorage` 降级回退到明文级别的 `basic_text` 存储模式。

### 安装与启动

**升级前先备份，源码启动也一样。** 第一次用新版打开已有数据前，彻底退出旧版 MyBuddy（包括托盘），将实际数据目录完整复制到目录之外，不能只复制 `app.db`。默认目录是 Windows `%USERPROFILE%\.mybuddy`、Linux `~/.mybuddy`；外部工作区和成果另行备份，系统凭据库不包含在普通文件备份中。备份含秘密，不要公开上传。

当前数据库 schema 为 37。MyBuddy 不做自动迁移；旧版本（例如 v0.1.109 的 schema 36）的库版本不匹配时，启动前会弹窗说明，由你选择「退出并保留旧数据」或「备份并重建空库」。选择重建时，旧库会先备份到数据目录下的 `db-backups/`，不兼容的 Durable 数据随旧库一起重建，不会静默覆盖。备份不保证可直接恢复到新版。不要让新版打开唯一一份旧数据或唯一备份。全新安装没有旧数据时无需备份空目录。具体发布范围和限制见 [v0.2.0 升级说明](https://github.com/qq824045252-ship-it/wavealstra_harness/releases/tag/v0.2.0)。

使用发行版可从 Releases 下载对应系统安装包；以下是源码开发入口：

```bash
# 1. 克隆仓库
git clone https://github.com/qq824045252-ship-it/wavealstra_harness.git
cd wavealstra_harness

# 2. 安装依赖
pnpm install
# 首次使用内置 Word、Excel、PPT 编辑器时下载本地引擎与中文字体，后续可离线打开文档
pnpm prepare:office-runtime

# 3. 启动开发环境（支持主进程与渲染进程热重载）
pnpm dev
```

### 质量门禁与打包命令

```bash
# 运行全量 TypeScript 类型检查（涵盖 Main / Preload / Renderer / Scripts）
pnpm run typecheck

# 运行无头棘轮测试套件（Memory Gateway、安全策略门禁、远程协议等）
pnpm run test:all

# 构建产物并打包桌面客户端
pnpm build
pnpm run pack:linux   # Linux 打包（Windows 环境可使用 pnpm run pack:win）
```

## 仓库目录结构

```text
wavealstra_harness/
├── src/
│   ├── main/                 # Electron 主进程核心逻辑
│   │   ├── agent/            # Pi coding-agent 内核桥接与会话管理
│   │   ├── blueprint/        # 树形工作空间（Workspace Tree）与节点持久化
│   │   ├── memory/           # L1/L2/L3 多层记忆内核、抽取管道与 Memory Gateway
│   │   ├── mcp/              # MCP Server 生命周期、策略门禁与动态注入
│   │   ├── skills/           # 技能发现、内置技能市场与生命周期管理
│   │   ├── plugins/          # WorkBuddy / CodeBuddy 兼容插件管理器
│   │   ├── experts/          # 专家角色（Expert Persona）解析与绑定
│   │   ├── workgraph/        # 任务 DAG 编排器与执行状态追踪
│   │   ├── connectors/       # 外部消息网关连接器（Slack Socket Mode 等）
│   │   ├── gateway/          # 消息网关实现
│   │   ├── cron/             # 定时任务调度引擎
│   │   ├── professional-tools/ # 原生专业工具入口
│   │   ├── platform/         # 跨平台能力（含 Computer Use）
│   │   ├── voice/            # 本地 Whisper 语音转写服务
│   │   ├── browser/          # 内嵌受控浏览器服务
│   │   ├── terminal/         # 集成终端 PTY 会话管理
│   │   ├── remote/           # 远程配对与外部客户端连接服务
│   │   ├── security/         # 安全审计与相关策略
│   │   └── db/               # SQLite 初始化与当前 schema 校验（不兼容库重建）
│   ├── preload/              # Electron Preload 隔离桥接
│   ├── renderer/             # React 前端界面与状态存储
│   └── shared/               # 跨进程 IPC 契约、数据结构与安全策略定义
├── shared/                   # 工作区级共享类型与契约补充
├── extensions/               # MCP 等扩展载荷
├── integrations/             # 第三方 Agent 桥接器
├── scripts/                  # 类型检查、棘轮测试门禁与打包辅助脚本
├── diagrams/                 # 流程与架构示意 SVG
└── AGENTS.md                 # 仓库开发规范与 AI 协作改仓约定
```

## 本地数据目录（`~/.mybuddy/`）

应用运行时的状态、数据库与凭据统一存储在用户主目录下的 `~/.mybuddy/` 中，与源码仓库完全分离：

| 路径 | 用途说明 |
| --- | --- |
| `~/.mybuddy/app.db` | 核心 SQLite 数据库（存储空间树、会话历史与 L1 记忆记录；`projects` 表仅保留历史行） |
| `~/.mybuddy/auth.json` | 模型服务商 API Key 与 OAuth 鉴权凭据（独立于插件目录） |
| `~/.mybuddy/plugins/` | 已安装的技能包与 WorkBuddy / CodeBuddy 兼容专家插件资产 |
| `~/.mybuddy/gateway/` | 消息网关（Slack 等）运行状态与持久化队列数据 |
| `~/.mybuddy/logs/` | 主进程、运行时审计与崩溃诊断日志 |

> 贡献与提交注意：请先阅读仓库根目录下的 `AGENTS.md` 了解代码规范与模块边界。本地评测产生的大体积产物（如大批量测试 runs 或 OCR 缓存数据）请勿提交进 Git 仓库。

## 许可证

[MIT](LICENSE) © 2026 WaveAlstra / MyBuddy contributors
