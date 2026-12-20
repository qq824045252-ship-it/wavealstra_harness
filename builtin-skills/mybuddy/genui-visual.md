---
name: genui-visual
description: 在对话内输出可交互、跟随 MyBuddy 主题的 HTML/SVG 卡片时遵循此规范。
---

# GenUI 视觉与双向交互规范

对话里的 HTML 预览是 `sandbox="allow-scripts"` 的独立 iframe（不透明 origin），只能通过宿主桥与 MyBuddy 通信。

1. **零外链**：输出单文件 HTML/CSS/JS，禁止引用外部 CDN、远程字体或外部脚本。图与图标用内联 SVG 或 CSS 绘制。
2. **跟随宿主主题**：优先使用宿主注入的 CSS 变量，不要写死颜色。
   - 背景：`var(--mb-bg, #221e1a)`
   - 卡片表面：`var(--mb-surface, #2b2520)` / `var(--mb-elevated, #362e28)`
   - 边框：`var(--mb-border, rgba(239,232,225,0.1))`
   - 文本：`var(--mb-fg, #efe8e1)` / `var(--mb-fg-secondary, #b9aca0)`
   - 强调色：`var(--mb-accent, #eea280)` / `var(--mb-accent-fg, #261c16)`
   - 亮色主题由宿主切换（`data-mb-theme="light"`），需要分色时用 `:root[data-mb-theme="light"]` 覆盖。
3. **内容自然撑开**：不要写 `height: 100vh`；首次加载时桥脚本会用 `ResizeObserver` 上报内容高度，宿主自动贴合 `120–720px`。超过 `720px` 的长页面默认固定 `560px` 内部滚动，并可在顶部一键「在侧栏打开」全屏查看。交互切换 Tab/展开面板后若高度变化，可调 `window.mybuddy?.requestResize()` 主动上报。
4. **回传指令**：交互按钮调用 `window.mybuddy?.sendPrompt("...")`，一条不超过 1000 字符；宿主自带 2 秒冷却，连点不会刷屏。
5. **动效节制**：用轻量 CSS transform/opacity 或 Canvas 2D；不要引入重粒子库，不要写阻塞主线程的循环。
6. **失败要软**：没有桥（例如导出成图片、在别处打开）时页面仍要能看：按钮禁灰或退化为静态说明，不要抛错。

宿主的可信边界：iframe 拿不到 `window.api`，也不能读写文件；需要真实操作时，让用户点按钮触发一条对话请求，由主进程去执行。
