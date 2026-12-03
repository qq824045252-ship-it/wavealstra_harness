# Dots 待办（收件箱）功能规划

> 目标：Dots 现在能「看任务」，但看不了「待办」。把**错过的提醒**（新邮件、日程、RSS 摘要、需要你拍板的任务）沉淀成一条条有状态的待办，用一个**邮箱形状**的收件箱承接；新内容到达时用一次「投递」动画告诉用户。

状态：规划（未开工）。范围：桌面端 `src/renderer` + 主进程 + Rust Core。

配套可交互原型：`docs/plans/dots-todo-inbox-prototype.html`（投递动画、暗色、减少动效、设计要点都在里面）。

**实施进度**：M1（数据 + 只读收件箱 + 已读 + 角标）、M2 的动作子集（完成 / 归档 / 稍后 / 标记进行中）、M3（邮箱插画与投递动画）已落地，见第 10 节。M4（对话内工具）、M5（认领与跟催卡片）未开始。

---

## 0. 结论摘要

| 决策 | 选择 | 理由 |
| --- | --- | --- |
| 待办放在哪 | 新增独立页「待办」+ Rail 模块（邮箱图标） | 任务看板管「执行」，待办管「还没处理」，两个心智 |
| 入口位置 | 紧挨「任务看板」的旁边（Rail 第 2 个模块） | 两个视图同属「我手上的事」，切换成本最低 |
| 数据怎么存 | 新表 `dots_todos`，独立于 `project_todos` | `project_todos.project_id NOT NULL`，塞不进项目外的个人待办 |
| 捕获在哪做 | 通知写入事务内（Rust `notification_data::insert`） | 一个事务里「有通知必有待办」，关窗、崩溃、错过对话都不丢 |
| 默认收什么 | 跟随「常驻能力」：已开启的 Google / RSS / Dream 全部默认进待办 | 不再单独维护一套来源开关，常驻能力改了待办自动跟上 |
| Dots 认领谁 | 只认领**自己推送的**（`reminder` / `digest`），且**已读即停** | 避免 Dots 反复提醒；用户已读=接管，Dots 不再插手 |
| 合并与幂等 | 拆成两列：`source_id`（单条幂等）+ `merge_key`（同类聚合，局部唯一只锁活跃态） | 只靠 `source_id` 合并永远命中不了；全局唯一又会挡住归档后的新邮件 |
| 开关怎么传进 Core | 设置写入 `core_dots_control_config`，Core 通知事务内直接读 | 捕获在 Rust 事务里，读不到宿主内存里的开关就会「关了还写」 |
| 跟催节奏 | **可设置**：关闭 / 一次 / 每天，间隔 12/24/48h；默认「一次 · 24h」 | 补不补喊、喊几次由用户定；已读即停是铁律，不受此项影响 |
| 对话里能不能管 | 能：Dots 加 7 个待办 action（查/记/改/完成/稍后/归档），跟催消息带快捷按钮 | 用户大部分时间在对话里，只能在页面上管的待办等于半成品 |
| 转任务带什么 | 一份 ≤1500 字的 `buildTodoBrief`（标题/正文/合并摘要/链接/回链） | 只带标题会让 Dots 重新猜一遍，带全文又会把任务上下文撑爆 |
| 通知中心怎么办 | 保留，不改职责 | 通知是**事件流**（发生了什么），待办是**动作清单**（要我做什么） |
| 邮箱形态 | 页头实体邮箱插画 + 信件列表 + 投递动画 | 用户提出的视觉隐喻，也天然解释「收件 / 归档」 |
| 动画实现 | 纯 CSS/WAAPI，不引动画库 | 仓库零动画依赖，动效 token 只有 120/160/200ms 三档 |

---

## 1. 现状与问题

### 1.1 已经有的

- **任务查看**：`TaskBoardPage`（四泳道看板）+ Dots 聊天内 `DotsActivity` 的「所有任务」popover，展示的是**已交办出去的执行单元**。
- **提醒**：`DotsGoogleMonitor` 盯 Gmail / Calendar，`DotsDiscovery` 盯 RSS / Dream，命中后写 `notifications`，再由 `DotsProactiveDelivery` 排队投递进 Dots 对话（`dots_proactive_delivery`：`queued → delivered → archived`）。
  - 新邮件提醒长这样：`Dots · 个人邮箱 / 收件箱有 3 封新邮件。`（`DotsGoogleMonitor.ts:183-187`），去重键 `dots-google:<account>:<sha256>:gmail:<historyId>`。
- **通知中心**：`NotificationsPage` 能按类型筛、标已读、清空；未读计数 = `dismissed_at IS NULL AND read_at IS NULL`。

### 1.2 缺口

1. **错过即丢失**。提醒进的是对话条目；用户没开 Dots，就只剩一条未读通知。通知中心是「读一下就过去」的流水，不承载「这件事还要做」。
2. **没有「不属于项目」的待办容器**。`project_todos` 强制 `project_id`（`app_schema.sql:226-239`），全库没有个人待办表。
3. **提醒和对话没有回链**。`notification.id ↔ dots_proactive_delivery.message_id` 互不相存，从一条提醒跳不回原消息。
4. **恢复窗口只有 24h**。主动投递只捞 24h 内未读的 dots 通知（`DotsProactiveDelivery.ts:152-166`），更早的漏提醒不会补齐。
5. **提醒偏好耦合**。`reminder.due` 复用 `automationCompleted` 开关（`shared/notification.ts:156`），Dots 提醒和自动化提醒拆不开。

