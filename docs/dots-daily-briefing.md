# Dots 晨报 / 晚间复盘：板块语义与专注明细

> 面向 `src/main/dots/residents/DailyBriefingResident.ts`、`FocusPulseResident.ts` 与
> `src/main/dots/briefing/BriefingFormats.ts`。本文说明每个板块到底装什么、时间口径是什么。

## 1. 现象

用户收到的晚间复盘：

```
晚间复盘 · 2026/12/10
【紧急待办】
最近 19 封：回复：HGS微量水分析仪41AT-22003处理进度；Re: …；回复：…
4 条待办：Dots · Dream · AI热点新闻、海关取卡、恒逸微量水18套方案完成
【今日专注】
other 461 分钟、communication 28 分钟
```

两个质疑都成立：

1. **「紧急待办」没有任何时间语义**：它只是「最近 N 封邮件 + 全部未完成待办」的拼盘，
   邮件来自哪一天、待办是否到期都没说；旧邮件因此冒充紧急。
2. **「今日专注」只有内部枚举**：`other` / `communication` 是代码里的分类键，
   461 分钟具体花在什么应用上，用户看不到。

## 2. 归因

| 现象 | 代码事实 |
| --- | --- |
| 邮箱挂在「紧急待办」下 | `sectionTitle.todos = "紧急待办"`；`imap` 源的 `section` 就是 `todos` |
| 邮件没有时间窗 | 源里写的是 `dotsMailList({ limit: 10 })`，按列表倒序取最近 N 封，不判断「今天」 |
| 待办不分到期 | 源里是 `listAsync({ statuses: ["inbox","doing"] })`，全部未完成待办，含几个月前的 |
| 专注只有分类 | 简报只读 `categories` 的前两项，输出 `${category} ${minutes} 分钟` |
| 分类不可读 | `other` / `communication` 直接进正文，没有中文名 |
| 「今日」按 UTC 切 | `dayKey` 用 `toISOString().slice(0,10)`，凌晨 0–8 点的时长算到前一天 |
| 采样与计时脱钩 | 采样定时器写死 30 秒，而每轮记账用的是设置里的 `sampleSeconds`；改成 60 秒就翻倍 |

## 3. 新语义：标题必须和内容对得上

| 板块 | 标题 | 只装什么 | 时间口径 |
| --- | --- | --- | --- |
| `schedule` | 今日日程 | 天气、到期台账 | 今天 / 未来 30 天 |
| `todos` | **紧急待办** | 今天结束前到期（含已逾期）的待办 + 最近 24 小时等你回复的邮件 | 待办按 `dueAt <= 今天 23:59`；邮件按收到时间倒序 |
| `mail` | **邮箱** | 最近 24 小时收到的邮件 + 未回音事项 | 按主题线程合并，同主题 N 封只占一行 |
| `engineering` | 工程与监控 | GitHub 动态 | 本轮增量 |
| `feeds` | 信息流精华 | RSS / 视频播客 | 本轮增量 |
| `focus` | 今日专注 | 总时长 + 分类 + 主要应用 | 本地日期当天 |

「紧急待办」的补充规则：

- 一条到期一行：`- 标题（逾期 N 天 / 今天到期 / 今天 HH:MM 到期）— 正文摘要`。
  只写标题的话，用户知道「有事」却不知道「是什么事」，还得逐条点开；摘要来自待办正文
  （`dotsTodoExcerpt`，最长 60 字）。
- 最多列 4 条，剩下的报一句「还有 N 条没列出」——简报不是清单。
- 没排期的不是紧急，但也不只报个数字：列出前三条标题（`另有 3 条没排期：A、B、C 等 4 条`）。
  一条到期都没有时，第一行照实写「今天没有到期或逾期的待办」，后面仍然列出没排期的标题。

### 3.1 待回复邮件（`includeMailActions`，默认开）

一封邮件要进「紧急待办」，必须**同时**满足：

1. 在收件箱、**未读**、最近 24 小时内收到；
2. `To` 里直接是本人（只被抄送不算欠我一句）；
3. 不是自己发的、不是 `no-reply`/通知机器人；
4. 主题或摘要里有**明确请求词**：
   - 中文：请回复 / 盼复 / 请确认 / 待确认 / 请审批 / 请提供 / 请报价 / 请核对 / 能否 / 可以吗 / 麻烦您 / 需要您 …
   - 英文：please reply|confirm|review|approve / let me know / action required / rsvp / could you / can you …
