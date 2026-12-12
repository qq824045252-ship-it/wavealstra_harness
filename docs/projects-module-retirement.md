# 「项目（Projects）」模块下线：已交付部分与剩余清场计划

状态：UI 下线与物理清场均已完成。`src/main/project/`、项目 IPC、项目专用测试与渲染层项目入口已全部移除；`shared/project-domain.ts`、`projects` 表与 `tasks.project_id` 仅作为历史数据的只读契约保留。

## 1. 已交付

| 提交 | 内容 |
| --- | --- |
| `f32376e5` | 侧栏/路由/通知/对话/任务看板移除项目入口，最近任务按 `spaceId` 与独立任务两级归组 |
| `fc8b75a9` | 任务看板「明天再看」唤醒后不再从所有泳道消失（顺带修正搜索范围提示、自动化按任务标题搜索） |
| `ae690232` | 删除项目页面/选择器/导航 store/样式与对应测试脚本，`lib/projectWorkspace` 收敛为 `lib/workspaceUi` |
| 清场提交 | 删除 `src/main/project/`、`shared/project-template`、`shared/project-notes`，注销 42 个项目 IPC，清理 preload/renderer 调用与 24 个项目测试脚本 |

已执行并按结果核对：

- `tsc --noEmit -p tsconfig.web.json` → 0 error
- `tsc --noEmit -p tsconfig.node.json` → 0 error
- `node scripts/typecheck-scripts.mjs` → OK
- `node scripts/repo-invariants-lint.mjs` → passed，0 violations
- `test:architecture`（architecture-test.ts）→ passed=270 failed=0
- `test:task-board` → PASS
- `test:app-store-runtime` / `test:app-store-transactions` → PASS（18 behavior groups）
- `test:workspace-files-ui`（47/47）/ `test:visual-polish-ux` → PASS
- `node --test scripts/repo-invariants-lint.test.mjs` → 12/12

未验证（环境阻塞）：`test:mode-navigation:desktop`、`test:task-board:desktop` 需要 Electron GUI 会话与显示环境，本轮未运行。

## 2. 清单前提的偏差（实测）

原清单把第二步当作「删 18 + 28 个文件 + 30 余条 IPC」。实测该项目不是叶子节点，直接删会打断提示词装配、资料库作用域与记忆作用域。

### 2.1 `src/main/project/` 不是叶子

`ProjectContextResolver` 在提示词与上下文热路径上：

| 消费方 | 用途 |
| --- | --- |
| `main/agent/AgentService.ts` | 124 处项目引用；构造 resolver 与 `ProjectService`，注册 plan/notes 等扩展 |
| `main/agent/AgentLoadoutService.ts` | `resolveTask(taskId)` 投影能力装载 |
| `main/agent/LibraryWorkspaceContextService.ts` | 资料/工作空间上下文 |
| `main/agent/PromptEnhancementService.ts` | `resolveTask` / `resolveProject` |
| `main/agent/RuntimeContextResolver.ts`、`PromptAssembly.ts` | `ResolvedProjectContext` 参与策略解析与提示词装配 |
| `main/index.ts` | 214 处项目引用、52 个项目 IPC handler、attention/cadence/event 定时器 |

因此「删 `src/main/project/` + 注销 IPC」不是删除动作，而是先要把项目上下文从提示词装配里摘出来（等价于新增一个恒返回空的上下文实现并迁移 6 个调用点）。

### 2.2 `shared/project-domain.ts` 仍被 29 个文件引用

其中 10 个与项目 UI 无关：`LibraryService`、`library-extension`、`ModeProfileStore`、`RuntimeContextResolver`、`PromptAssembly`、`LibraryWorkspaceContextService`、`RemoteDtoMapper`、`preload`、`shared/mode-profile`、`shared/runtime-policy`。清单里「移除不再被任何模块引用的 project-domain.ts」在当前离线状态下不成立。

### 2.3 `shared/project-template` 不止 Blueprint 在用

`BlueprintResolver`、`BlueprintLibrary`、`CreateWorkspaceDialog`、`PromptEnhancementService`、`preload`、`lib/projectCreate` 共 6 个消费方。清单的避坑提示方向正确，但范围偏窄：不只是 Blueprint，工作空间创建与提示词增强也依赖 `TemplateCapabilityRegistries` / `resolveCapabilityReferences`。

### 2.4 渲染层 `projects` 状态收敛为空列表

项目列表已无服务/IPC 数据源。`store/app/slices/projects.ts` 只保留恒为空的 `projects: ProjectDto[]`，让记忆/笔记/自动化里历史 `projectId` 标注在 UI 上降级为「无项目名」而不是崩溃。`LibraryPage` 的「项目资料」名称改为读取 snapshot 的 `space.projectName`，`readOnly` 不再由 archived 推断。