一句话：**现在的提醒是一次性的「喊一声」，缺一个「喊完还在那儿」的地方。**

---

## 2. 设计原则与边界

1. **待办是动作，通知是事件。** 通知可以「全部已读」一秒钟清空；待办必须被处理（完成 / 归档 / 转任务）。两者状态互不覆盖。
2. **待办不是任务。** 待办没有执行者、没有运行态；「转为任务」交给现有任务系统后，待办只留回链。
3. **捕获宁可少，不可吵。** 只收「需要你动手」的类型，同类摘要合并成一封信；限流只作用于摘要（每订阅每天 10 条），任务与手记永不被挤掉。
4. **不新增第二套业务实现。** 捕获、状态流转都进 Core 事务；宿主只读，fixture 用内存适配器，不做同步/异步双轨。
5. **邮箱隐喻要能解释状态**：收件箱 = 未处理；已归档 = 完成/忽略；小旗 = 逾期或重要；未读点 = 你还没打开过。
6. **认领有主，已读即停。** Dots 只跟进它自己推送的待办（`reminder` / `digest`）；用户点开/点已读之后，这条待办归用户，Dots 不再提醒、不再催办，哪怕它还没被处理。

---

## 3. 领域模型

### 3.1 表：`dots_todos`（Core schema，幂等 additive，不升 `CURRENT_DATABASE_SCHEMA_VERSION`）

```sql
CREATE TABLE IF NOT EXISTS dots_todos (
  id              TEXT PRIMARY KEY,
  title           TEXT NOT NULL,
  body            TEXT,
  source_kind     TEXT NOT NULL CHECK (source_kind IN ('reminder','digest','task','manual')),
  source_id       TEXT,              -- 通知 dedupe_key：单条幂等，永不复用
  merge_key       TEXT,              -- 同类聚合键：gmail:<account> / rss:<feed> / dream
  source_ref      TEXT,              -- notification.id（回链原事件）
  status          TEXT NOT NULL DEFAULT 'inbox'
                  CHECK (status IN ('inbox','doing','done','archived')),
  priority        TEXT,              -- 'high' | NULL
  due_at          INTEGER,
  snoozed_until   INTEGER,
  read_at         INTEGER,           -- 用户点开/点已读；非空 = Dots 停止跟进
  claimed_at      INTEGER,           -- Dots 最近一次认领（仅 reminder/digest）
  last_reminded_at INTEGER,          -- 最近一次跟进提醒，防重复催办
  follow_up_count INTEGER NOT NULL DEFAULT 0,  -- 已跟催次数（设置里可限次）
  merged_count    INTEGER NOT NULL DEFAULT 1,
  task_id         TEXT,              -- 转为任务后回链
  project_todo_id TEXT,              -- 提升为项目计划后回链
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  done_at         INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS dots_todos_source
  ON dots_todos(source_id) WHERE source_id IS NOT NULL;
-- 合并只发生在「活跃态」：一旦完成/归档，merge_key 释放，下一封新邮件干净生成新卡
CREATE UNIQUE INDEX IF NOT EXISTS dots_todos_active_merge
  ON dots_todos(merge_key) WHERE merge_key IS NOT NULL AND status IN ('inbox','doing');
CREATE INDEX IF NOT EXISTS dots_todos_board
  ON dots_todos(status, coalesce(snoozed_until,0), created_at DESC);
```

同步点（缺一不可）：
- `native/runtime-audit/src/app_schema.sql`（新增表）
- `src/main/db/AppDatabase.ts` 的 `migrate()` 与 `ensureCurrentCoreSchema()` 两处建表序列
- Rust 侧新域 `todo_inbox_data.rs`（读）+ `todo_inbox_write.rs`（写），并在 `main.rs` 的 Request 分发处各挂一支

> 关于 TS 侧双写：`ensureCurrentCoreSchema()` 目前是 **SQLite 夹具/测试**的建表来源（`AppDatabase.ts:468` 注释写得很清楚），M1 仍要同步，否则 `test:*` 的 fixture 跑不起来。这属于过渡债，等夹具全面转内存适配器后再删，本轮不新增第三种建表来源。

### 3.2 状态机

```
                 capture
                   │
                   ▼
   ┌──────────► inbox ◄────────── snooze 到期
   │              │  │
   │   打开/开始  │  │ 忽略
   │              ▼  ▼
   │            doing  archived（终态）
   │              │
   │   完成        │ 转为任务（task_id 非空，仍 doing）
   └──────────────┴──► done（终态）
```

- `read_at` 与 `status` 正交：未读点只影响「新」的视觉，不影响「未处理」计数；但它**是 Dots 认领的开关**（见 3.5）。
- 归档可撤销（30 天内「撤销」），完成不撤销但可重新开一封。
- 逾期（`due_at < now` 且未完成）→ 小旗 + 置顶，不新增状态。

### 3.3 捕获规则（白名单，写在 `src/shared/todo-domain.ts`，UI 与 Core 共用）

默认来源 = **常驻能力里已开启的项**（Google 的 Gmail / 日历、RSS、Dream、文件订阅）。不单独维护一套来源开关：常驻能力关掉哪项，待办就不再从那项收；新开一项也不用再改待办设置。

