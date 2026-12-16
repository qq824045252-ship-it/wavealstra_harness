# 评审整改报告（P0 / P1 / P2 全量）

> 范围：上一轮对工作区未提交改动（22 修改 + 3 新增）提出的 11 条评审项。
> 本文记录逐条核验结论、实际改动、已执行验证命令、未验证项与残留风险。

## 1. 逐条结论

| 编号 | 评审项 | 结论 | 处置 |
| --- | --- | --- | --- |
| P0-1 | `CreateScopedMemory` 用了不存在的 CSS 类名 | 成立 | 改骨架类名 + 给 `.text-prompt-field select` 补暗色样式 |
| P0-2 | 运行中实时产物登记被流式占位行遮蔽 / 二次编辑不刷新 / settle 不广播 | 成立 | 回扫当前回合全部 assistant；二次编辑触发 `onWorkspaceChanged`；settle 迁移 refs + bump revision + 广播 |
| P0-3 | 三处 `cache.newest = stored.id` 会跳过并发 steer 条目 | 成立 | 删除三处光标推进 |
| P0-4 | `projectToolImageWindow` 排在 `DurableContextManager` 之前 | 成立 | 主会话与子代理均移到 `manager.beforeRequest` 之后 |
| P1-5 | `DurableNativeHooks` 中段重复注入 + `atTurnEntry` 过窄 | 成立（部分） | 拆分 `beforeRequestParts` 做块级去重；`atTurnEntry` 改为「当前 user 之后无 assistant/toolResult」；自定义中段 hook 评估策略保留（见 §4） |
| P1-6 | `DurableLoopGuard.afterTool` 恢复期丢 `turns/maxTurns`；`budgetBoundary` 提前置位 | 部分成立 | 透传 `turns/maxTurns`；`progressNotice` 口径保持 `turns`（被既有测试锁定，已加注释）；`budgetBoundary` 本来就只在真正发出预算提示时置位，判定不是缺陷 |
| P1-7 | 普通任务写记忆作用域语义断层 / UI 无法改 `kind` | 前半成立，后半不成立 | `memory_create` 描述与返回补「不会自动注入」提示；`kind` 下拉框已存在于 `MemoryKernelExplorer.tsx:882` |
| P1-8 | `ChangesView` / `ChatView` Git 变更检测 4 个边界 | 成立 | 自动回退改由 workbench 已加载列表驱动；运行中按 `durable.revision` 2s 节流刷新；记住非 Git 工作区；头部徽标改为合计数 + 分类 tooltip |
| P2-9 | `inputPrediction` 超时退避漏判 | 成立 | 直接检查本地 `AbortSignal.aborted`（含 `stopReason="error"` 与 catch 两条路径） |
| P2-10 | `insertChronologically` 依赖单调时钟 | 成立 | 改为从尾部回扫最后一个 `createdAt <= item.createdAt` |
| P2-11 | 回归测试缺口 | 成立 | 新增 4 组自动化断言（见 §3） |

## 2. 改动清单

### P0

1. `src/renderer/src/components/settings/CreateScopedMemory.tsx`
   - `modal-card text-prompt-card` → `full-access-dialog text-prompt-dialog`；标题包进 `full-access-dialog-head` / `full-access-dialog-title`；操作区 `modal-actions` → `full-access-dialog-actions`。
2. `src/renderer/src/styles/global.css`
   - `.text-prompt-field select` 纳入基础规则、`36px` 高度与 `:focus` 高亮。
3. `src/main/agent/durable/DurableBotService.ts`
   - 实时产物扫描从「最后一条 assistant」改为「回扫当前回合（最后一条 user 之后）的全部 assistant」，按时间顺序补齐。
4. `src/main/agent/AgentService.ts`
   - `projectLiveToolArtifact` / `projectArtifacts` 的 `rootDir` 取消息所在工作区（工作区外文件才退回文件目录），与回合末 diff 的事件根一致；
   - 命中已注册产物时追加 `artifactCoordinator.onWorkspaceChanged`，同轮二次写同一文件也能 `version++` 并广播。
5. `src/main/artifact/ArtifactRepository.ts` / `ArtifactService.ts`
   - `settleLiveProducerMessage` 改为单事务：迁移 `artifact_message_refs` 的 `durable-live-*` 行（`INSERT OR IGNORE` + `DELETE`，避免撞主键）、`bumpTaskRevision`；
   - 服务层补 `artifact:updated` 广播，渲染层投影的 `createdByMessageId` 才会收敛。
6. `src/main/agent/durable/DurableToolImageWindow.ts` / `DurableAnswerRouting.ts` / `DurableNativeHooks.ts`
   - 删除三处 commit 后的 `cache.newest = stored.id`。
7. `src/main/agent/durable/DurableBotRuntime.ts`
   - 主会话与子代理均把 `projectToolImageWindow` 移到 `manager.beforeRequest` 之后；
   - `DurableToolImageWindow` 在无 `commit` 时也用内存集合生效（集合只增，前缀仍稳定）。

### P1

8. `src/main/agent/durable/DurableNativeHooks.ts`
   - 新增 `beforeRequestParts` 返回块数组，中段重评估只发「持久化文本里没有的块」；
   - `atTurnEntry` 判定放宽为「当前 user 锚点之后不存在 assistant/toolResult」。