5. 我还没回过：发件箱里没有晚于收到时间、`In-Reply-To/References` 指向这封的邮件，
   也没有同主题回到原发件人的邮件。

不算：验证码、账单发票、物流快递、订单退款、营销/订阅/周刊、会议或日程邀请、退信、自动回复。
判断不了的一律不报——宁可漏，不往「紧急」里塞。

**与「邮箱」节去重**：已经进了「等你回复」的邮件不再在【邮箱】里重复列出，只补一句
`另有 2 封等你回复，见紧急待办`。开关在 设置 → 晨报与复盘 → 「把最近 24 小时待回复的邮件算进紧急待办」。

## 4. 输出样例（同一个人的同一天）

```
晚间复盘 · 2026/12/10
【紧急待办】
2 条到期：
- 海关取卡（逾期 3 天）— 到海关取卡，一周内
- 恒逸微量水18套方案完成（今天到期）
另有 2 条没排期：下季度预算、Dots · Dream · AI热点新闻
2 封邮件等你回复：
09:21 张工：回复：HGS微量水分析仪41AT-22003处理进度（请确认）
10:05 王工：图纸确认（请回复）
【邮箱】
最近 24 小时 3 封（未读 0）
昨天 22:30 李工：海关取卡通知
另有 2 封等你回复，见紧急待办
1 条没回音：你好，校友
【今日专注】
今天 8 小时 9 分（截至 21:30）
分类：其他 7 小时 41 分、沟通 28 分
主要应用：CrownCAD 7 小时 20 分、微信 28 分
```

## 5. 专注：分类与口径

分类（`FocusCategory` → 中文名）：

| 键 | 名称 | 命中示例 |
| --- | --- | --- |
| `coding` | 编码 | Code、Cursor、Visual Studio、JetBrains、终端 |
| `design` | 设计 | CrownCAD、SolidWorks、AutoCAD、Fusion、Blender、PS |
| `office` | 文档 | Excel、Word、WPS、OneNote、Acrobat、Notion |
| `meeting` | 会议 | Teams、Zoom、腾讯会议、Webex |
| `communication` | 沟通 | 微信、企业微信、Slack、飞书、钉钉、Outlook |
| `browsing` | 浏览 | Chrome、Edge、Firefox |
| `other` | 其他 | 认不出的应用（简报里会列应用名） |

三条口径：

1. **先进程名、后标题**：Chrome 里开着「Visual Studio Code - GitHub」不算编码。
2. **本地日期分桶**：`YYYY-MM-DD` 取本地时间，凌晨的时长不再算到前一天。
3. **采样间隔唯一**：定时器按 `sampleSeconds` 排下一轮，同时每轮记 `sampleSeconds` 秒，不双算不漏算。

「其他」占大头时，简报会列出具体应用（`主要应用：CrownCAD …`），用户可以据此判断是该补充分类还是该忽略。

## 6. 实现位置

- 格式化：`src/main/dots/briefing/BriefingFormats.ts`（`formatUrgentTodos` / `formatMailBriefing` / `formatFocusBriefing`）
- 「待回复」判据：`src/main/dots/briefing/MailActions.ts`（`findActionableMails`，纯函数）
- 板块与版式：`src/main/dots/residents/DailyBriefingResident.ts`（新增 `mail` 节）
- 专注：`src/main/dots/residents/FocusPulseResident.ts`（分类、本地日期、`read()` 明细）
- 接线：`src/main/index.ts` 的 `briefingSources`

## 7. 验收

```
pnpm test:dots-briefing-formats      # 板块格式：到期、24 小时窗口、线程合并、时长格式
pnpm test:dots-mail-actions          # 待回复判据：未读/To/请求词/噪声/已回复
pnpm test:dots-resident-focus-pulse  # 分类、本地日期、空闲暂停、读取明细
pnpm test:dots-resident-briefing     # 版式顺序、空源省略、单源超时
pnpm typecheck
pnpm lint:invariants
```

## 8. 非目标

- 不判断一封邮件「是否需要回复」——邮箱只按时间与未读呈现。
- 不把专注统计变成考勤：只报时长与应用，不做效率评分。
- 不改历史数据：本地日期切换后，旧 UTC 桶仍留在库里，只影响切换当天。