| 通知类型 | source_id | 是否入待办 | source_kind |
| --- | --- | --- | --- |
| `reminder.due` | `dots-google` / `dots-timer` | 是 | `reminder` |
| `automation.completed` | `dots-discovery`（RSS/Dream 摘要） | 是 | `digest` |
| `task.action_required` | 任意 | 是 | `task` |
| `reminder.due` / 其它 | `dots-watch:*` / `dots-checkpoint:*` | 是 | `reminder` |
| `task.completed` / `task.failed` | 任意 | 否 | — |
| `automation.completed/failed` | 非 dots | 否 | — |
| `runtime.failed` | 任意 | 否 | — |

#### 合并键（`merge_key`）

| 来源 | merge_key | 效果 |
| --- | --- | --- |
| Gmail | `gmail:<account>` | 同一邮箱的连续新邮件折叠成一封「处理 N 封新邮件」 |
| RSS / Dream | `rss:<feedId>` / `dream` | 同一订阅当天折叠成一封摘要 |
| 日历 | 空 | 每条日程各自成条，不折叠（时间不同，不能合并） |
| 任务 / 手动 | 空 | 各是一条 |

捕获算法（在 Core 事务内）：

```
1. 若 source_id 已存在          → 直接 no-op（同一条通知重放也幂等）
2. 若 merge_key 命中活跃态待办  → merged_count += 1，updated_at = now，
                                  source_ref = 最新 notification.id，
                                  正文由本次通知摘要替换
3. 否则                          → INSERT 新待办（status='inbox'）
```

活跃态 = `inbox` / `doing`；完成或归档后局部唯一索引释放，下一封新邮件会生成**新卡**，不会复活旧卡。

合并时的三个字段（写死，别在实现时临场发挥）：

| 字段 | 规则 | 理由 |
| --- | --- | --- |
| `source_ref` | 覆盖为最新 `notification.id` | 否则「打开原位置」跳回最早那条旧通知 |
| `read_at`（未 snooze） | 重置为 `NULL` | 有新内容进来，未读点和小旗要重新亮，用户才知道「这封又厚了」 |
| `snoozed_until` | 保持原值不动 | 用户说了「稍后」，合并只更新内容，不打断；到期浮出时再按设置跟进 |

`follow_up_count` 合并时**不重置**：一张卡一生只给一次跟进（`once` 模式），避免每来一封新邮件就把配额洗白、变成变相催办。

#### 条数上限

只约束 `digest`（每个订阅每天最多 10 条）；`reminder` 靠 `merge_key` 自然折叠；`task` 与 `manual` **永不限流**——需要你拍板的事不能被 RSS 挤掉。

- 手动记录（页头「投递一封…」）→ `source_kind='manual'`，`source_id = manual:<uuid>`，`merge_key` 为空。
- 正文：通知的 `title + body` 原样入库（事件原文）；列表上的动作文案由渲染层按 `source_kind` 生成（见 4.2），改文案不用动 Rust。

### 3.4 捕获落点

- **Core（唯一写路径）**：`notification_data.rs::apply()` 已经在一个 `Immediate` 事务里（`:291-320`）。目前 `insert()` 只返回 `accepted`（`inserted || 仅桌面`），需要让它额外把 `inserted` 带出来；只有 `inserted == true` 才调用 `todo_inbox::capture(&tx, &record)`。同一 dedupe_key 被 `ON CONFLICT DO NOTHING` 吃掉时 `inserted == false`，不捕获；`source_id` 唯一索引再兜一层。
- **开关与策略**：捕获前先读 `core_dots_control_config`（已存在，`app_schema.sql:3446`）里的 `todo_inbox` JSON：`{enabled, followUp, followUpHours}`。宿主在设置保存时写这份配置，Core 在**同一个事务内**读，避免「宿主关了、Core 还在写」的漂移；读不到就按默认（`enabled=true, once, 24h`）。
- **宿主**：只读 + 状态变更走 `Request::TodoInbox{...}`；UI 未读数来自 Core 的 `todoInboxData({kind:"count"})`，不读通知表推算。

### 3.5 认领规则（Dots 侧）

```
可认领 = source_kind ∈ {reminder, digest}      ← 只认自己推送的
       且 read_at IS NULL                       ← 用户没点开/没点已读
       且 status = 'inbox'
       且 (snoozed_until IS NULL OR snoozed_until <= now)  ← 用户说「稍后」就别提前催
       且 followUp ≠ 'off'                      ← 设置里关掉就一次都不补
       且 now - COALESCE(last_reminded_at, claimed_at, created_at) ≥ followUpHours * 3600000
       且 follow_up_count < maxFollowUps        ← once=1，daily=不限（仍受间隔约束）
```

> SQLite 的 `max(NULL, NULL)` 返回 `NULL`，直接写成 `max(claimed_at, last_reminded_at)` 会让**从没被催过的新待办永远不满足条件**——所以一律用 `COALESCE` 兜到 `created_at`，单位为毫秒。

- **已读即停**：用户点开详情或点「已读」，写 `read_at`；此后 Dots 不再投递任何跟进消息，待办仍留在收件箱等用户处理。这是铁律，任何跟催设置都不能越过它。唯一例外是 3.3 的合并：新内容进来会重置 `read_at`，那属于「用户读的是旧内容」；但 `follow_up_count` 不重置，所以不会变成每封邮件催一次。
- **跟催节奏可设置**（默认「一次 · 24h」）：

  | 设置项 | 取值 | 默认 |
  | --- | --- | --- |
  | `followUp` | `off` / `once` / `daily` | `once` |
  | `followUpHours` | 12 / 24 / 48 | 24 |

  位置在「设置 → Dots → 常驻能力 → 待办」，和总开关「提醒进待办」放在一起；Dots 自己的定时跟进（`followupMode`）是另一回事，不复用。
