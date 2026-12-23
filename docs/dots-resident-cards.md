# Dots 常驻卡片与 GenUI 沙箱桥

> 面向 `src/shared/dots-resident-card.ts`、`src/renderer/src/components/dots/`、
> `src/renderer/src/lib/genuiBridge.ts` 与 `src/renderer/src/components/chat/DetailCard.tsx`。
> 本文说明「7 项常驻能力为什么用固定卡片」「卡片负载怎么随消息落库」，以及
> HTML 预览的双向桥为什么只做主题与按钮回传、不做高度自适应。

## 1. 现象

Dots 的常驻提醒原本是一条 Markdown 消息：标题加粗、一行一条。信息本身没问题，但同一类
提醒的版面每次都不一样——天气的预警、GitHub 的失败项、到期台账的剩余天数，用户得逐句读完
才能判断「要不要现在处理」。

## 2. 归因

| 现象 | 代码事实 |
| --- | --- |
| 同类提醒版面不一致 | `renderDotsProactiveNotice` 只产 Markdown 文本，强调全靠 `**` 与列表 |
| 告警没有视觉分级 | 正文一律 `escapeMarkdown`，颜色/徽标无从表达 |
| 加结构化字段代价高 | 消息正文存 `messages` 表，改 schema 要迁移历史数据 |

## 3. 规则

### 3.1 卡片随正文走，不新增 schema

卡片负载编码成隐藏标记，接在 Markdown 正文末尾：

```text
**Dots · 天气 · 杭州**

· 未来 24 小时降雨概率最高 85%。\n当前 22°C…

<!--dots-card:{"kind":"weather","city":"杭州",…}-->
```

- 写入方：`encodeDotsCardMarker`（`DotsProactiveDelivery.renderDotsProactiveNotice`）。
- 读取方：`extractDotsCardFromMarkdown`（`DotsMessageBody`，消息渲染唯一入口）。
- **历史消息没有标记就照旧走 `ChatMarkdown`**，不需要回填、不需要迁移。
- 负载里的 `-->` 会被转义成 `--\>`，避免注释提前闭合；畸形负载、未知 `kind`、缺字段
  一律回退成 Markdown，且正文里的标记先摘掉——用户永远看不到裸 JSON。

### 3.2 卡片是正文的替代，不是补充

`DotsMessageBody` 取到卡片就**只**渲染卡片；Markdown 正文留给历史消息、导出与非卡片客户端。
因此每张卡必须自己带全必要信息：天气带预警与 24 小时曲线，GitHub 带失败项，简报带全部分节。

### 3.3 隐藏标记不外泄

三个「纯文本去处」都要先 `stripDotsCardMarker`：

| 去处 | 位置 |
| --- | --- |
| 落盘简报（`dots/resident/<source>/*.md`） | `DotsProactiveDelivery.refresh` |
| 复制到剪贴板 / 导入输入框 | `MessageItem.assistantCopyText` |
| 导出任务 Markdown | `exportTaskMarkdown` |

### 3.4 覆盖范围：实际启用的 7 项 + 待办跟催 + 任务派发

`weather` / `github` / `workspace_hygiene` / `rss` / `expiry_ledger` / `focus_stats` / `briefing`。
邮件与日历不在其中（它们走侧栏「邮箱」「日历」模块，不产生 Dots 常驻推送）。

另外两种 Dots 自身消息也走同一套固定卡片：`todo`（待办跟催，TodoFollowUp 产卡）与
`task_dispatch`（`dots_action` 的 delegate 受理回执，卡片下方仍保留模型写的说明正文）。
RSS 卡片一条要闻一行：标题一行、导语（≤160 字）直接可见，行尾只有「阅读」外链，不做展开/收起；
卡片头右侧标「原文阅读」。

正文取值分两个字段（`DotsRss.parseDotsRss`、`DotsDiscovery.textLimits`）：

| 字段 | 去处 | 取值 |
| --- | --- | --- |
| `summary` | `dots_resident_read` 回执与模型 | 候选节点中**最长**的一支：早报、公众号类源把 `description` 写成站点自己截断的导语（结尾就是「…」，橘鸦早报实测 180 字），整期正文在 `content:encoded` 里。单条上限 2 万字，一条消息合计 3.2 万字（多条时最新一条吃一半、其余均分）。**不进卡片。** |
| `excerpt` | 卡片摘要 | 正文前几个 `<ul>` 的 `<li>` 抽成要闻标题串（去掉 #n 编号与 ↗ 图标链接），上限 700 字；没有列表结构就用 summary 前 700 字 |

