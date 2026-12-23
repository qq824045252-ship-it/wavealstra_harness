---
name: genui-visual
description: 在对话内输出可交互、跟随 MyBuddy 主题的 HTML/SVG 卡片时遵循此规范。
---

# GenUI 视觉规范

对话 HTML 预览是 `sandbox="allow-scripts"` 的独立 iframe，只能通过宿主桥通信。

1. **零外链**：单文件 HTML/CSS/JS，禁用外部 CDN、远程字体和外部脚本；图标用内联 SVG/CSS。
2. **跟随主题**：使用宿主变量：`var(--mb-bg)`、`var(--mb-surface)`、`var(--mb-elevated)`、`var(--mb-border)`、`var(--mb-fg)`、`var(--mb-fg-secondary)`、`var(--mb-accent)`、`var(--mb-accent-fg)`；亮色由 `[data-mb-theme="light"]` 切换。
3. **自然撑开**：不写 `height: 100vh`；高度由 `ResizeObserver` 上报，`120–720px` 自适应，超出内部滚动并可侧栏打开；高度变化可调 `window.mybuddy?.requestResize()`。
4. **回传指令**：按钮调用 `window.mybuddy?.sendPrompt("...")`，≤1000 字符，宿主有 2 秒冷却。
5. **动效节制**：仅用轻量 transform/opacity 或 Canvas 2D，不阻塞主线程。
6. **失败要软**：无桥环境（导出、别处打开）按钮可禁用或退化为静态说明，不能抛错。

可信边界：iframe 拿不到 `window.api`、不能读写文件；真实操作由用户点按钮发起对话请求，主进程执行。