- **计数**：`dots_todos` 加 `follow_up_count INTEGER NOT NULL DEFAULT 0`，投递成功 +1；重启后靠它和 `last_reminded_at` 一起判定，不依赖内存。
- **稍后 ≠ 已读**：点「明天再说」只写 `snoozed_until`，不写 `read_at`；snoozed 期间不认领，到期后若仍未读，按设置最多跟进一次。想彻底静音就点开读掉。
- **只认领自己推送的**：`manual`（用户手记）和 `task`（任务需要拍板）永不主动催办——那不是 Dots 发起的，Dots 没有资格替你决定优先级。
- **幂等**：跟进消息沿用通知 dedupe 思路，键 `todo:followup:<todoId>`；`last_reminded_at` 再兜一层，重放/重启都不会二次催。
- **实现落点**：Dots 的常驻周期里加一个只读查询（Core `todoInboxData({kind:"claimable", policy})`，policy 由宿主从设置读出），命中后经现有 `DotsProactiveDelivery` 投递一条「你还有 1 件自己推送的待办没看」；投递成功在 Core 事务里 `claimed_at = now, last_reminded_at = now, follow_up_count += 1`（会按最新设置二次校验）。M5 做。

---

## 4. 界面设计

### 4.1 入口

- **入口在 Dots 里**：Dots 聊天头部「所有任务」图标旁边，`<DotsTodoInbox />` 紧挨 `<DotsAllTasks />`（`ChatView.tsx`）。信封图标 `IconMail` + 未处理数字角标（accent 胶囊，和 `.dots-activity-badge` 同款）。
- **承载是弹层，不是独立页**：`popover="auto"`，复用 `.dots-all-tasks` 的弹层外壳（`position-area` 定位、焦点环、`.dots-all-tasks-more` 按钮色）。
- **邮箱本体也在这里**：面板头部是 `Mailbox` 插画（紧凑 44×38），新条目到达时信封落进投递口；节奏设置在面板内展开，不跳设置页。
- 独立页 `TodoInboxPage` / `page === "todo"` 路由**已删除**（曾提交在 `ffbd1bfd`，需要时可从 git 取回）。主导航不再有「待办」模块。

### 4.2 布局

```
┌ rail ┬ 左列 200px ─┬ 内容（max 1080，gutter clamp 16-32）──────────────┐
│      │ 收件箱   5  │  ┌ 邮箱插画 ──────────────┐  ┌ 详情（点击后）┐ │
│ 任务 │ 今天     2  │  │  箱体 / 投递口 / 小旗   │  │ 标题           │ │
│ 待办 │ 已归档  37  │  └────────────────────────┘  │ 正文 / 原始链接 │ │
│ ...  │ ─────────  │  投递一封：[随手记一条…     ]  │ 回链「打开对话」│ │
│      │ 个人邮箱  3  │  ── 信件列表（按到达倒序）──  │ 完成/转任务/稍后│ │
│      │ 公司邮箱  1  │  ✉ 个人邮箱 3 封新邮件  09:41 │                │ │
│      │ RSS       2  │  ✉ 日程 10:00 评审      09:12 │                │ │
└──────┴─────────────┴───────────────────────────────┴────────────────┘
```

- 每封信（卡片 9–12px 圆角、`--shadow-sm`）：左侧来源色条 + 标题（2 行截断）+ 一行元信息（来源 · 时间 · 逾期）+ 右侧动作（完成 / 归档）。
- 详情：正文 + 「打开原位置」（回链对话或通知）+ 动作组。
- 空态：大号邮箱插画 + 「投递口空着，有事记一条」+ 主按钮「记一条」/ 次按钮「连接邮箱」。
- 文案区分「事件」和「动作」：列表标题是待办（「处理 3 封新邮件」而不是「收件箱有 3 封新邮件」），详情里才引用原通知原文。**转换放在渲染层**（`formatTodoTitle(todo)` 按 `source_kind` + `merged_count` 出模板），DB 只存事件原文——改文案不用重编 Rust，也不用回填历史数据。

### 4.3 邮箱形态（视觉规格）

- 箱体：拱顶 + 矩形箱身 + 前置投递口 + 右侧小旗 + 立柱；主色 `var(--accent)`（纸色主题 #a44731 / 暗色 #f0a382），口部用 `--surface-active` 做内阴影。
- 尺寸：页头 132×112；Rail/侧栏图标 16（复用 `mail`）；空态 200×170。
- 小旗：有未读时抬起 90°；有逾期时变 `--danger`；全部处理完时落回水平。
- 不用位图，内联 SVG，随主题换色（`currentColor` + 两个 token）。

---

## 5. 对话内互动（Chat ↔ 待办）

> 待办不能只在页面里活着。用户大部分时间在对话里，所以三件事必须在对话里完成：问得到、点得动、转得出去。

### 5.1 Dots 能读能改待办（工具面）

目前 Dots 只有 `dots` 一个动作工具（`find_tasks` / `task` / `delegate`…），没有待办能力。加 7 个 action 挂在同一个工具上，不新开工具：