卡片放整期正文是行不通的：实测一期早报 1.8 万字，一团密排文字谁也读不下去。卡片要的是
「扫一眼知道今天有什么」：逐条标题 + 一句导语，全文留给每条自己的「阅读」链接与 `_read`。

> 卡片渲染只吃纯文本。往 `summary`/`excerpt` 里塞 Markdown（`##`、`[]()`）会原样显示成
> 字面量——渲染层不认识它，且旧版 app.asar 里没有新渲染器，改数据格式前先确认生效范围。

新增一种卡片要同时改四处：`src/shared/dots-resident-card.ts` 的类型与归一化、
`DotsResidentCard.tsx` 的分支与样式、产卡片的 resident（`deliver({ card })`）、
以及 `scripts/dots-resident-card-test.ts` 的样例。

### 3.5 专注统计的产卡时机

专注统计没有主动推送（它是采样器，只在设置页、简报的「今日专注」段与
`dots_resident_read` 里出现）。因此 `focus_stats` 卡片当前**没有生产者**：类型与组件已就绪，
等专注统计接入一条主动推送时再挂上，避免为一个没有消息的功能新增推送行为。

## 4. HTML 预览的双向 GenUI 桥

`DetailCard.tsx` 的 HTML 预览是 `sandbox="allow-scripts"` 的不透明 origin iframe，宿主与它
只通三类消息（`src/renderer/src/lib/genuiBridge.ts`）：

| 方向 | 消息 | 用途 |
| --- | --- | --- |
| 沙箱 → 宿主 | `ui:ready` / `ui:resize` / `ui:send_prompt` | 就绪、内容高度、按钮回传一条对话指令 |
| 宿主 → 沙箱 | `host:init` / `host:theme_change` | 下发 `--mb-*` 主题变量 |

护栏：每次挂载生成一个 nonce，只认 `event.source === iframe.contentWindow` 且 nonce 相同的
消息；高度限幅 `80–1200px`；`ui:send_prompt` 截到 1000 字并带 2 秒冷却。

**首帧定高 + 高度缓存**：首次挂载未命中缓存时先用 `HTML_PREVIEW_HEIGHT`（480）占位，收到第一次
`ui:resize` 后按 `resolveInlineHtmlHeight` 收敛到 `120–720px`；原始高度超过 720px 时落定为 560px
并标记 `overflow`（头部显示「在侧栏打开」按钮）。落定结果以 `{ height, overflow }` 写入模块级 `htmlHeightCache`（上限 256 条，
键为消息 id + 内容长度 + 首尾片段），切任务回看时首帧直接命中缓存，零跳变。落定后被动
`ResizeObserver` 上报一律忽略，只有沙箱内用户交互调用 `window.mybuddy.requestResize()` 产生的
`explicit: true` 上报才允许改高。`scripts/detail-card-layout-stability-test.ts` 守护这条门控，
`test:chat-resync-desktop` 验收切任务滚动稳定性。SVG 的内在高宽自适应不受影响。

`ui:send_prompt` 是本次唯一新增的「沙箱 → 应用」能力：iframe 里的按钮能让宿主发一条对话指令。
它没有用户手势校验（页面自加载即可调用），因此只靠 nonce、1000 字上限与 2 秒冷却限幅；
这条桥只给对话内预览用，真正的工具权限仍由任务级审批把关，不在桥里放宽。

## 5. 验证

```bash
pnpm test:dots-resident-card      # 标记往返 / 畸形回退 / 隐藏标记不外泄
pnpm test:dots-resident-card-dom  # 7 种卡片的可见内容与按钮回传
pnpm test:dots-card-message-dom   # 消息渲染：有标记出卡片，无标记走 Markdown
pnpm test:genui-bridge            # nonce/来源校验、限幅、注入位置
pnpm test:detail-card-layout-stability
pnpm test:dots-resident-weather   # 各 resident 仍按原口径推送
```