9. `src/main/agent/durable/DurableLoopGuard.ts` + `DurableBotRuntime.ts`
   - `afterTool` 新增可选 `turnContext`，恢复运行/跳过 `beforeRequestNotice` 时用真实 `turns`/`maxTurns` 补齐内存状态。
10. `src/main/memory/memory-extension.ts`
    - `memory_create` 描述与返回补「仅 `scope=global` + `constraint/preference/identity` 会常驻注入」的提示。
11. `src/renderer/src/components/artifact/ChangesView.tsx`
    - 自动回退判定改为消费 `ReviewWorkbench` 已加载的任务列表（`onTaskFilesLoaded`，经 ref 调用，不进 `refresh` 依赖）；
    - 条件放宽为「没有 pending 任务文件且 Git 有未提交改动」；任务状态变化后重新判定。
12. `src/renderer/src/components/chat/ChatView.tsx`
    - 计数刷新依赖加入 `durable.revision`/`durable.busy`，运行中 2s 节流；
    - 非 Git 工作区探测一次后记住，不再反复起 `git` 子进程；
    - 头部徽标显示 `pendingReviewCount + gitUncommittedCount`，tooltip 分类说明。

### P2

13. `src/main/agent/AgentService.ts`
    - `predictInput` / `predictNextTurnFromHotCacheFork` 以本地 `AbortSignal.aborted` 判定超时，包裹成 `stopReason="error"` 的适配器也能进入退避。
14. `src/renderer/src/store/app/messages/historyMapper.ts`
    - `insertChronologically` 改为从尾部回扫。

## 3. 已执行验证

| 命令 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过（web + node + scripts 三段） |
| `pnpm run lint:invariants` | passed，0 violations |
| `pnpm run test:durable-loop-guard` | 15 组全过 |
| `pnpm run test:durable-prefix-cache-stability` | 5 组全过（前缀 100% 稳定） |
| `pnpm run test:durable-projection` | 全过 |
| `pnpm run test:native-hooks` / `test:native-improvement` | 全过 |
| `pnpm run test:artifact-domain` | 122/122（新增 T29a–T29f） |
| `pnpm run test:task-file-changes` | 全过 |
| `pnpm run test:durable-artifact-registration` | 全过 |
| `pnpm run test:app-store-runtime` | 通过（新增时钟回拨插入断言） |
| `pnpm run test:memory-correctness` | 全过 |
| `pnpm run test:durable-tool-image-cursor`（新增） | PASS |
| `pnpm run test:scoped-memory-dialog`（新增） | PASS |

新增测试：
- `scripts/scoped-memory-dialog-test.tsx`：真实渲染弹窗，断言骨架类名与 `global.css` 定义一致、`select` 在 `.text-prompt-field` 内。
- `scripts/durable-tool-image-cursor-test.ts`：复现「扫描 → 并发 steer → commit」时序，锁定下轮扫描不得越过并发条目。
- `scripts/artifact-domain-contract-test.ts` T29a–T29f：settle 收敛 `createdByMessageId`、清理 `durable-live-*` 孤儿 ref、`revision` bump、事件广播、幂等。
- `scripts/app-store-runtime-test.ts`：`insertChronologically` 时钟回拨与常规升序。

## 4. 未验证项与刻意保留

- **未运行 `pnpm run pack:linux`**：`AGENTS.md` 明确要求未获授权不打包，本轮未执行。因此 Electron 打包产物、真实 UI 点击验收（弹窗样式在深色主题下的实际观感、头部徽标）只做到 DOM/类名层，未做像素级验收。
- `ChangesView` / `ChatView` 改动只有类型检查与既有测试覆盖，**没有针对 Git 探测节流与非 Git 缓存的自动化用例**（需要 mock `window.api.codeReview` 与计时器，本轮未补）。
- `DurableNativeHooks` 中段自定义（非 `repeatedReadFailure`）`beforeRequest` hook 仍只在回合入口评估：中段重跑通用 hook 必然改写已缓存前缀，属于刻意保留的设计边界，不是遗漏。
- `DurableBotService` 实时产物扫描改为回扫整回合后，每轮多一次 O(回合消息数) 的线性扫描（仅在有新 tool 成功时进入投影队列），未做性能测量。
- `progressNotice` 与 `turnBudgetNotice` 的轮次口径差异（`turns` vs `nextTurn`）保留原样并被 `第 10/36 轮` 断言锁定。

## 5. 风险与回滚点

- `settleLiveProducerMessage` 现在会 bump `taskRevision` 并广播事件：若上层在同一事务语境里期待它「只改元数据不广播」，会出现多一次 `artifact:updated`（现有调用点 `AgentService.emitArtifactFile` 已包 try/catch）。
- `projectToolImageWindow` 顺序调整会改变裁剪落盘时机：若摘要压缩已经把旧图移出活跃消息，则不再落盘裁剪条目（这是修复目标），但会让 `TOOL_IMAGE_PRUNE_KIND` 条目数量相对变少。
- 回滚点：全部改动集中在上述 14 个文件内，无 schema 迁移；`artifact_message_refs` 迁移是数据更新（旧库中已存在的 `durable-live-*` 行会在下一次 settle 时被迁移）。