| action | 参数 | 语义 |
| --- | --- | --- |
| `todos` | `todoFilter`（inbox/today/overdue/done/archived）、`query`、`limit` | 列待办，返回 id / 标题 / 来源 / 到期 / 未读 |
| `todo_get` | `todoId` | 读一条详情（正文截断 2000 字） |
| `todo_create` | `todoTitle`、`todoNote?`、`todoDueAt?` | 记一条（`source_kind='manual'`） |
| `todo_update` | `todoId` + 可选字段 | 改标题 / 正文 / 到期 / 优先级 |
| `todo_complete` / `todo_reopen` | `todoId` | 完成 / 重开 |
| `todo_snooze` | `todoId`、`todoSnoozeUntil` | 稍后 |
| `todo_archive` | `todoId` | 归档（可撤销，不暴露删除） |

权限：`dotsCapabilityOptions` 新增 `todoInbox`（默认开），`dotsOperations` 加 7 条，`configuredActions`（`DotsExtension.ts:101`）同步；单个 action 可在「工具与操作」里关。

**铁律：`todos` / `todo_get` 绝不写 `read_at`。** Dots 为了回答「我还有什么没处理」读一遍收件箱，如果把未读清掉，它就把自己的跟催关掉了。

行为规范（写进 tool description）：

- 「今天还有什么」→ `todos {filter:"today"}`，一行一条，最多 10 条 + 「还有 N 条」。
- 「记一下明天下午三点…」→ `todo_create {dueAt}`，回一句「已记下：…（明天 15:00）」。
- 「把刚才那封邮件标完成」→ 先 `todos` 找最近一条，再 `todo_complete`；**不许猜 id**，找不到就问。
- 待办不是任务：查执行进度继续用 `find_tasks`，别把两者混着说。

### 5.2 跟催消息上的快捷动作

跟催现在只能是一段文本（`DotsProactiveDelivery` → `mybuddy.dots-proactive` 条目 → 投影成 `dotsProactive: true` 的消息）。要让用户不切页就能处理，链路得带一个待办引用：

- `DotsProactiveDelivery.post()` 增加可选 `todo`（id + 展示字段）；
- `dots_proactive_delivery` 加 `todo_id TEXT`，重启恢复时不丢卡片；
- `DurableDotsProactive.entryData` 增加 `todo` 对象，`appendDotsProactive(key, text, todo?, isCurrent)`；
- 投影出的消息带 `dotsTodo?: { id, title, sourceKind, dueAt?, unread }`（`ChatMessage` 加字段，`dotsProactive: true` 保持不变）。

渲染：跟催气泡下方一行按钮 —— **已读 / 稍后 / 转任务 / 打开待办**。

- 已读 → `dotsTodo:read`，按钮变「已读」，Dots 立刻停手（3.5 铁律）。
- 稍后 → 默认明天 09:00（可点开改），卡片显示「明天 09:00 再提醒」。
- 转任务 → 打开确认浮层（见 5.3），确认后创建。
- 打开待办 → `setPage("todo")` 并选中该条（复用 `openDots` 那类 store action）。

幂等：按钮请求带 `todoId + updatedAt`；条目已读 / 已归档 / 已完成时返回 `stale`，卡片显示「这条已经处理过了」并禁用，不报错。

### 5.3 「转为任务」带什么上下文

只带标题等于让 Dots 重新猜一遍。固定一份 brief（`buildTodoBrief`，放 `src/shared/todo-domain.ts`，页面和卡片共用）：

| 字段 | 来源 | 上限 |
| --- | --- | --- |
| 标题 | 渲染层的动作化标题 | 120 字 |
| 来源与到达时间 | `source_kind` + `created_at` | — |
| 事件正文 | `body`（通知原文） | 800 字 |
| 合并摘要 | `merged_count` + 最近 3 条 | 300 字 |
| 链接 | RSS/Dream 摘要里的 URL | 8 条 |
| 回链 | `notification.id` / 消息 id | — |

- 总长 ≤ 1500 字；超了按字段顺序截断，末尾标「（已截断）」。
- 不带整封邮件全文、不把整个收件箱塞进去——任务上下文要的是「这件事」。
- 创建成功写 `task_id`、状态转 `doing`；此后这条待办不参与认领（Dots 不再催一个已经有人在做的事）。
- 默认**不**因为任务完成就自动关待办；提供「完成后自动归档」勾选，默认关。

### 5.4 一条待办在对话里长什么样

- 纯文本回答里提到待办：`[未处理] 处理 4 封新邮件 · 个人邮箱 · 今天 16:45`（沿用 `formatProjectTodoLine` 的写法）。
- 跟催消息：一句结论 + 卡片动作行，不重复念正文。
- 用户一次给了多条：一条一行，超过 10 条折叠成「还有 N 条，打开待办查看」。

---

## 6. 投递动画规格

统一约束：只用 `--motion-fast/ui/panel`（120/160/200ms），缓动 `cubic-bezier(.2,.8,.2,1)` / `ease-out`；不引库；循环类动画必须自带 `prefers-reduced-motion` 关断（全局兜底在 `global.css:20321`）。

