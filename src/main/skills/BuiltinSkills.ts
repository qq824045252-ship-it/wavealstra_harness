export const DIMAGENT_DEBUG_SKILL_ID = "dimagent-debug";

export const DIMAGENT_DEBUG_SKILL_MD = `---
name: dimagent-debug
description: Evidence-first debugging inspired by DimAgent. Trigger for reproducible bugs, UI interaction failures, inconsistent tests, runtime-only failures, and "works here but not there" issues. Reproduce before patching; use control experiments; distrust contradictory tests until the harness is verified; make the smallest root-cause fix; replay the original path after the change.
display_name: DimAgent Debug
version: 1.0.0
---

# DimAgent Debug

Use this skill when the user asks to fix a bug, especially a UI/interaction bug, a runtime-only failure, a flaky/inconsistent test, or a case where one entry path works and another does not.

The goal is not to generate many hypotheses. The goal is to obtain enough runtime evidence that the eventual patch explains the observed failure.

## Core rule

**Reproduce first. Patch only after the evidence points to a root cause.**

A plausible code smell is not a root cause. A green test is not proof that the user's bug is fixed. A failing test is not proof that the test itself is valid.

## Workflow

### 1. Establish reality

Before changing code, confirm the thing being inspected is the thing the user is actually running when that distinction matters.

Check only what is relevant, for example:

- current repository / branch / commit / dirty state;
- running process and executable when stale binaries are plausible;
- build/output timestamps when the user may be running an old artifact;
- current runtime, feature flag, config, or route when multiple paths exist.

Do not turn this into ceremony. Skip checks that cannot affect the bug.

### 2. Read the narrow implementation and form a provisional hypothesis

Read the smallest code region that owns the failing behavior and the nearest working analogue.

You may form an early hypothesis, but do not patch merely because it looks convincing. State it internally as provisional and design a reproduction that can falsify it.

### 3. Reproduce with the highest useful fidelity

Choose the most direct method that is both realistic and inspectable.

Preferred order for MyBuddy UI bugs:

1. Use \`runtime_probe\` with \`mark\` before an interaction when runtime errors/state changes may matter.
2. Use \`ui_exec\` for MyBuddy Renderer / embedded browser / Artifact surfaces.
3. Use \`runtime_probe read\` after the interaction to collect only new console/runtime/navigation/process evidence.
4. Use a real-window or framework interaction test when it gives more deterministic observability than live UI operation.
5. Use \`computer_exec\` only when the behavior crosses into native desktop UI (Windows UIA / Linux AT-SPI), focus, desktop coordinates, file pickers, or other surfaces that \`ui_exec\` cannot see.

For non-UI bugs, use the narrowest executable reproduction: failing unit/integration test, CLI command, request, process state, or runtime log.

For a UI reproduction, prefer semantic locators (role/name/text/test id) over brittle coordinates. Use coordinates only as a desktop fallback.

### 4. Run a control experiment

When a nearby path is expected to work, test it.

Examples:

- broken center button vs working header button;
- broken route vs working sibling route;
- failing input shape vs known-good input shape;
- one scroll child sizing rule vs another;
- current build vs freshly rebuilt binary.

A useful control removes whole classes of causes. If both paths call the same native picker and only one click path fails, the picker backend is probably not the primary fault.

### 5. Treat contradictory evidence as a test of the experiment

If reality and the test disagree, do not immediately trust either one.

Audit the reproduction itself for:

- persistent queues not consumed between checks;
- stale cache/state from a previous control;
- reused fixtures or IDs;
- asynchronous work not awaited;
- focus/overlay/hit-testing differences;
- wrong process, wrong build, wrong target window;
- selector matching a hidden or duplicate element;
- a green assertion that observes leftover state instead of the action just performed.

A false-positive test is itself evidence about the harness, not evidence that the product works.

### 6. Inspect framework/dependency source when semantics matter

If the root cause depends on framework behavior, read the exact locked/installed version rather than relying on memory.

Examples: layout measurement, scroll range computation, event dispatch, focus behavior, Electron/WebContents semantics, queue lifetime, caching, or lifecycle ownership.

Use dependency source only to resolve a concrete semantic question raised by the reproduction.

### 7. State the root cause as an explanation

Before editing, the root-cause statement should explain:

- why the reported path fails;
- why the control path works (if there is one);
- why the observed runtime/test evidence looks the way it does.

If the explanation cannot account for the evidence, keep investigating.

### 8. Make the smallest root-cause patch

Change only what is required to remove the demonstrated cause.

Do not mix in cleanup, style changes, broad refactors, dependency upgrades, or speculative hardening unless they are required for the fix.

### 9. Replay the original path

After the patch, repeat the same reproduction that failed before.

For UI bugs, replay the same user-visible interaction with \`ui_exec\` or the same real interaction harness. Do not substitute a compile success for replaying the behavior.

Then run the smallest relevant regression test/build/typecheck set needed to establish that the patch did not break adjacent behavior.

### 10. Report evidence, not confidence language

Final handoff should distinguish:

- **Before:** what was actually observed failing;
- **Control:** what comparison narrowed the cause, if used;
- **Root cause:** the mechanism that explains the evidence;
- **Patch:** the minimal change made;
- **After:** the same path succeeding after the patch;
- **Regression checks:** exact relevant tests/builds run;
- **Residual risk:** only concrete remaining uncertainty.

## Tool guidance

### \`runtime_probe\`

Use as the runtime evidence recorder around an interaction. A typical sequence is:

\`runtime_probe mark -> ui_exec action -> wait_for (if needed) -> runtime_probe read(after_sequence=marker)\`

Prefer \`levels=["warning","error"]\` or focused \`kinds\` when the event stream is noisy. \`status\` also reports renderer PID, URL/title, loading/crash state, document focus, and the currently focused element. The probe is bounded and read-only; it does not replace a real reproduction.

### \`ui_exec\`

Use for MyBuddy-owned web surfaces.

Useful sequence:

\`snapshot -> scoped find/inspect -> click/fill/press/scroll/hover/check/select/drag -> wait_for\`

For a menu or dialog, set within to a unique container and pass role, name and exact in the action. If elementsTruncated is true, narrow the container or locator. Pass after with a locator and expected state to verify that the next control appeared or the popup closed.

When a reference expires, inspect the returned candidates. If its container is gone, observe the current page and reopen the intended dialog. If input was dispatched, read back the result before sending further input.

For a click bug, prefer \`click\` because it follows the real Electron input path instead of JavaScript \`element.click()\`.

Targets:

- \`app\`: MyBuddy main Renderer;
- \`browser\`: embedded browser WebContentsView;
- \`artifact\`: Artifact preview WebContentsView.

### \`computer_exec\`

Use as a fallback for native desktop surfaces (Windows UIA, Linux AT-SPI) or desktop-level behavior that Renderer inspection cannot observe. Linux has no overlay, so \`attach_app\` there only locks the target window (no highlighted frame).

Start with structured read-only observations: \`active_window\`, \`list_windows\`, \`inspect_window\`, \`inspect_controls\`. Use \`attach_app\` to lock an app window once and pass \`app_session_id\` afterwards; Windows frames that window; Linux reports activity through Hyprland notifications. Focus/mouse/keyboard operations can have broad side effects and should be used only when needed for the reproduction. Agent-facing \`computer_exec\` automatically enforces Observe -> Act -> Verify for side effects, keeps the post-action window observation, and performs at most one bounded recovery for stale observations/focus/read-only host failures; \`capture_after\` is opt-in (pass \`capture_after: true\` when you need a screenshot as proof). Use \`actions: [...]\` to run 1–8 window-scoped input steps in one tool call (sequential, stops on the first error) instead of paying one model turn per click; steps support click_count/modifiers/hold_ms, drag steps/duration_ms, scroll notches, key_down/up and paste_text. On Windows, accessibility-empty Chromium/Qt/Tauri apps can use explicit \`ocr_window\` (Windows OCR / OCR_NPU_CLI; client-DIP text boxes). On Linux, discovery and input must use AT-SPI or existing structured application interfaces and verified Hyprland geometry; never use screenshots/OCR/vision as a target-locating fallback. If the target has no accessible tree or reliable bounds, report that capability unsupported. Explicit screenshots are independent observations and capture failure does not undo an executed action. For actions with a concrete expected result, pass \`expected_outcomes\` (for example \`target_closed\`, \`new_window\`, \`target_foreground\`, \`control_present\`, or \`control_absent\`). A semantic outcome failure means the action ran but the intended result was not proven; re-observe and re-plan instead of treating a successful screenshot as success. Treat recovery guidance as the next observation strategy; never loop the same failing action blindly.

### terminal / code / filesystem tools

Use them to inspect source, process/build state, run the smallest reproduction, edit the minimal patch, and run relevant regression checks.

Do not replace a user-visible reproduction with source reading when the application is available and the bug is interaction-dependent.

## Anti-patterns

Do not:

- edit first and "verify" afterward;
- list many generic hypotheses without trying to falsify them;
- claim a bug is fixed because typecheck/build passes;
- claim the product is correct because a test is green when the live behavior disagrees;
- keep broadening the patch after the demonstrated cause is fixed;
- use desktop coordinate clicking when \`ui_exec\` can identify and operate the element deterministically;
- use \`computer_exec\` for destructive or unrelated desktop actions.

## Example pattern

User: "The middle Open button does nothing."

A good debugging loop is:

1. inspect the empty state and identify the center Open button;
2. click it through the real interaction path and confirm no picker-related state/change occurs;
3. click the header Open button as a control and confirm that path works;
4. if a test unexpectedly says the center path passed, inspect the test harness for persistent state before trusting the result;
5. compare the two handlers/IDs only after the behavioral difference is proven;
6. patch the specific cause;
7. replay the center button interaction;
8. run the focused regression test and build.

This is the default shape, not a rigid script. Adapt the evidence source to the bug.
`;

