# Dots · GitHub 常驻推送：每个版本改了什么

> 面向 `src/main/dots/residents/GitHubResident.ts` 与 `src/main/dots/residents/GitHubReleaseNotes.ts`。
> 本文说明常驻推送里「新版本」那一行为什么这么写、摘要是怎么来的。

## 1. 现象

用户收到的推送（2026-12-14 08:10 的截图）：

```
Dots · GitHub · qq824045252-ship-it/wavealstra_harness
qq824045252-ship-it/wavealstra_harness 新版本 v0.2.0 https://github.com/…/releases/tag/v0.2.0
qq824045252-ship-it/wavealstra_harness 新版本 v0.1.111 https://github.com/…/releases/tag/v0.1.111
qq824045252-ship-it/wavealstra_harness 新版本 v0.1.110 https://github.com/…/releases/tag/v0.1.110
#58 [资料库] 对齐 EdgeEver 基础笔记 UI 与体验… https://github.com/…/issues/58
```

三个问题各自成立：

1. **没说改了什么**：只知道「有 v0.2.0」，想确认要不要现在升级，还得逐条点开发布页。
2. **仓库名重复两遍**：标题已经是「Dots · GitHub · 仓库」，正文每行再念一遍。
3. **URL 吃掉半行**：发布页地址比信息本身还长，阅读时视觉上只剩链接。

## 2. 归因

| 现象 | 代码事实 |
| --- | --- |
| 没有变化摘要 | `events()` 只取 `tag_name`，Release 的 `body` 根本没读 |
| 仓库名重复 | 条目标题写的是 `` `${repo.repo} 新版本 ${tag}` ``，投递标题也已经带仓库 |
| URL 占版面 | `runCycle` 把 `${title} ${url}` 直接拼进 `body`，交付链路再把整段当纯文本转义 |

交付链路决定了排版方式：`DotsProactiveDelivery.renderDotsProactiveNotice` 对 `body`
整段 `escapeMarkdown`（防提示词注入），所以**正文里写不出可点链接**；
想让它像样，只能用 `intro` + `items`——`items` 会被渲染成
`- [标题](<url>) — 摘要`。

## 3. 规则

条目只有两种：

| 事件 | 一行长什么样 |
| --- | --- |
| Release | `新版本 v0.2.0（12-06）— 记忆系统 Phase 1–3、白盒记忆条与纠偏、记忆召回升级、每周复盘修复等` |
| PR / Issue / CI / 提及 | `#58 [资料库] 对齐 EdgeEver…`、`#42 更快的天气查询 — 作者 me` |

变化摘要的取法（`releaseChangeSummary`，纯函数、不调用模型）：

1. 找标题命中「本版变化 / 更新内容 / 变更 / Changelog / What's changed」的小节；
   升级须知、下载与验证两节一律不看。
2. 取小节里的 bullet，把 `**加粗**`、链接、行内代码去掉，只留冒号/括号前那截主题：
   `**记忆系统 Phase 1–3**：Dots 与 Task/空间分层隔离` → `记忆系统 Phase 1–3`。
3. 用「、」连起来，最多 4 个主题、整句不超过 72 字；放不下的在**条目之间**收尾，
   补一个「等」，不从词中间切。真实数据：v0.1.110 的三条要点各 20 字上下，
   第三条约 50 字放不进 72 字预算，于是停在第二条后面加「等」。
4. 没有标准小节标题时，只看**第一组连续的 bullet**，避免把「下载与验证」里的清单当成更新内容。
5. 什么都没有（空正文、只有 `**Full Changelog**`）就返回 `undefined`：这一行只留版本号和日期，
   不写「完整更新日志见发布页」这类空话。

发布日期来自 `published_at`，写成 `MM-DD`；解析不出来就不写。

## 4. 输出样例

对话里看到的是（Markdown 已渲染）：

```
**Dots · GitHub · qq824045252-ship-it/wavealstra_harness**

2 个新版本、1 条新 Issue。

- 新版本 v0.2.0（12-06） — 记忆系统 Phase 1–3、白盒记忆条与纠偏、记忆召回升级、每周复盘修复等
- 新版本 v0.1.111（12-06） — 记忆系统 Phase 1–3、白盒记忆条与纠偏、记忆召回升级、每周复盘修复等
- #58 [资料库] 对齐 EdgeEver 基础笔记 UI 与体验，支持独立本地使用（无远控、无新增 AI）
```

三行分别是：`intro`（一次说清有几个什么）+ 两个 Release 条目 + 一个 Issue 条目。
标题是粗体；每条都是整行可点的链接，地址不进正文。系统通知里落的是同一份内容的纯文本版本
（`body`），没有链接。

> v0.2.0 与 v0.1.111 的摘要相同，是因为这两份发布说明的「本版变化」前四条本来就写的一样，
> 不是缓存串了。真实数据里 v0.1.110 的摘要是另一句。

## 5. 实现位置

- 摘要与日期：`src/main/dots/residents/GitHubReleaseNotes.ts`
  （`releaseChangeSummary` / `releaseDate`）
- 事件与投递：`src/main/dots/residents/GitHubResident.ts`
  （`events()` 读 `body`、`runCycle()` 组装 `intro` / `items` / `body`）
- 透传：`src/main/index.ts` 的 `residentDeliver`（`intro` / `items` → `DotsProactiveDelivery.post`）
- 渲染：`src/main/dots/DotsProactiveDelivery.ts` 的 `renderDotsProactiveNotice`
- 读回执口径：`src/main/dots/DotsResidentDigest.ts` 的 `dotsResidentAnswers.github`

## 6. 验收

```
pnpm test:dots-resident-github   # 摘要取法、通知形状、不重复推送、304、令牌
pnpm typecheck
pnpm lint:invariants
```

`dots-resident-github` 里固定的几条：只取「本版变化」的前三条；加粗与链接只留文字；
没有小节标题时只取第一组 bullet；空正文与 `Full Changelog` 不编造改动；
无发布说明时条目只写 `新版本 v1.3.0（12-05）`。

## 7. 非目标

- 不做发布说明的二次总结：不调用模型，只摘已有的加粗标题，取不到就不写。
- 不拉 release 的 diff 或 commit 列表：配额要留给「有没有新动静」。
- 不在推送里展开完整更新日志：详细内容仍在发布页，点条目就到。
- 不改 `dots_resident_read` 的回执结构：`detail` 照旧给模型读，只是推送里也用上了。