| # | 场景 | 元素 | 时序 |
| --- | --- | --- | --- |
| 1 | 页面可见时新到 | 信封 | 0ms 淡入 + scale .96→1（120ms）→ 沿二次曲线落入投递口（200ms，位移 24px + rotate -6°→0）→ 到达瞬间 scale→.6、opacity→0（100ms） |
| 2 | 同上 | 箱体 | 信封入箱帧：投递口内阴影加深 + 箱体 1px 下压回弹（120ms）；小旗 -90°→0°（180ms ease-out） |
| 3 | 同上 | 信件卡 | 信封消失后展开：`height 0→auto`、opacity 0→1、translateY(-6px→0)，200ms；多条 stagger 40ms，最多同时 3 条，其余合并为「还有 N 封」 |
| 4 | 同上 | 角标 | 数字更新 + scale(1) 1.12 1（120ms）；aria-live="polite" 播报「新到 1 条待办：个人邮箱 3 封新邮件」 |
| 5 | 页面不可见 | Rail 图标 | 一次 200ms 环形脉冲 + 角标弹一下；3s 内多次到达合并为一次 |
| 6 | 完成/归档 | 信件卡 | 勾选描边 240ms + 高度折叠 200ms，下方条目 160ms 补位 |
| 7 | 转为任务 | 信件卡 | 向任务看板方向位移 24px + 淡出 200ms，Rail 任务图标闪一次；完成后 toast「已交给 Dots」 |
| 8 | 打开页面 | 列表 | **不重放**历史：只对「本次会话内新到且未读（`read_at` 为空）」的条目播放入场；其余直接渲染 |

降级：`prefers-reduced-motion: reduce` → 全部改为 120ms 不透明度淡入，无位移、无飞入、无脉冲；角标与文案立即更新。

---

## 7. 技术落地方案

### 7.1 改动面（按层）

| 层 | 文件 | 改动 |
| --- | --- | --- |
| 契约 | `src/shared/todo-domain.ts`（新） | DTO、状态枚举、捕获白名单、`DotsTodoSettings`（followUp / followUpHours / enabled）与默认值、`DOTS_TODO_TITLE_MAX_CHARS` |
| 契约 | `src/shared/agent-ipc.ts` | 新 `DotsTodoIpc`（list/count/create/update/remove/read/changed） |
| Core | `app_schema.sql` + `todo_inbox_{data,write}.rs` + `main.rs` 分发 | 表 + 两条唯一索引（`source_id` / 活跃态 `merge_key`）、读写命令、`notification_data.rs` 内捕获（仅在 `inserted` 时） |
| Core | `core_dots_control_config` | 宿主保存设置时写 `todo_inbox` JSON；Core 捕获/认领事务内读同一份，避免开关漂移 |
| Core | `src/main/platform/runtime-audit.ts` | `todoInboxData` / `writeTodoInbox` 两个方法 |
| 主进程 | `src/main/todo/TodoInboxService.ts`（新） | 业务校验、IPC handler 注册（`index.ts` 通知注册附近） |
| preload | `src/preload/index.ts` + `index.d.ts` | `api.dotsTodo.*` 与类型 |
| 渲染 | `types.ts` 加 `"todo"`；`App.tsx` 分支；`DesktopRail.tsx` 模块 | 页面接入 |
| 渲染 | `components/pages/TodoInboxPage.tsx` + `useDotsTodos.ts` + `.css` | 页面、数据 hook（仿 `useTaskBoardPage`） |
| 渲染 | `components/pages/MailboxIllustration.tsx` + `useDeliveryAnimation.ts` | 插画 + 投递动画（可单测的纯函数时间轴） |
| 图标 | `components/common/icons.tsx` | 补 `IconMail` 再导出（`mail` 已存在） |
| 设置 | `src/main/AppSettingsStore.ts` + `src/shared/dots-settings.ts` | 新增 `dotsTodoSettings`（`enabled` / `followUp` / `followUpHours`）并归一化；不复用 Dots 自己的 `followupMode` |
| 设置 UI | `DotsSettingsTab.tsx` + 新 `DotsTodoSettings.tsx` | 放在「常驻能力」分区下的「待办」子页：总开关 + 跟催节奏（关闭/一次/每天）+ 间隔（12/24/48h）；来源跟随常驻能力，不再单列 |
| 对话工具 | `src/shared/dots-settings.ts` | 能力组加 `todoInbox`，`dotsOperations` 加 7 条 action |
| 对话工具 | `src/main/dots/DotsExtension.ts` + `DotsActions.ts` | `configuredActions` 注册；`DotsActionInput.action` 联合类型与 `execute` 分支；参数 `todoId/todoFilter/todoTitle/todoNote/todoDueAt/todoSnoozeUntil` |
| 对话工具 | `src/main/todo/TodoInboxService.ts` | 工具调用复用同一套域方法（不新开旁路） |
| 跟催卡片 | `DurableDotsProactive.ts` + `DotsProactiveDelivery.ts` + `app_schema.sql` | entryData 增 `todo`；`dots_proactive_delivery` 加 `todo_id`；投递携带待办引用 |
| 跟催卡片 | 投影与类型（`DurableHistoryProjection.ts`、`ChatMessage`） | 消息带 `dotsTodo`，`dotsProactive` 语义不变 |
| 跟催卡片 UI | 新 `components/chat/DotsTodoCard.tsx` | 已读 / 稍后 / 转任务 / 打开待办；stale 态禁用 |
| 转任务 | `src/shared/todo-domain.ts` 的 `buildTodoBrief` | 页面与卡片共用同一份上下文拼装 |
| 测试 | `scripts/todo-inbox-test.ts` + `package.json` | 领域 CRUD、捕获幂等、页面 driver |

### 7.2 分阶段