### 2.5 清理前实测的残留量

- 全局样式 `.project-*` 规则 721 处（`styles/*.css`）
- `README.md` 7 处项目层级描述
- 24 个 `scripts/project-*-test.ts` 与 `package.json` 中同名 `test:project-*` 条目

## 3. 清场执行记录（按可独立验收的单元）

### 单元 B1：项目上下文摘除（已完成）
1. 不新增 resolver：`AgentService`、`AgentLoadoutService`、`LibraryWorkspaceContextService`、`PromptEnhancementService` 的 `projectContext` 统一传 `null`；历史 `projectId` 只参与资料/记忆作用域的安全降级。
2. 删除 `ProjectRepository` / `ProjectService` 构造与 plan/notes/event/autopilot 扩展注册；辅助会话只保留 memory 工具。
3. 验收：`typecheck` 三目标 + architecture test（含 N7 上下文归属断言）。

### 单元 B2：主进程服务与 IPC 清理（已完成）
1. 删除 `src/main/project/` 下 18 个文件。
2. `index.ts` 删除 52 个项目 IPC handler（`listProjects`/`getProject` 等只读入口一并注销）、attention/cadence/event 定时器与通知。
3. `preload`（124 处项目引用）与 `artifacts/ipc-channel-baseline.json` 同步收敛；远程 bootstrap 保留 `projects` 字段但返回空数组，维持移动端协议。
4. 验收：`typecheck` + `test:ipc-channel-inventory`（需 `--update` 并审阅 diff）+ architecture test。

### 单元 B3：契约与样式收敛（已完成）
1. `shared/project-domain.ts` 仅保留历史只读类型；`shared/project-template`、`shared/project-notes` 随模板/笔记服务一并删除（Blueprint 改用共享 capability registry，创建工作空间直接落 workspace）。
2. `README.md` 层级描述改为「对话 / 工作空间 → 任务」。项目页面专属样式随页面删除；`new-project-*` 等仍被 Library/Memory 弹窗复用的历史类名保留，避免误伤现有 UI。
3. 验收：`lint:invariants` + 视觉相关 source-assertion 测试（`test:visual-polish-ux`、`test:workspace-files-ui`）。

### 单元 B4：测试收口（已完成）
1. 删除 24 个 `scripts/project-*-test.ts` 与 `package.json` 条目；保留 `project-domain` 中仍覆盖 `library`/`memory` 作用域的断言（迁移到对应测试文件）。
2. 验收：`typecheck:scripts` + 全量 `test:architecture`、`test:task-board`、`test:app-store-*`。

数据库侧维持原决定：不 `DROP TABLE projects`、不 `DROP COLUMN tasks.project_id`，历史带 `projectId` 的任务按 `spaceId` 或独立任务展示；项目事件/笔记等历史证据表与 `evidence_kind` 枚举保留只读兼容。

## 4. 本轮最终验收

- `pnpm run typecheck`（web + node + scripts）→ 0 error
- `pnpm run lint:invariants` → passed，0 violations
- `test:architecture` → passed=270 failed=0
- `test:architecture-graph` → 5/5 PASS，基线收紧到 45 个大文件 / preload 75 键
- `test:ipc-channel-inventory` → 冻结基线一致
- `test:library-workspace-context`、`test:library-extension`、`test:notes-task-tools`、`test:work-graph-bridge`、`test:runtime-materials`、`test:agent-loadout`、`test:task-board`、`test:app-store-runtime`、`test:app-store-transactions` → PASS
- `test:gateway`、`test:gateway-conversation`、`test:gateway-provider-config`、`test:gateway-security`、`test:remote-access`、`test:remote-delete`、`test:remote-done-ack`、`test:remote-db`、`test:remote-task-cache`、`test:acp-remote`、`test:cron-scheduling` → PASS
- `test:dots-reply-recovery` 在 `webThen503` 场景仍红（`searches` 2≠1）；已在 HEAD `ae690232` 的独立 worktree 复现，属 Pi 重试/LOOP_GUARD 的既有环境问题，非本次项目下线引入。

## 5. 需要单独处理的历史问题（非本轮引入）

`node scripts/ipc-channel-inventory.mjs --check` 曾报基线失配：`dots-read-later:enqueue` 已在源码中消失，基线仍保留。该通道属于 Dots 常驻邮箱收口（`6cd5a9a4`）后的残留，与本轮项目下线无关；已随本次 `--update` 一并收敛（diff 仅移除通道）。