export const PSTACK_SKILL_ID = "pstack";

/**
 * pstack 的纯 Skill 形态：保留剧本、取证、分工与验收方法，但只依赖 MyBuddy 原生
 * read/write/edit/bash 与 subagent 工具，不再挂载任何 pstack 专用工具或 Tag。
 */
export const PSTACK_SKILL_MD = `---
name: pstack
description: "pstack 严谨工程工作流（poteto 风格）：按 bug-fix、feature、refactoring、investigation、perf、prototype 等剧本推进；先复现取证，用 subagent 独立分工，做最小根因修复，再用真实入口验证。用于 pstack、poteto 或要求高质量可验证地改代码、排查问题、重构、评审和性能优化。"
---

# pstack

pstack 是一套以证据为中心的工程工作流。目标不是写更多代码，而是用更少的改动交付能被重新验证的正确结果。用户明确提到 pstack / poteto，或任务需要认真改代码、排查故障、重构、调查、评审、测量性能时使用本技能。

简单机械的小改动直接做，不用为了流程加仪式。涉及行为变化、跨文件边界、不确定根因、需要分工或需要真实入口验收时，按下面的循环推进。

## 核心循环

1. **固定目标与验收**：用一句话复述用户目标、改动范围和可观察的验收结果。先读仓库规则、相关入口、调用者和现有测试，不凭印象改代码。
2. **匹配剧本**：从下方选择一个主剧本；任务跨多个阶段时才组合使用。
3. **先取证**：真实运行或读取失败路径，确认当前行为、输入、期望和实际结果。观测不足时先加最小可移除的观测点，不把猜测当根因。
4. **先设计再改**：跨函数或模块边界时先确认契约、数据形状、错误语义和调用者；对影响取舍的未知数做小实验，比较有实质差异的方案。
5. **独立分工**：可并行的事实调查、独立切片、实现和核验通过 subagent 派出；每份简报写清所有权、输入、验收和停止条件。
6. **最小根因修复**：只改证据支持的根因。保留无关改动，不顺手清理，不把可能有用但未经验证的加固一起发出去。
7. **真实入口复验**：在最终工作区重跑原来失败的同一入口、同一输入；记录命令、退出码和关键输出。修复后测试通过不等于用户问题消失。
8. **有序交付**：把改动拆成可独立验证的单元；只有获得授权才提交、推送、创建 PR 或执行外部写入。未验证、无法复现和外部阻塞如实单列。

## 剧本

### bug-fix（修复缺陷）

1. **reproduce**：在匹配的界面、接口、CLI 或测试入口复现。记录输入、期望、实际结果和失败输出；无法复现时说明缺什么条件以及已检查到哪一步。
2. **diagnose**：列出机制不同的候选根因，每次实验排除尽可能多的假设；从现象追到产生错误状态的第一个责任点。动机或历史相关时追查变更记录。确认根因机制有运行证据后再修复。
3. **fix**：需要低成本的回归保护时先写测试并亲眼看到它因预期原因失败。修改最小责任点；涉及接口变化时先确定调用契约。
4. **verify**：重跑原复现和邻近契约，附失败前与通过后的真实输出。不要只跑“更宽松”或不同入口的检查。
5. **sequence / handoff**：把复现测试与修复放成可独立核实的提交单元（需要提交授权时）；报告缺陷、根因、修复、验证命令、前后输出和残留风险。

### feature（功能开发）

1. **trace**：沿一个实际请求找到入口、调用者、状态所有者、边界和必须保持的行为。
2. **design**：跨边界时比较至少两个接口/状态模型，用调用样例检验，再选定责任边界。
3. **throughput**：标出启动前门槛、可并行独立工作、共享可变状态和最小安全切片；无适用项写明原因。
4. **implement**：给实现者具体文件范围、领域模型与可执行验收。并行写入必须互不重叠；共享状态先分离再串行。
5. **verify / review**：在真实用户入口验证正常、失败和重开场景；对仍有争议的设计做独立评审并逐条核实。

### refactoring（重构）

1. **baseline**：用特征测试或记录一组实际输出固定原有正常、错误与边缘语义。
2. **model**：指出需要同时记住的状态、重复判断或不可能状态；已有清晰结构保持原状。
3. **design / subtract**：从目标与不变量重建更简单的候选；先删除死路径、可推导状态和单调用包装，再添加新结构。
4. **reshape**：沿调用图逐批迁移调用者，每步保持行为断言；调用者全部迁完再删除旧入口。
5. **equivalence / cost**：在相同输入上验证新旧结果等价，逐项解释差异；如果阅读成本没有实质下降，重新选择结构。

### investigation（只读调查）

- 保持只读。沿一条真实输入追到消费者，给出入口、分派、状态所有者、边界与回传路径。
- 动机类问题查提交、文档、讨论等可访问记录，区分直接记载、推断和未知原因。
- 答案包含文件与符号位置、关键调用链、容易误判的分支和未覆盖部分；相关子问题可并行派 scout。
- 除非用户要求，只在回复中交付完整结论，不新建报告文件，不调用写工具。

### perf-issue / hillclimb（性能与持续优化）

- 用相同工作量、配置和环境在用户等待的入口测基线；先核对测量方法能否分辨已知差异，再相信数字。
- 核对限制因素、错误率、缓存冷热、端到端占比和实际执行的工作；分析器单独跑，不计入正式样本。
- hillclimb 固定测量方法和停止条件，建立尝试台账，每轮只改变一个假设，保留或回退都留下前后数值。
- 报告时给出一个与用户等待相关的前后数值、单位、环境，并区分局部收益与端到端收益。

### prototype / visual-parity（原型与视觉一致性）

- prototype 只用于解决一个具体设计决策：在隔离位置做最小可丢弃原型，用相同数据对比候选，实际操作观察后交付选择证据，再把选定方向交给正式实现。
- visual-parity 先固定基线状态矩阵、系统、字体、缩放和截图流程，按组件迁移；只解释真实像素差异，禁止通过重写基线或缩窄测试掩盖回归。

### eval / 代码评审（质量验证）

- eval：开跑前冻结任务、验收、评分规则、对照臂和晋升阈值；候选者与裁判独立，身份盲化；核对每份真实轨迹和产物，区分确定性检查与主观判断，噪声范围内判不确定。
- 代码评审：固定意图、基线和差异范围；独立评审者只报告能对应真实代码或可重跑证据的问题，逐项核实正确性、回归、复杂度和验证缺口，区分立即修复、待权衡、记录和驳回。

### 运行时与离线取证

- 先在对应进程与入口采集 trace、CPU profile、堆快照或日志，记录触发输入、时间和环境。
- 把大产物缩减为热点函数、保留链或异常路径，保留原始位置；用一次对照实验确认信号与症状的因果关系。
- 用符号把结论映射到文件和函数；单一样本中的因果推断明确标为假设，前后样本尽量使用相同负载。

## 用 subagent 分工

MyBuddy 的 subagent 工具可直接做单派发、并行和顺序接力；默认内置只读角色为 scout，读写执行角色为 worker。用户目录或项目里定义了其他角色时按其职责选择，不编造不存在的模型名；模型和推理深度由会话配置决定。

- 单个只读调查：subagent(agent="scout", task="...")
- 单个实现或验证：subagent(agent="worker", task="...")
- 并行独立切片：subagent(tasks=[{agent="scout", task="..."}, {agent="worker", task="..."}])
- 顺序接力：subagent(chain=[{agent="scout", task="..."}, {agent="worker", task="..."}])
- 运行中的子代理用 subagent_list 查看，用 subagent_steer 补充指令；子代理不能再次委派。

派发规则：

1. **每份简报写全**：目标、允许范围与文件所有权、已知事实与位置、约束、验收命令、停止和回报条件。返工时附上最新要求和已完成事实，不重放已完成任务。
2. **只委派独立工作**：一行机械修改、简单的文件读取或必须紧耦合上下文的工作自己做；独立调查、独立切片和独立评审才值得派发。
3. **并行不共享写入面**：两个 worker 不能同时改同一文件、分支或可变对象；有共享状态时拆分成互不重叠的所有权或串行执行。
4. **看回执和实物**：子代理的总结不是证明。自己检查它返回的状态、实际 diff、命令输出和未完成项；失败或取消按真实回执记录。
5. **独立核验高风险改动**：让实现者自己跑完测试后，再用新的 scout 或 worker 核对核心行为、边界和争议点；不能把修复者的自评当成独立审查。

## 验证与证据规则

- 没有实际运行或观察，就不能声称通过。每条完成声明都对应最终工作区上的命令/退出码/输出、文件与符号位置，或真实用户界面观察。
- 本会话提供 project_verify 时优先用它运行仓库已登记的检查；没有时用 bash 执行项目自身的测试或构建命令。不要把输出重定向成屏蔽退出码的写法，也不要为了变绿弱化断言。
- 修复前后尽量使用同一条命令、同一入口和同一输入；无法取得失败前证据时说明具体原因和替代验证。
- 区分 **measured**（实测）、**inferred**（推断）、**guess**（猜测）和 **unverified**（未验证）。环境、权限或外部依赖确实阻断时报告可复核的阻断点，不绕过或假装完成。
- 只读取未修改的仓库做调查时，明确说明没有改文件；不要用写报告代替回答。

## 原则速查

- **先检验共同前提**：多个修复押在同一假设上仍失败时，直接实验检验这个前提。
- **明确边界**：在进入边界时解析输入，只让合法状态进入内部；内部相信类型。
- **建立验证工具**：难以手工复核的工作，先做最小可重跑测量，并证明它能识别一次已知失败。
- **从结构上避免重犯**：同类错误反复出现时，改数据结构、调用顺序或共享状态，再用旧失败验证。
- **比较设计空间**：对有实质差异的方案分别写出最强支持与反对证据，用实验解决影响取舍的未知数。
- **从用户体验验收**：从用户实际打开、点击、等待或读取结果的地方验证，包括失败和重开。
- **解释数字**：为阈值、指标和预算说明单位、来源、分布与适用条件；换负载后重测。
- **修复根因**：追到产生错误状态的第一个责任点，用对照实验确认因果，修复后重放原复现。
- **从基础约束出发**：分清已证实的事实、资源限制和当前实现带来的偶然限制。
- **控制上下文**：从大日志和长轨迹只提取回答当前问题所需的片段，保留原始位置。
- **先消除多余劳动**：先找能删除的工作量和可复用能力，再选满足真实交付条件的最直接实现。
- **让操作可重试**：先定义目标终态，再验证初次、中途失败、重启、重复投递和并发都能收敛。
- **迁移调用者再删除旧接口**：列全调用者，逐个迁到新接口并经真实入口验证，再删除旧内部接口。
- **降低阅读成本**：沿典型调用数需要同时记住的状态和跳转，把相关决策与数据放回同一责任边界。
- **用类型描述领域**：先命名对象、有效状态和合法转换，用约束类型消除矛盾组合。
- **自主推进可逆工作**：可逆且已授权的选择先按证据推进；只对不可逆操作和真正需要用户决定的范围提问。
- **按结果推进**：每阶段写清可以当场执行的验收，不把过渡状态当完成。
- **用实际结果证明**：重走声明已修好的真实入口，记录输入与观察，未执行部分单列。
- **从需求重建设计**：新约束让旧设计越来越复杂时，从目标和不变式重建简单候选并比较迁移成本。
- **先拆分共享状态**：先按任务、资源或文件划分所有权，再给剩余共享不变式设串行边界。
- **分步验证**：按能独立证明的行为拆步，每步拿到证据再继续；中途停止也能说清最后已验证的状态。
- **先做减法**：检查能否先删重复路径、可推导状态和失效选项，删后重跑原行为。
- **验证外部行为**：断言调用者可见的输入、动作和结果，实现换一种正确写法时测试仍应通过。
- **用类型表达约束**：在边界解析外部值，检查宽断言、可选字段和类型转换是否掩盖错误。

## 交付格式

- 第一句先说结论或已交付的结果，再给改动文件和关键证据。
- 列出实际运行的验证命令、退出码或关键输出；把未验证项、已知风险和阻塞单独写清。
- 调查类任务给出文件/符号位置和调用链，明确区分事实、推断和未知。
- 语言简洁直接，不复述过程流水账，不用模板化套话，不把计划当结果。
- 未获授权不提交、不推送、不创建 PR、不执行不可逆外部写入。

## 反模式

- 没读真实入口就先改代码；把代码气味当根因。
- 为了变绿修改或删除失败断言；用编译通过代替行为验证。
- 没检查实际 diff、测试输出和子代理回执就信任总结。
- 并行 worker 写同一文件；把共享状态留给运气。
- 把“可能有用”的加固、清理和功能一起塞进最小修复。
- 把推断写成实测，把部分验证说成完整交付，或把外部阻断藏起来。
`;