- **M1 数据与只读收件箱**：表 + 两条唯一索引 + `merge_key` 合并 + Core 捕获（读 `core_dots_control_config`）+ 总开关 + IPC + 只读列表 + 已读 + Rail 角标。验收：错过一封新邮件提醒，重启后仍在；同邮箱连续新邮件折叠成一封。
- **M2 动作闭环**：完成 / 归档 / 稍后 / 转任务 / 回链对话与通知 + 撤销。先跑通「收件 → 处理 → 归档」最小闭环（动画只上基础淡入）。
- **M3 邮箱形态与动画**：页头插画、信件列表、空态、完整投递动画、完成折叠与转任务飞出（依赖 M2 的动作接口）、reduced-motion、aria-live。
- **M4 对话内操作**：7 个待办 action 上线（查/记/改/完成/重开/稍后/归档）、`buildTodoBrief`、工具描述与 `todoInbox` 权限。验收：对话里能查「今天还有什么」、能「记一条」、能「把刚才那封标完成」；只读查询不改未读。
- **M5 认领与跟催卡片**：Dots 只认领自己推送的（`reminder`/`digest`）、已读即停、按设置跟催（默认一次 · 24h）；跟催消息带「已读 / 稍后 / 转任务 / 打开待办」；每日一封「今天要处理的」、语音/快捷捕获。

### 7.3 与现有系统的连接

- **转任务**：复用 Dots 委托入口（`openDots` / `delegate` 路径），`text` 用 5.3 的 `buildTodoBrief`；成功后写 `task_id` 并保持 `doing`；任务完成不回写待办（除非该条勾了「自动归档」）。
- **对话工具**：7 个 action 走 `TodoInboxService` 同一套域方法，权限仍由 `dotsOperationEnabled` 逐条控制；`todos`/`todo_get` 只读。
- **跟催消息**：投递时带 `todo_id`，卡片按钮与页面共用 `dotsTodo:*` IPC；已读后两端状态一致。
- **提升为项目待办**：复用 `project_plan_create`，写 `project_todo_id`。
- **通知中心**：给 `NotificationSourceType` 加 `"todo"` 不做；改为详情页提供「打开原位置」，走既有 `notification.activate`。
- **Dots 对话**：待办详情可「回到原对话」——需要在 `dots_proactive_delivery` 补 `notification_id`，或在通知 body 里带 `message_id`。M2 做。

---

## 8. 验收标准

1. 提醒写入后 1s 内待办可查；关闭全部窗口、重启后仍在；同一 `source_id` 不重复（并发写入也只 1 条）。
2. 合并只发生在活跃态：同邮箱连续新邮件折叠成一封（`merged_count` 递增）；完成/归档后下一封生成新卡，不复活旧卡。
3. 关掉总开关后不再新增待办（已有保留）；重新打开立刻恢复，且设置改动下一轮捕获即生效（无需重启）。
4. 配额只作用于 `digest`：同一天 RSS 刷满后，`task.action_required` 与手记仍能进来。
5. `snooze` 期间不被认领；到期后回到收件箱且只回一次；点「稍后」不等于已读。
6. 页面可见时新到 → 完整投递动画；不可见 → 只做 Rail 脉冲；打开页面不重放历史。
7. `prefers-reduced-motion` 下无位移/飞入，信息不丢失；New 项均有 aria-live 播报与文本状态。
8. 动画在 60fps（Chrome DevTools Performance 无长帧），单次投递 ≤ 3 个并行。
9. 转为任务后台账一致：任务看板出现该任务，待办显示回链，双向可跳。
10. 已读即停：点开/点已读后 Dots 不再跟进；跟催次数与间隔严格按设置执行（关掉=一次都不补），改完设置下一轮生效、无需重启；重启、重放都不重复；手动记录与任务来源永不主动催办。
11. 对话工具：`todos` / `todo_get` 不改变未读状态；`todo_create` 后 1s 内出现在收件箱；`todo_complete` / `todo_snooze` 与页面操作结果一致，回答里有一行回执。
12. 跟催卡片：已读 / 稍后 / 转任务 / 打开待办四个按钮都生效；条目已处理时返回 stale 并禁用，不抛错；重启后卡片仍在。
13. 转任务 brief 含正文、合并摘要与链接且 ≤1500 字；创建后 `task_id` 回链，双向可跳。
14. 通知中心、项目计划、任务看板的行为零回归；`pnpm run typecheck` + `test:dots-*` + `test:all` 绿。

---

## 9. 风险与待决

- **噪音**：默认跟随常驻能力，RSS 每天多条 → 同源合并 + 每日上限（只限 `digest`）；要静音就在常驻能力里关那一项。
- **心智重叠**：用户可能问「这和通知中心有什么区别」→ 用文案统一：通知中心=日志，待办=清单；通知可清空，待办必须处理。
- **Rust 改动成本**：新增一个域 + 表 + 读写命令，是本方案最重的一块；M1 先把捕获和只读跑通，再谈动作。
- **建表双写债**：TS 的 `ensureCurrentCoreSchema()` 仍要同步，否则 fixture 测试起不来；等夹具全转内存适配器后再删，本轮只保留这一处镜像，不引第三份 schema。
- **重复提醒的兜底**：认领规则 + 跟催设置一起兜底——关掉就一次不补，开着也不会越过「已读即停」；如果用户已读后想重新让 Dots 跟进，需要显式「标记未读」（v1 不做，留作后续）。
- **工具权限面变大**：Dots 从「只读+委托」变成「能改你的待办」。靠三点收敛：`todoInbox` 能整组关、写操作要引用原话（和 `defer`/`delegate` 同一套 `assignmentQuote` 思路）、删除只给 archive。
- **卡片与页面竞态**：同一待办可能在两个窗口被同时点。按钮请求带 `updatedAt`，Core 用 `WHERE updated_at=?` 的乐观锁，失败即 stale，界面提示「已经处理过」。
- **brief 泄密/过大**：任务上下文会带邮件正文。只截 800 字、不进日志、不上传；用户可在确认浮层看到即将发送的全文。
- **待决**：待办是否跨设备同步（当前单机 SQLite）？
- **待决**：`reminder.due` 偏好拆分成 `dotsTodoEnabled` 后，旧用户默认值（建议默认开，跟随常驻能力）。

