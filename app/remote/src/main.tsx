import React from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles/app.css'
// Claude 暖色外观：沿用旧版远程端的完整设计层，覆盖当前主题的共享选择器；
// 新版独有组件（文件卡片等）仍使用 app.css 的规则。
import './styles/theme-claude.css'
import './styles/theme-claude-fixes.css'

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>)