---

## 10. 实施记录（M1–M3）

### 已落地

| 层 | 文件 | 说明 |
| --- | --- | --- |
| 契约 | `src/shared/todo-domain.ts` | DTO、状态机常量、`normalizeDotsTodoSettings`、`dotsTodoClaimable` 认领判定、`formatDotsTodoTitle`（动作文案，渲染层）、`buildDotsTodoBrief` |
| Core | `native/runtime-audit/src/dots_todo_data.rs` | `dots_todos` 读（List/Get/Count）+ 写（Create/Update/SetStatus/MarkRead/Snooze/Settings）+ 事务内 `capture` |
| Core | `app_schema.sql`、`main.rs`、`notification_data.rs` | 建表与两条唯一索引；Request 三处登记；`insert()` 暴露 `inserted`，仅新插入时捕获 |
| Core | `remote_control.rs` | 适配 `insert()` 新返回签名 |
| 宿主 | `src/main/todo/TodoInboxService.ts` | Core 与 SQLite 夹具两条适配；乐观锁返回 `stale` |
| 宿主 | `src/main/index.ts`、`runtime-audit.ts`、`AppSettingsStore.ts`、`AppDatabase.ts` | 8 个 IPC 通道；读写桥；`dotsTodoSettings`；夹具建表 |
| 映射 | `src/preload/index.ts`、`index.d.ts`、`src/shared/agent-ipc.ts` | `api.dotsTodo.*` + `DotsTodoIpc` |
| 界面 | `TodoInboxPage.tsx`/`.css`、`dotsTodoPresentation.ts`、`DesktopRail.tsx`、`App.tsx`、`types.ts`、`icons.tsx`、`desktop.css` | 页面、筛选、详情、随手记、提醒节奏面板、Rail 入口与未处理角标、飞入信封动画 |
| 测试 | `scripts/todo-inbox-test.ts`、`scripts/todo-inbox-ui-test.tsx` | 领域 29 项断言；DOM 渲染与动作接线 |

### 与规划的差异

1. **「交给 Dots」是预填而非直接建任务**：闪电按钮会 `openDots()` 并把 `buildDotsTodoBrief` 填进输入框，由用户确认后发出。没有自动写回 `task_id`——渲染层拿不到委托回执，写回会变成猜。等 `delegate` 回执能回到渲染层再补。
2. **跟催设置 UI 在收件箱面板内**（头部时钟按钮展开），没有新增「设置 → Dots → 常驻能力 → 待办」子页；配置本身已落到 `AppSettingsStore.dotsTodoSettings` 并同步进 `core_dots_control_config`，搬进设置页只是换入口。
3. **入口迁移过**：第一版误做成主导航模块，现已改回 Dots 头部「所有任务」旁边（见 4.1）。Core / 捕获 / IPC / 对话工具那一层不受影响。
4. **`source_ref` 回链**已经入库，但详情页还没有「打开原对话」按钮——`source_ref` 存的是通知 id，不是对话消息 id，跳不过去。
5. **跟催只有文本**：M5 按设置补一句「你还有 1 件自己推送的待办没看」，没有做成带「已读/稍后/转任务」按钮的卡片。卡片需要给 `dots_proactive_delivery` 加 `todo_id` 并把引用带进 durable 条目与投影，是独立一轮的活。
   > 已补：`dots_proactive_delivery.todo_json` + durable 条目 `todo` + 投影 `dotsTodo` + `DotsTodoCard`（已读 / 稍后 / 转任务 / 打开待办）。

### 老库兼容（起 dev 时踩到的）

`APP_SCHEMA_SQL` 只在**建库**时执行；版本匹配的老库不会重跑，所以 `CREATE TABLE IF NOT EXISTS` 不会长出新表，更不会给已有表加列。第一次 `pnpm dev` 就因此翻车：`table dots_proactive_delivery has no column named todo_json`，主动投递每 4 秒重试一次。

修法：`db_schema.rs` 的 `materialize_seeds_and_repairs` 里加 `ensure_additive_schema()`——补 `dots_todos` 建表 + 三条索引，并用 `PRAGMA table_info` 守卫的 `ALTER TABLE` 补 `todo_json`。两者都幂等。

### 未开始

- **M5 剩余**：跟催卡片（快捷按钮）、每日汇总、「打开原对话」精确跳转。
- **M2 剩余**：委托回执写回 `task_id`。

### 验证

- `cargo check`：通过（工作区里 `resource_gate` 的删除是既有未完成改动，验证时临时恢复、验完还原）。
- `pnpm run typecheck`：通过。
- `pnpm run test:todo-inbox`：36 项断言通过。
- `pnpm run test:todo-inbox-ui`：DOM 渲染 + 动作接线通过。
- 未做：真实桌面应用的实机点检（需要 `pnpm dev` 与 GUI 会话）。
