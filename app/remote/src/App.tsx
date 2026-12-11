import { MyBuddyBrandIcon as MyBuddyIcon } from "@mybuddy/shared/icons"
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown, ArrowUp, Bell, Bot, Briefcase, Camera, Check,
  ChevronDown, ChevronRight, Cloud, Copy, FileUp, Folder, Globe, Image,
  LoaderCircle, Settings, Menu, Plus, Redo2, RotateCcw, Sparkles, Square, Terminal,
  ThumbsDown, ThumbsUp, Trash2, X, Shield,
} from './icons'
import { App as CapacitorApp } from '@capacitor/app'
import { activityTimeOrUndefined, DOTS_TASK_ID } from '@mybuddy/shared'
import type { RemoteAcpAgentSummary, RemoteAcpPermissionPolicy, RemoteConversationInteraction, RemoteFileArtifact, RemoteImageArtifact, RemoteTaskSummary } from '@mybuddy/shared'

/** 稳定空数组：避免每次渲染给 RemoteMarkdown 一个新 identity 导致 memo 失效 */
const EMPTY_MESSAGE_IMAGES: RemoteImageArtifact[] = []
const EMPTY_MESSAGE_FILES: RemoteFileArtifact[] = []
import { useRemoteStore, localDoneAckAt } from './store/remoteStore'
import { buildRemoteTimeline, visibleDotsMessages } from './store/remoteTimeline'
import { RemoteMarkdown } from './components/RemoteMarkdown'
import { ClaudeToolCard } from './components/ClaudeToolCard'
import { RemoteImageSummary, resolveImageOwnerId } from './components/RemoteImages'
import { RemoteFileSummary } from './components/RemoteFiles'
import { resolveArtifactOwnerId } from './lib/imageOwner'
import { buildSpaceTaskGroups, spaceBreadcrumb, type SpaceGroupNode } from './lib/spaceGroups'
import { useHistoryPagination } from './lib/historyPagination'
import { anchorPrependScrollTop } from './lib/historyWindow'
import { taskModeLabel } from './lib/taskModeLabel'
import { taskDotLabel, taskStatusDot } from './lib/taskStatusDot'
import { ConnectPage } from './components/ConnectPage'
import { NewTaskSetupChips, NewTaskSetupSheet } from './components/NewTaskSetup'
import { AnimatedDisclosure, useScreenMotion } from './components/RemoteMotion'
import { RemoteConversationInteractionCard } from './components/RemoteConversationInteractionCard'
import { DotsDelivery, DotsEntry } from './components/RemoteDots'
import './styles/app.css'

import { acpOptionLabel, acpStatusLabel } from './lib/acpLabels'
export { acpOptionLabel, acpStatusLabel } from './lib/acpLabels'

export function handleBackNavigation(): boolean {  const s = useRemoteStore.getState()
  if (s.taskSetupSection) { s.setTaskSetupSection(null); return true }
  if (s.isConnectionSettingsOpen && s.client && s.bootstrap) { s.setConnectionSettingsOpen(false); return true }
  if (s.isPermissionSheetOpen) { s.setPermissionSheetOpen(false); return true }
  if (s.isAcpSheetOpen) { s.setAcpSheetOpen(false); return true }
  if (s.isModelSheetOpen) {
    s.setModelSheetOpen(false)
    return true
  }
  if (s.isAddToChatOpen) {
    s.setAddToChatOpen(false)
    return true
  }
  if (s.isNotificationsOpen) {
    s.setNotificationsOpen(false)
    return true
  }
  if (s.isDrawerOpen) {
    s.setDrawerOpen(false)
    return true
  }
  if (s.activeTaskId) {
    // P0：走 goHome() 统一丢弃模型/权限 transient 覆盖，避免泄漏到下一个任务
    s.goHome()
    return true
  }
  return false
}

export function App() {
  const client = useRemoteStore((state) => state.client)
  const bootstrap = useRemoteStore((state) => state.bootstrap)
  const activeTaskId = useRemoteStore((state) => state.activeTaskId)
  const initialize = useRemoteStore((state) => state.initialize)
  const resync = useRemoteStore((state) => state.resync)
  const screen = !client || !bootstrap ? 'connect' : activeTaskId ? `chat:${activeTaskId}` : 'home'
  const screenRef = useScreenMotion(screen)
  const showConnectionSettings = useRemoteStore(s => s.isConnectionSettingsOpen)
  const [incomingLink, setIncomingLink] = useState<{ id: number; url: string } | null>(null)
  const linkSequence = useRef(0)

  useEffect(() => {
    let alive = true
    const consume = (url?: string) => {
      if (!alive || !url?.startsWith('mybuddy://pair')) return
      useRemoteStore.setState({ isConnectionSettingsOpen: true, isPermissionSheetOpen: false, isModelSheetOpen: false, isAddToChatOpen: false, isDrawerOpen: false, isNotificationsOpen: false })
      setIncomingLink(current => current?.url === url ? current : { id: ++linkSequence.current, url })
    }
    const listener = CapacitorApp.addListener('appUrlOpen', event => consume(event.url))
    void listener.then(() => CapacitorApp.getLaunchUrl()).then(result => consume(result?.url)).catch(() => undefined)
    return () => { alive = false; void listener.then(handle => handle.remove()) }
  }, [])

  useEffect(() => { void initialize() }, [initialize])
  // 正看着它跑完 → 不需要再点一次：当前任务已结束且未查看、且屏幕在前台时自动确认绿点
  // （与桌面端 TaskItem 的自动确认同语义；在后台完成则保留绿点，等用户回来点开）
  useEffect(() => {
    if (!activeTaskId || !bootstrap) return
    const task = bootstrap.dots?.id === activeTaskId ? bootstrap.dots : bootstrap.tasks.find(candidate => candidate.id === activeTaskId)
    if (!task || document.visibilityState !== 'visible') return
    if (taskStatusDot(task, localDoneAckAt(task.id)) !== 'done-unread') return
    void useRemoteStore.getState().markTaskDoneSeen(activeTaskId)
  }, [activeTaskId, bootstrap])
  useEffect(() => {
    let alive = true
    let syncing = false
    const resume = () => {
      if (alive && document.visibilityState === 'visible' && !useRemoteStore.getState().isConnectionSettingsOpen) void useRemoteStore.getState().resume().catch(() => undefined)
    }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    const handle = CapacitorApp.addListener('appStateChange', state => { if (state.isActive) resume() })
    // Read-only anti-entropy: recovers a missed final event and suspended mobile connections.
    const timer = window.setInterval(() => {
      if (!alive || syncing || document.visibilityState !== 'visible' || useRemoteStore.getState().isConnectionSettingsOpen) return
      syncing = true
      void resync().catch(() => undefined).finally(() => { syncing = false })
    }, 7000)
    return () => {
      alive = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
      void handle.then(h => h.remove())
    }
  }, [resync])

  // 全局 Android 边缘返回手势 & 系统 Back 键拦截，实现分级退出
  useEffect(() => {
    const listener = CapacitorApp.addListener('backButton', () => {
      const handled = handleBackNavigation()
      if (!handled) {
        void CapacitorApp.exitApp()
      }
    })

    const onPopState = () => {
      const handled = handleBackNavigation()
      if (handled) {
        window.history.pushState({ app: 'mybuddy' }, '')
      }
    }
    window.history.pushState({ app: 'mybuddy' }, '')
    window.addEventListener('popstate', onPopState)

    return () => {
      void listener.then((handle) => handle.remove())
      window.removeEventListener('popstate', onPopState)
    }
  }, [])

  return <div ref={screenRef} className="remote-screen" data-screen={screen}>
    {!client || !bootstrap ? <ConnectPage brand={<MyBuddyIcon className="onboard-brand-icon" size={48} />} incomingLink={incomingLink} onConsumed={id => setIncomingLink(current => current?.id === id ? null : current)} /> : activeTaskId ? <ChatPage key={activeTaskId === DOTS_TASK_ID ? 'dots' : 'task'} /> : <HomePage />}
    {client && bootstrap && showConnectionSettings && <div className="connection-settings-overlay"><ConnectPage brand={<MyBuddyIcon className="onboard-brand-icon" size={48} />} incomingLink={incomingLink} onConsumed={id => setIncomingLink(current => current?.id === id ? null : current)} /></div>}
    {client && bootstrap && !activeTaskId && <NewTaskSetupSheet />}
  </div>
}

/* ==========================================================================
   2. Home Page (Claude 1:1 Start Screen & Floating Composer)
   ========================================================================== */
function HomePage() {
  const bootstrap = useRemoteStore((state) => state.bootstrap)
  const selectedModelId = useRemoteStore((state) => state.selectedModelId)
  const openTask = useRemoteStore((state) => state.openTask)
  const createTask = useRemoteStore((state) => state.create)
  const createAcp = useRemoteStore((state) => state.createAcp)
  const selectedAcpAgentId = useRemoteStore((state) => state.selectedAcpAgentId)
  const creating = useRemoteStore((state) => state.creating)
  const showDrawer = useRemoteStore((state) => state.isDrawerOpen)
  const setShowDrawer = useRemoteStore((state) => state.setDrawerOpen)
  const attachments = useRemoteStore((state) => state.attachments)
  const clearAttachments = useRemoteStore((state) => state.clearAttachments)
  const addAttachment = useRemoteStore((state) => state.addAttachment)

  const [text, setText] = useState('')
  const [isInputFocused, setIsInputFocused] = useState(false)

  const tasks = useMemo(() => {
    return [...(bootstrap?.tasks ?? [])]
      .filter((task) => !task.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }, [bootstrap])

  const recents = tasks.slice(0, 4)
  const greeting = pickGreeting()

  // P1 修复：发送失败（网络/校验 400）时恢复草稿与附件，不再让用户输入凭空消失
  const handleSend = async () => {
    const value = text.trim()
    if ((!value && attachments.length === 0) || creating) return
    const pending = attachments
    const draftText = text
    clearAttachments()
    setText('')
    try {
      // 首页已选 ACP Agent → 新任务第一轮直接交给电脑端 ACP 进程
      if (selectedAcpAgentId) await createAcp(value, pending)
      else await createTask(value, pending)
    } catch (error) {
      setText(draftText)
      for (const att of pending) addAttachment(att)
      alert(`发送失败：${error instanceof Error ? error.message : '请检查连接后重试'}`)
    }
  }

  return (
    <>
      <header className="claude-header">
        <div className="header-left">
          <button
            type="button"
            className="header-icon-btn"
            aria-label="菜单"
            onClick={() => setShowDrawer(true)}
          >
            <Menu size={20} />
          </button>
          <div className="header-brand">
            <MyBuddyIcon className="header-brand-icon" size={18} />
            <span>Mybuddy</span>
          </div>
        </div>
      </header>

      <main className={`claude-home ${isInputFocused ? 'keyboard-focused' : ''}`}>
        <div className="home-scrollable-content">
          <section className="home-hero">
            <MyBuddyIcon className="home-brand-icon" size={56} />
            <h1 className="home-greeting-title">{greeting}</h1>
            <p className="home-greeting-sub">你想让 MyBuddy 帮你做什么？</p>
          </section>

          <DotsEntry placement="home" onOpen={id => void openTask(id)} />

          {recents.length > 0 && (
            <section className="home-recents-section">
              <div className="home-section-header">最近对话</div>
              <div className="home-recents-list">
                {recents.map((task) => {
                  // 状态点与桌面侧栏同一语义：蓝点=执行中，绿点=已结束未查看（点开即清除）
                  const dot = taskStatusDot(task, localDoneAckAt(task.id))
                  return (
                  <button
                    key={task.id}
                    type="button"
                    className="home-recent-card"
                    onClick={() => void openTask(task.id)}
                  >
                    <div className="home-recent-info">
                      <span className="home-recent-title">{task.title}</span>
                      <span className="task-mode-label">{taskModeLabel(task, bootstrap?.taskModes)}</span>
                      <span className="home-recent-time">
                        {formatRelativeTime(task.updatedAt)}
                      </span>
                    </div>
                    {task.pendingActionCount > 0 ? (
                      <span className="home-recent-badge pending">
                        {task.pendingActionCount} 个审批
                      </span>
                    ) : dot ? (
                      <span
                        className={`task-status-dot task-status-dot--${dot}`}
                        role="img"
                        aria-label={taskDotLabel(dot)}
                        title={taskDotLabel(dot)}
                      />
                    ) : null}
                  </button>
                  )
                })}
              </div>
            </section>
          )}
        </div>

        <FloatingComposer
          value={text}
          onChange={setText}
          onSend={handleSend}
          sending={creating}
          onFocus={() => setIsInputFocused(true)}
          onBlur={() => setIsInputFocused(false)}
          placeholder="问问 MyBuddy 或输入一个任务…"
          effectiveModelId={selectedModelId ?? bootstrap?.defaultModelId ?? null}
        />
      </main>

      <ClaudeDrawer
        open={showDrawer}
        onClose={() => setShowDrawer(false)}
        onNewChat={(spaceId) => {
          useRemoteStore.getState().startNewTask(spaceId)
          setText('')
        }}
        tasks={tasks}
        onSelectTask={(id) => {
          setShowDrawer(false)
          void openTask(id)
        }}
      />

      <AddToChatSheet />
      <PermissionSheet />
      <SelectModelSheet />
      <AcpAgentSheet />
    </>
  )
}

/* ==========================================================================
   3. Chat Page (Claude 1:1 Conversation Stream, Markdown & Thinking)
   ========================================================================== */
/** 时间轴首条消息 id：用来判断这一轮渲染是不是「更早历史前插」 */
function timelineFirstMessageId(element: HTMLElement): string | undefined {
  return element.querySelector<HTMLElement>('[data-message-id]')?.dataset.messageId
}

/** 某条消息在滚动容器里的视口偏移（负值 = 已经在视口上方） */
function messageOffset(element: HTMLElement, messageId: string): number | null {
  const node = element.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`)
  if (!node) return null
  return node.getBoundingClientRect().top - element.getBoundingClientRect().top
}

/**
 * 前插块里的图片 / SVG / 字体之后还会长高，布局时刻的一次补偿不够。
 * 盯住原首条消息在容器内的偏移，一漂就补回；一旦 scrollTop 偏离我们写入的值
 * （用户自己滚了）或容器已卸载就立即放手，绝不与手势抢视口。最多 40 帧。
 */
function guardPrependAnchor(el: HTMLDivElement, prevFirstId: string | undefined, offset: number): void {
  if (!prevFirstId) return
  let expected = el.scrollTop
  let frames = 0
  const tick = (): void => {
    if (!el.isConnected || Math.abs(el.scrollTop - expected) > 2) return
    const node = el.querySelector<HTMLElement>(`[data-message-id="${prevFirstId}"]`)
    if (!node) return
    const drift = node.getBoundingClientRect().top - el.getBoundingClientRect().top - offset
    if (Math.abs(drift) > 1) {
      el.scrollTop += drift
      expected = el.scrollTop
    }
    frames += 1
    if (frames < 40) requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

function ChatPage() {
  const activeTaskId = useRemoteStore((state) => state.activeTaskId)!
  const isDots = activeTaskId === DOTS_TASK_ID
  const historyLoadError = useRemoteStore(state => isDots ? state.error : null)
  const histories = useRemoteStore((state) => state.histories)
  const runtimes = useRemoteStore((state) => state.runtimes)
  const live = useRemoteStore((state) => state.live)
  const bootstrap = useRemoteStore((state) => state.bootstrap)
  const selectedModelId = useRemoteStore((state) => state.selectedModelId)
  const send = useRemoteStore((state) => state.send)
  const sendAcp = useRemoteStore((state) => state.sendAcp)
  const resolveAcpPermission = useRemoteStore((state) => state.resolveAcpPermission)
  const selectedAcpAgentId = useRemoteStore((state) => state.selectedAcpAgentId)
  const setAcpSheetOpen = useRemoteStore((state) => state.setAcpSheetOpen)
  const sending = useRemoteStore((state) => state.sending)
  const abort = useRemoteStore((state) => state.abort)
  const approve = useRemoteStore((state) => state.approve)
  const respondInteraction = useRemoteStore((state) => state.respondInteraction)
  const cancelInteraction = useRemoteStore((state) => state.cancelInteraction)
  const attachments = useRemoteStore((state) => state.attachments)
  const clearAttachments = useRemoteStore((state) => state.clearAttachments)
  const addAttachment = useRemoteStore((state) => state.addAttachment)

  const [text, setText] = useState('')
  const [isInputFocused, setIsInputFocused] = useState(false)
  const timelineRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef(true)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  // 更早历史是「前插块」而不是整页替换：时间轴永远是「已加载的更早块 + 实时窗口」这一条连续的线。
  // 块与游标由 useHistoryPagination 持有（换任务/换世代时自动清空），这里不再单独存一页历史。

  // 发送时记录「当前用户气泡数」，等新气泡真正渲染（数量 +1）再锚定置顶。
  // 不能再用一次性 flag：回复中追加提问时，旧回复的 text_delta 会抢跑 effect、
  // 把 flag 消耗在旧气泡上，导致新提问沉底（用户反馈 bug）。
  const pendingAnchorUserCountRef = useRef<number | null>(null)
  const [feedback, setFeedback] = useState<Record<string, 'up' | 'down'>>({})
  const showDrawer = useRemoteStore((state) => state.isDrawerOpen)
  const setShowDrawer = useRemoteStore((state) => state.setDrawerOpen)
  const openTask = useRemoteStore((state) => state.openTask)
  const goHome = useRemoteStore((state) => state.goHome)
  // 删除：统一走 DeleteTaskDialog（抽屉/顶部共用，含「停止并删除」重试）
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null)

  const task = isDots ? bootstrap?.dots : bootstrap?.tasks.find((item) => item.id === activeTaskId)
  const history = histories[activeTaskId]
  const durable = history?.durable
  const runtime = runtimes[activeTaskId]
  // 第一页更早历史的游标：契约字段 page.before 优先；实时窗口快照目前仍用 durable.historyBefore
  // 表示「窗口里最早那条」，只能当入口兜底（服务端把 page 也挂到实时窗口后这行自然失效）。
  // 之后每一页的游标严格取上一块响应的 page.before，不再回看 durable。
  const firstPageBefore = histories[activeTaskId]?.page?.before ?? durable?.historyBefore
  const { olderBlocks, handleWheel, handleTouchStart, handleTouchMove, consumePrependAnchor, clearOlderBlocks } = useHistoryPagination({
    activeTaskId, historyId: durable?.historyId, seedCursor: firstPageBefore, timelineRef,
  })
  // 只订阅当前任务的切片：其它任务的 patch 会让 histories/live 整对象换引用，
  // 若直接依赖整对象，看 A 时 B 的流式增量也会触发这里全量重建时间轴。
  // 可见历史 = 已加载的更早块（数组旧→新，flat 后即时间正序）+ 实时窗口。
  const durableHistoryId = durable?.historyId
  const activeHistoryMessages = useMemo(() => {
    const windowMessages = histories[activeTaskId]?.messages ?? []
    if (!olderBlocks.length) return windowMessages
    // 世代变化（重建/切分支）后旧块立即不参与渲染：不能等清空 effect 落地，否则会闪一帧重复轮次
    const visible = durableHistoryId === undefined ? olderBlocks : olderBlocks.filter((block) => block.historyId === durableHistoryId)
    if (!visible.length) return windowMessages
    return [...visible.flatMap((block) => block.messages), ...windowMessages]
  }, [olderBlocks, histories[activeTaskId]?.messages, durableHistoryId])
  const activeLive = live[activeTaskId]
  const messages = useMemo(() => {
    const timeline = buildRemoteTimeline(activeHistoryMessages, activeLive ?? {})
    return isDots ? visibleDotsMessages(timeline) : timeline
  }, [activeHistoryMessages, activeLive, isDots])
  const interactionsByMessage = useMemo(() => {
    const map = new Map<string, RemoteConversationInteraction[]>()
    for (const interaction of runtime?.interactions ?? []) {
      const list = map.get(interaction.assistantMessageId) ?? []
      list.push(interaction)
      map.set(interaction.assistantMessageId, list)
    }
    return map
  }, [runtime?.interactions])
  /**
   * 图片 → 回复 的归属（稳定规则见 resolveImageOwnerId）。
   *
   * 只在所属回复下渲染一行汇总（见 RemoteImageSummary），不再单独造一个「任务末尾图片区」：
   * 那个区块会在更早历史加载后整块消失/出现，除了搅动滚动位置，还让图片有两套入口。
   * 归属落在还没加载的更早历史里时，图会在那一页上屏时自动出现（不丢，只是暂时没位置）。
   */
  const imagesByMessage = useMemo(() => {
    const grouped = new Map<string, RemoteImageArtifact[]>()
    const all = histories[activeTaskId ?? '']?.imageArtifacts ?? EMPTY_MESSAGE_IMAGES
    if (!all.length) return grouped
    const seen = new Set<string>()
    for (const image of all) {
      const ownerId = resolveImageOwnerId(image, messages)
      if (!ownerId) continue
      if (seen.has(image.id)) continue
      seen.add(image.id)
      const list = grouped.get(ownerId) ?? []
      list.push(image)
      grouped.set(ownerId, list)
    }
    return grouped
  }, [messages, histories, activeTaskId])
  const filesByMessage = useMemo(() => {
    const grouped = new Map<string, RemoteFileArtifact[]>()
    const all = histories[activeTaskId ?? '']?.fileArtifacts ?? EMPTY_MESSAGE_FILES
    if (!all.length) return grouped
    const seen = new Set<string>()
    for (const file of all) {
      const ownerId = resolveArtifactOwnerId(file, messages)
      if (!ownerId) continue
      if (seen.has(file.id)) continue
      seen.add(file.id)
      const list = grouped.get(ownerId) ?? []
      list.push(file)
      grouped.set(ownerId, list)
    }
    return grouped
  }, [messages, histories, activeTaskId])
  const visibleAssistantIds = useMemo(
    () => new Set(messages.filter(message => message.role === 'assistant').map(message => message.id)),
    [messages],
  )
  const orphanPendingInteractions = useMemo(
    () => (runtime?.interactions ?? []).filter(interaction =>
      interaction.status === 'pending' && !visibleAssistantIds.has(interaction.assistantMessageId)),
    [runtime?.interactions, visibleAssistantIds],
  )
  const isBusy = (runtime?.busy ?? !!task?.busy) || sending
  const lastAssistantId = useMemo(
    () => [...messages].reverse().find((m) => m.role === 'assistant')?.id,
    [messages],
  )
  const drawerTasks = useMemo(
    () => [...(bootstrap?.tasks ?? [])].filter((t) => !t.archived).sort((a, b) => b.updatedAt - a.updatedAt),
    [bootstrap],
  )

  const handleScroll = () => {
    const el = timelineRef.current
    if (!el) return
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    const isNear = distFromBottom < 100
    isNearBottomRef.current = isNear
    setShowScrollBottom(!isNear)
  }

  const turnView = useRef({ taskId: '', userCount: 0 })
  const lastDotsMessageId = useRef<string | undefined>(undefined)
  /** 已经为哪个任务做过「进任务对齐」；同一任务内不再重复对齐 */
  const pinnedTask = useRef<string | null>(null)
  const handleComposerFocus = () => setIsInputFocused(true)
  const handleComposerBlur = () => setIsInputFocused(false)

  // Match desktop: pin a NEW user turn once. Tokens, tools and SVG sizing do not
  // acquire permission to pull a reader back to the bottom.
  useLayoutEffect(() => {
    const el = timelineRef.current
    if (!el) return
    // 前插补偿优先于任何「新轮次置顶」判定：上拉加载更早历史不是一次新的用户回合，
    // 不能被下面的 pin 拉回底部。把原首条消息按回原位，视觉位置才不动。
    const prepend = consumePrependAnchor(timelineFirstMessageId(el))
    if (prepend) {
      // 按锚点几何补偿：锚点下方的布局变化（「其他图片」块消失、流式 token、图片解码）不得算进
      // 上方长高量。读矩形必须在写 scrollTop 之前；空时间轴（没有锚点）时不动，原地就是顶。
      const offset = prepend.prevFirstId ? messageOffset(el, prepend.prevFirstId) : null
      if (offset !== null) el.scrollTop = anchorPrependScrollTop(el.scrollTop, prepend.prevFirstOffset, offset)
      guardPrependAnchor(el, prepend.prevFirstId, prepend.prevFirstOffset)
    }
    const users = el.querySelectorAll<HTMLElement>('.message-bubble-user')
    const user = users[users.length - 1]
    const previous = turnView.current
    // 前插同样会让 user 气泡数 +N：不能让它冒充「我刚发的那一条」，否则真正的发送锚定会被提前吃掉
    const ownSend = !prepend && pendingAnchorUserCountRef.current !== null && users.length > pendingAnchorUserCountRef.current
    /**
     * 「进任务时对齐一次」必须**每任务只发生一次**。
     * 旧判定是 previous.userCount === 0 && users.length > 0：只要中途出现过一次
     * messages 为空（durable_snapshot 重写、缓存回填、后台 resync 的中间态），计数就会
     * 0 → N，于是又"首次"对齐一次 —— 表现就是「刚进任务看着好好的，自动刷新一下就被拽到最底部」。
     * 这里改为按任务记录的 pinnedTask：同一任务内不再重复对齐。
     */
    const ownsTaskEntry = pinnedTask.current !== activeTaskId
    if (isDots) {
      const newest = messages.at(-1)
      const incomingDelivery = newest?.dotsDelivery && newest.id !== lastDotsMessageId.current
      lastDotsMessageId.current = newest?.id
      if (!prepend && !ownSend && newest && (ownsTaskEntry || (incomingDelivery && isNearBottomRef.current))) {
        pinnedTask.current = activeTaskId
        turnView.current = { taskId: activeTaskId, userCount: users.length }
        el.scrollTop = el.scrollHeight
        setShowScrollBottom(false)
        return
      }
    }
    const firstDataForTask = ownsTaskEntry && users.length > 0
    if (firstDataForTask) pinnedTask.current = activeTaskId
    // 前插会让 user 气泡变多，但那不是新提问：prepend 时一律不许 pin（否则一上拉就被拽回底部）
    const pin = !prepend && (firstDataForTask || ownSend || (users.length > previous.userCount && isNearBottomRef.current))
    turnView.current = { taskId: activeTaskId, userCount: users.length }
    if (ownSend) pendingAnchorUserCountRef.current = null
    // A passive snapshot must not change the scroll range either. Recomputing
    // spacer height after asynchronous SVG decoding can clamp scrollTop even
    // when no code explicitly scrolls. Only a new-turn/navigation pin owns it.
    if (!pin || !user) return
    // 只有在“真的要让位/对齐”时才写 DOM：每个流式 token 都改 spacer 高度会反复改变
    // scrollHeight，滚动位置就会在“被浏览器钳一下”和“钳回去”之间来回弹。
    const spacer = el.querySelector<HTMLElement>('.chat-bottom-spacer')
    const composer = document.querySelector<HTMLElement>('.claude-composer-wrapper')
    const composerHeight = composer?.getBoundingClientRect().height ?? 150
    if (pin) {
      el.parentElement?.style.setProperty('--remote-composer-height', composerHeight + 'px')
      if (spacer) {
        const tail = spacer.offsetTop - user.offsetTop
        spacer.style.height = Math.max(24, el.clientHeight - composerHeight - 28 - tail) + 'px'
      }
      const target = el.scrollTop + user.getBoundingClientRect().top - el.getBoundingClientRect().top - 12
      el.scrollTop = Math.max(0, Math.min(target, el.scrollHeight - el.clientHeight))
      isNearBottomRef.current = true
      setShowScrollBottom(false)
    }
  }, [activeTaskId, isDots, messages])

  useEffect(() => {
    const el = timelineRef.current
    const composer = document.querySelector<HTMLElement>('.claude-composer-wrapper')
    if (!el || !composer) return
    const observer = new ResizeObserver(() => {
      el.parentElement?.style.setProperty('--remote-composer-height', composer.getBoundingClientRect().height + 'px')
    })
    observer.observe(composer)
    return () => observer.disconnect()
  }, [activeTaskId])

  const scrollToBottom = () => {
    // 回到实时窗口：累积的更早块整组丢弃，游标回到第一页（下次上拉重新按页加载）
    clearOlderBlocks()
    const el = timelineRef.current
    if (!el) return
    isNearBottomRef.current = true
    setShowScrollBottom(false)
    // 清块会让内容变短：等 DOM 提交后再滚，避免拿着旧的 scrollHeight 冲到错的位置
    requestAnimationFrame(() => {
      if (timelineRef.current !== el) return
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    })
  }

  const armUserAnchor = () => {
    pendingAnchorUserCountRef.current = messages.filter((m) => m.role === 'user').length
    setShowScrollBottom(false)
  }

  // P1 修复：发送失败（网络/校验 400）时恢复草稿与附件，不再让用户输入凭空消失
  const handleSend = async () => {
    const value = text.trim()
    if ((!value && attachments.length === 0) || sending) return
    const pending = attachments
    const draftText = text
    const client = useRemoteStore.getState().client
    clearAttachments()
    setText('')
    armUserAnchor()
    try {
      // 选了外部 ACP Agent → 这一轮交给电脑端的真实 ACP 进程（Gemini/Codex/Claude 等）
      if (!isDots && selectedAcpAgentId) await sendAcp(value, pending)
      else await send(value, pending)
    } catch (error) {
      const current = useRemoteStore.getState()
      if (current.client !== client || current.activeTaskId !== activeTaskId) return
      setText(draftText)
      for (const att of pending) addAttachment(att)
      pendingAnchorUserCountRef.current = null
      alert(`发送失败：${error instanceof Error ? error.message : '请检查连接后重试'}`)
    }
  }

  // 重试/重新生成：找到该 assistant 消息之前的最近一条用户消息，重新下发一轮
  const retryFrom = (assistantMessageId: string) => {
    if (sending) return
    const idx = messages.findIndex((m) => m.id === assistantMessageId)
    for (let i = idx - 1; i >= 0; i--) {
      const prev = messages[i]
      if (prev.role === 'user' && prev.text.trim()) {
        armUserAnchor()
        void send(prev.text.trim()).catch(() => { pendingAnchorUserCountRef.current = null })
        break
      }
    }
  }

  const copyMessage = (value: string) => {
    void navigator.clipboard.writeText(value).catch(() => undefined)
  }

  const toggleFeedback = (id: string, value: 'up' | 'down') => {
    setFeedback((prev) => {
      const next = { ...prev }
      if (next[id] === value) delete next[id]
      else next[id] = value
      return next
    })
  }

  return (
    <>
      <header className="claude-header">
        <div className="header-left">
          <button
            type="button"
            className="header-icon-btn"
            aria-label="菜单"
            onClick={() => setShowDrawer(true)}
          >
            <Menu size={20} />
          </button>
          <div className="header-task-info">
            <span className="header-title-chat">{isDots ? 'MyBuddy Dots' : task?.title ?? '对话'}</span>
            {!isDots && task && <span className="task-mode-label">{taskModeLabel(task, bootstrap?.taskModes)}</span>}
          </div>
        </div>

        <div className="header-right">
          {isBusy && (
            <button
              type="button"
              className="header-icon-btn"
              style={{ color: 'var(--status-danger)' }}
              aria-label="停止"
              onClick={() => void abort()}
            >
              <Square size={16} />
            </button>
          )}
          {!isDots && <button
            type="button"
            className="header-icon-btn"
            aria-label="删除任务"
            title="删除任务"
            onClick={() => setDeleteTarget(activeTaskId)}
          >
            <Trash2 size={18} />
          </button>}
          {!isDots && <button
            type="button"
            className="header-icon-btn"
            aria-label="新对话"
            onClick={goHome}
          >
            <Plus size={20} />
          </button>}
        </div>
      </header>

      <main className={`claude-chat ${isInputFocused ? 'keyboard-focused' : ''}`}>
        <div
          ref={timelineRef}
          className="chat-timeline"
          onScroll={handleScroll}
          onWheel={handleWheel}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
        >
          {isDots && (history?.historyError || (!history && historyLoadError)) && <div className="dots-history-status" role="alert">
            <p>{history?.historyError || historyLoadError}</p>
            <button type="button" className="dots-delivery-link" onClick={() => void openTask(activeTaskId)}>重新加载</button>
          </div>}
          {isDots && !history && !historyLoadError && messages.length === 0 &&
            <div className="dots-history-status" role="status">正在同步 Dots 对话…</div>}
          {isDots && history && !history.historyError && messages.length === 0 && !isBusy &&
            <section className="dots-empty">
              <span className="dots-entry-icon"><Bot size={25} aria-hidden /></span>
              <h1>今天想让 Dots 帮你做什么？</h1>
              <p>问个问题，交办新任务，或看看已有任务的进展。</p>
            </section>}
          {/* 更早历史是无缝前插：贴顶继续上拉即加载，不再有分页按钮条，也没有隐藏触发点。
              手机 WebView 没有 wheel 事件，所以同一判定同时挂在 touchmove 上。 */}
          {messages.map((message) => {
            if (isDots && message.dotsDelivery) return <DotsDelivery
              key={message.id} message={{ ...message, dotsDelivery: message.dotsDelivery }} onOpenTask={id => void openTask(id)} />
            if (message.role === 'user') {
              return (
                <div key={message.id} data-message-id={message.id} className="message-bubble-user">
                  {message.attachments && message.attachments.length > 0 && (
                    <div className="message-attachments-row">
                      {message.attachments.map((att) => (
                        <span key={att.name} className="message-attachment-chip">
                          <FileUp size={11} />
                          {att.name}
                        </span>
                      ))}
                    </div>
                  )}
                  {message.text}
                </div>
              )
            }

            return (
              <div key={message.id} data-message-id={message.id} className="message-bubble-assistant">
                {message.acp && (
                  <div className={`acp-run-chip ${message.streaming ? 'running' : ''}`}>
                    <Terminal size={13} />
                    <span>{message.acp.agentName} · ACP</span>
                    {message.streaming && <span className="acp-run-chip-state">{acpStatusLabel(message.acp.status)}</span>}
                    {!message.streaming && message.acp.verificationStatus === 'not_verified' && (
                      <span className="acp-run-chip-state">未验证</span>
                    )}
                  </div>
                )}
                {(message.thinking || (message.tools && message.tools.length > 0) || message.streaming) && (
                  <ProcessPanel thinking={message.thinking} tools={message.tools} activity={message.activity} running={!!message.streaming || (message.id === lastAssistantId && isBusy)} />
                )}

                <RemoteMarkdown text={message.text} images={histories[activeTaskId]?.imageArtifacts} />
                <RemoteImageSummary taskId={activeTaskId} images={imagesByMessage.get(message.id) ?? EMPTY_MESSAGE_IMAGES} />
                <RemoteFileSummary taskId={activeTaskId} files={filesByMessage.get(message.id) ?? EMPTY_MESSAGE_FILES} />
                {(interactionsByMessage.get(message.id) ?? []).map(interaction => (
                  <RemoteConversationInteractionCard
                    key={interaction.id}
                    interaction={interaction}
                    onRespond={answer => respondInteraction(interaction.id, answer)}
                    onCancel={() => cancelInteraction(interaction.id)}
                  />
                ))}
                {message.streaming && message.activity === 'responding' && <span className="streaming-caret response-streaming-caret" aria-label="正在生成回复" />}

                {message.text.trim().length > 0 && (
                  <div className="assistant-actions">
                    <button type="button" className="assistant-action-btn" aria-label="复制" onClick={() => copyMessage(message.text)}>
                      <Copy size={15} />
                    </button>
                    {!isDots && <button type="button" className="assistant-action-btn" aria-label="重试" onClick={() => retryFrom(message.id)}>
                      <Redo2 size={15} />
                    </button>}
                    <button
                      type="button"
                      className={`assistant-action-btn ${feedback[message.id] === 'up' ? 'on' : ''}`}
                      aria-label="有用"
                      onClick={() => toggleFeedback(message.id, 'up')}
                    >
                      <ThumbsUp size={15} />
                    </button>
                    <button
                      type="button"
                      className={`assistant-action-btn ${feedback[message.id] === 'down' ? 'on' : ''}`}
                      aria-label="没用"
                      onClick={() => toggleFeedback(message.id, 'down')}
                    >
                      <ThumbsDown size={15} />
                    </button>
                    {!isDots && message.id === lastAssistantId && (
                      <button type="button" className="assistant-action-btn" aria-label="重新生成" onClick={() => retryFrom(message.id)}>
                        <RotateCcw size={15} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}

          {durable && <div role="status">
            {durable.compacting && <p>Pi Durable 正在压缩上下文</p>}
            {durable.retry && <p>Pi Durable 正在重试：{durable.retry.error}</p>}
            {durable.pendingInputs.map(input => <p key={input.id}>{input.mode === 'steer' ? '引导' : '接续'}已入队：{input.text}</p>)}
          </div>}
          {orphanPendingInteractions.map(interaction => (
            <RemoteConversationInteractionCard
              key={interaction.id}
              interaction={interaction}
              onRespond={answer => respondInteraction(interaction.id, answer)}
              onCancel={() => cancelInteraction(interaction.id)}
            />
          ))}

          {runtime?.pendingActions.map((action) => (
            <div className="approval-card" key={action.toolCallId}>
              <div className="approval-card-head">
                <Sparkles size={16} />
                <span>
                  {action.approvalKind === 'acp' ? 'Agent 请求权限' : '工具执行审批'} · {action.tool}
                </span>
              </div>
              <div className="approval-card-body">{action.summary}</div>
              {action.detail && (
                <div className="approval-card-detail">{action.detail}</div>
              )}
              <div className="approval-card-actions">
                {action.approvalKind === 'acp' ? (
                  // ACP：按钮必须来自 Agent 自己声明的选项（允许一次/始终允许/拒绝…），
                  // 不能伪装成内置工具的「允许一次」，否则会把持久授权降级成一次性。
                  (action.acpPermissionOptions ?? []).map((option) => (
                    <button
                      key={option.optionId}
                      type="button"
                      className={`btn-pill ${option.kind.startsWith('reject') ? 'btn-pill-secondary' : 'btn-pill-primary'}`}
                      title={option.name}
                      onClick={() => void resolveAcpPermission(action.toolCallId, option.optionId)}
                    >
                      {acpOptionLabel(option)}
                    </button>
                  ))
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn-pill btn-pill-secondary"
                      onClick={() => void approve(action.toolCallId, 'deny')}
                    >
                      拒绝
                    </button>
                    <button
                      type="button"
                      className="btn-pill btn-pill-primary"
                      onClick={() => void approve(action.toolCallId, 'allow-once')}
                    >
                      允许一次
                    </button>
                    {action.approvalKind === 'external-write' && (
                      <button
                        type="button"
                        className="btn-pill btn-pill-secondary"
                        onClick={() => void approve(action.toolCallId, 'allow-task-dir')}
                      >
                        允许任务目录
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          ))}

          {!isDots && !isBusy && <div className="chat-disclaimer">MyBuddy is AI and can make mistakes.</div>}
          <div className="chat-bottom-spacer" />
        </div>

        {showScrollBottom && (
          <button
            type="button"
            className="scroll-bottom-btn"
            onClick={scrollToBottom}
            aria-label="回到底部"
          >
            <ArrowDown size={17} />
          </button>
        )}

        <FloatingComposer
          value={text}
          onChange={setText}
          onSend={handleSend}
          sending={sending}
          isBusy={isBusy}
          onAbort={() => void abort()}
          onFocus={handleComposerFocus}
          onBlur={handleComposerBlur}
          placeholder={(() => {
            if (isDots) return '给 MyBuddy Dots 发消息…'
            const agent = bootstrap?.acpAgents?.find(item => item.id === selectedAcpAgentId)
            return agent ? `交给 ${agent.name}（ACP）执行…` : '给 MyBuddy 发送回复…'
          })()}
          effectiveModelId={selectedModelId ?? task?.modelId ?? bootstrap?.defaultModelId ?? null}
        />
      </main>

      <ClaudeDrawer
        open={showDrawer}
        onClose={() => setShowDrawer(false)}
        onNewChat={(spaceId) => useRemoteStore.getState().startNewTask(spaceId)}
        tasks={drawerTasks}
        onSelectTask={(id) => {
          setShowDrawer(false)
          void openTask(id)
        }}
      />

      <AddToChatSheet />
      <PermissionSheet />
      <SelectModelSheet />
      <AcpAgentSheet />

      <DeleteTaskDialog taskId={deleteTarget} onClose={() => setDeleteTarget(null)} />
    </>
  )
}

/* ==========================================================================
   删除任务确认框（抽屉与聊天页共用）
   - 任务正在执行时电脑端会 409，这里提供「停止并删除」：
     先 abort（ACP/内置两条链一起停），再短暂重试删除。
   ========================================================================== */
function DeleteTaskDialog({ taskId, onClose }: { taskId: string | null; onClose: () => void }) {
  const task = useRemoteStore((s) => (taskId ? s.bootstrap?.tasks.find((item) => item.id === taskId) : undefined))
  const deleteTask = useRemoteStore((s) => s.deleteTask)
  const abort = useRemoteStore((s) => s.abort)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [needsStop, setNeedsStop] = useState(false)

  useEffect(() => {
    setDeleting(false)
    setError(null)
    setNeedsStop(task?.busy === true)
  }, [taskId, task?.busy])

  if (!taskId) return null
  const close = () => { if (!deleting) onClose() }
  const busyMessage = /执行|停止|busy|conflict/i

  const run = async (stopFirst: boolean) => {
    if (deleting) return
    setDeleting(true)
    setError(null)
    try {
      if (stopFirst) {
        await abort().catch(() => undefined)
        // abort 是异步的（ACP 子进程要 ~1s 收尾），删除可能仍撞 409：短暂重试
        for (let attempt = 0; attempt < 4; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 700))
          try {
            await deleteTask(taskId)
            onClose()
            return
          } catch (retryError) {
            const message = retryError instanceof Error ? retryError.message : ''
            if (!busyMessage.test(message)) throw retryError
          }
        }
      }
      await deleteTask(taskId)
      onClose()
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : '删除失败，请重试'
      setError(message)
      if (busyMessage.test(message)) setNeedsStop(true)
      setDeleting(false)
      return
    }
    setDeleting(false)
  }

  return (
    <div className="remote-confirm-overlay" role="dialog" aria-modal="true" aria-label="删除任务" onClick={close}>
      <div className="remote-confirm-card" onClick={(event) => event.stopPropagation()}>
        <div className="remote-confirm-title">删除这个任务？</div>
        <div className="remote-confirm-body">「{task?.title ?? '对话'}」会进入电脑端的回收站，可在那里恢复。</div>
        {needsStop && !error && <div className="remote-confirm-hint">该任务正在执行，删除会先停止当前运行。</div>}
        {error && <div className="remote-confirm-error" role="status">{error}</div>}
        <div className="remote-confirm-actions">
          <button type="button" className="remote-confirm-cancel" disabled={deleting} onClick={close}>取消</button>
          <button
            type="button"
            className="remote-confirm-danger"
            disabled={deleting}
            onClick={() => void run(needsStop || task?.busy === true)}
          >
            {deleting ? '删除中…' : needsStop || task?.busy ? '停止并删除' : '删除'}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ==========================================================================
   4. Floating Composer (Claude 1:1 Composite Floating Input Card)
   ========================================================================== */
function FloatingComposer({
  value,
  onChange,
  onSend,
  sending,
  isBusy,
  onAbort,
  placeholder,
  onFocus,
  onBlur,
  effectiveModelId,
}: {
  value: string
  onChange: (text: string) => void
  onSend: () => void
  sending: boolean
  isBusy?: boolean
  onAbort?: () => void
  placeholder: string
  onFocus?: () => void
  onBlur?: () => void
  /** P1 修复：父组件按「手机显式选择 → 任务模型 → 电脑端默认」三层解析后传入 */
  effectiveModelId?: string | null
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const bootstrap = useRemoteStore((s) => s.bootstrap)
  const setAddToChatOpen = useRemoteStore((s) => s.setAddToChatOpen)
  const setModelSheetOpen = useRemoteStore((s) => s.setModelSheetOpen)
  const setPermissionSheetOpen = useRemoteStore(s => s.setPermissionSheetOpen)
  const permissionMode = useRemoteStore(s => s.toolAccessMode)
  const activeTaskId = useRemoteStore(s => s.activeTaskId)
  const isDots = activeTaskId === DOTS_TASK_ID
  const selectedWelcomeMode = useRemoteStore(s => s.selectedWelcomeMode)
  const selectedModePresetId = useRemoteStore(s => s.selectedModePresetId)
  const modes = bootstrap?.taskModes ?? []
  const selectedMode = modes.find(mode => mode.id === selectedWelcomeMode)
  const validNewTaskMode = !!selectedMode?.tags.some(tag => tag.id === selectedModePresetId)
  const isGeneral = (activeTaskId ? bootstrap?.tasks.find(task => task.id === activeTaskId)?.welcomeMode : selectedWelcomeMode) === 'general'
  const effectivePermission = bootstrap?.tasks.find(task => task.id === activeTaskId)?.permissionMode ?? bootstrap?.defaultPermissionMode
  const permissionLabel = permissionMode === 'follow' ? effectivePermission === 'auto' ? '完全访问' : effectivePermission === 'readonly' ? '只读模式' : '默认权限' : permissionMode === 'auto' ? '完全访问' : PERMISSION_NAMES[permissionMode]
  const attachments = useRemoteStore((s) => s.attachments)
  const removeAttachment = useRemoteStore((s) => s.removeAttachment)
  const setAcpSheetOpen = useRemoteStore((s) => s.setAcpSheetOpen)
  const selectedAcpAgentId = useRemoteStore((s) => s.selectedAcpAgentId)
  const acpAgents = bootstrap?.acpAgents ?? []
  const selectedAcpAgent = acpAgents.find((agent) => agent.id === selectedAcpAgentId)
  // 首页也能选 ACP（电脑端会先落任务再起 ACP 进程）；目录为空时隐藏入口
  const acpAvailable = acpAgents.length > 0


  // 胶囊显示当前真正会生效的模型（effectiveModelId 已含任务级解析）；目录缺失时兜底文案
  const modelLabel = useMemo(() => {
    const models = bootstrap?.models ?? []
    const active = effectiveModelId ? models.find((m) => m.id === effectiveModelId) : undefined
    return active?.name ?? '默认模型'
  }, [bootstrap, effectiveModelId])

  // Match the 58px minimum and 160px multiline cap in CSS.
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = '58px'
    const scrollH = el.scrollHeight
    if (scrollH > 58) {
      el.style.height = `${Math.min(scrollH, 160)}px`
    }
  }, [value])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      onSend()
    }
  }

  const hasContent = value.trim().length > 0 || attachments.length > 0

  return (
    <div className="claude-composer-wrapper">
      {!activeTaskId && <NewTaskSetupChips />}
      <div
        className="claude-composer-card"
        onClick={() => textareaRef.current?.focus()}
      >
        {attachments.length > 0 && (
          <div className="composer-attachments-row">
            {attachments.map((att) => (
              <div key={att.id} className="composer-attachment-chip">
                <span className="attachment-chip-name">{att.name}</span>
                <button
                  type="button"
                  className="attachment-chip-del"
                  onClick={(e) => {
                    e.stopPropagation()
                    removeAttachment(att.id)
                  }}
                  aria-label="移除附件"
                >
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="composer-input-area"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onFocus={onFocus}
          onBlur={onBlur}
          onClick={(e) => e.stopPropagation()}
          placeholder={placeholder}
          rows={1}
        />

        <div className="composer-toolbar">
          <div className="composer-toolbar-left">
            <button
              type="button"
              className="composer-circle-btn"
              aria-label="添加附件与设置"
              onClick={(e) => {
                e.stopPropagation()
                setAddToChatOpen(true)
              }}
            >
              <Plus size={18} strokeWidth={2.2} />
            </button>

            {!isDots && <button
              type="button"
              className="composer-model-pill"
              aria-label={`选择模型：${modelLabel}`}
              title={modelLabel}
              onClick={(e) => {
                e.stopPropagation()
                setModelSheetOpen(true)
              }}
            >
              <Sparkles size={17} />
            </button>}
            {!isDots && !isGeneral && <button type="button" className={`composer-permission-pill ${permissionMode === 'auto' || (permissionMode === 'follow' && effectivePermission === 'auto') ? 'full-access' : ''}`} aria-label="权限控制" title={`${permissionMode === 'follow' ? '跟随：' : ''}${permissionLabel}`} onClick={e => { e.stopPropagation(); setPermissionSheetOpen(true) }}>
              <Shield size={17} />
            </button>}
            {!isDots && acpAvailable && (
              <button
                type="button"
                className={`composer-permission-pill composer-acp-pill ${selectedAcpAgentId ? 'acp-active' : ''}`}
                aria-label={`ACP Agent：${selectedAcpAgent?.name ?? '内置 MyBuddy'}`}
                title={selectedAcpAgent ? `ACP · ${selectedAcpAgent.name}` : 'ACP · 内置 MyBuddy'}
                onClick={(e) => { e.stopPropagation(); setAcpSheetOpen(true) }}
              >
                <Terminal size={17} />
              </button>
            )}
          </div>

          <div className="composer-toolbar-right">
            {isBusy ? (
              <button
                type="button"
                className="composer-main-btn stop"
                aria-label="停止"
                onClick={(e) => {
                  e.stopPropagation()
                  onAbort?.()
                }}
              >
                <Square size={13} fill="currentColor" />
              </button>
            ) : (
              <button
                type="button"
                className="composer-main-btn"
                disabled={sending || !hasContent || (!activeTaskId && !validNewTaskMode)}
                onClick={(e) => {
                  e.stopPropagation()
                  onSend()
                }}
                aria-label="发送"
              >
                <ArrowUp size={18} strokeWidth={2.5} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/* ==========================================================================
   Add To Chat Bottom Sheet（附件真实上传 / 权限真实下发）
   ========================================================================== */
/** 与服务端 zod 上限对齐：单附件 base64 ≤ 4,000,000 字符 ≈ 3MB 原始字节 */
const ATTACHMENT_MAX_BYTES = 3_000_000
const ATTACHMENT_MAX_COUNT = 4

function AddToChatSheet() {
  const open = useRemoteStore((s) => s.isAddToChatOpen)
  const setOpen = useRemoteStore((s) => s.setAddToChatOpen)
  const bootstrap = useRemoteStore((s) => s.bootstrap)
  const activeTaskId = useRemoteStore((s) => s.activeTaskId)
  const selectedProjectId = useRemoteStore((s) => s.selectedProjectId)
  const selectedSpaceId = useRemoteStore((s) => s.selectedSpaceId)
  const setTaskSetupSection = useRemoteStore((s) => s.setTaskSetupSection)
  const addAttachment = useRemoteStore((s) => s.addAttachment)
  const attachments = useRemoteStore((s) => s.attachments)

  const cameraInputRef = useRef<HTMLInputElement | null>(null)
  const photoInputRef = useRef<HTMLInputElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const projects = (bootstrap?.projects ?? []).filter((p) => !p.archived)
  // 已有任务里 projectId 只在 create() 时生效：send() 不支持迁移项目，隐藏避免「假动作」
  const inExistingTask = activeTaskId != null

  const selectedProject = projects.find((p) => p.id === selectedProjectId)
  // P1 修复：选文件阶段就做数量/大小校验，与后端 zod 限制闭环，避免发送时 400
  const handleFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    if (attachments.length >= ATTACHMENT_MAX_COUNT) {
      alert(`最多添加 ${ATTACHMENT_MAX_COUNT} 个附件`)
      return
    }
    if (file.size > ATTACHMENT_MAX_BYTES) {
      alert(`「${file.name}」超过 3MB 上限`)
      return
    }
    const reader = new FileReader()
    reader.onload = () => {
      addAttachment({
        id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name: file.name,
        size: file.size,
        dataUrl: typeof reader.result === 'string' ? reader.result : undefined,
      })
      setOpen(false)
    }
    reader.readAsDataURL(file)
    e.target.value = ''
  }

  return (
    <>
      <div
        className={`claude-sheet-backdrop ${open ? 'open' : ''}`}
        onClick={() => setOpen(false)}
      />
      <div className={`claude-sheet ${open ? 'open' : ''}`} data-sheet="add-to-chat" aria-hidden={!open} inert={!open}>
        <div className="claude-sheet-grabber" />
        <div className="claude-sheet-header">
          <button
            type="button"
            className="claude-sheet-close-btn"
            onClick={() => setOpen(false)}
            aria-label="关闭"
          >
            <X size={20} />
          </button>
          <span className="claude-sheet-title">添加附件与设置</span>
        </div>

        {/* Hidden inputs */}
        <input
          type="file"
          ref={cameraInputRef}
          accept="image/*"
          capture="environment"
          style={{ display: 'none' }}
          onChange={handleFile}
        />
        <input
          type="file"
          ref={photoInputRef}
          accept="image/*"
          style={{ display: 'none' }}
          onChange={handleFile}
        />
        <input
          type="file"
          ref={fileInputRef}
          accept="*/*"
          style={{ display: 'none' }}
          onChange={handleFile}
        />

        {/* 3-card grid */}
        <div className="add-to-chat-grid">
          <button
            type="button"
            className="add-to-chat-card"
            onClick={() => cameraInputRef.current?.click()}
          >
            <div className="add-to-chat-icon-wrap">
              <Camera size={22} />
            </div>
            <span className="add-to-chat-card-label">拍照</span>
          </button>

          <button
            type="button"
            className="add-to-chat-card"
            onClick={() => photoInputRef.current?.click()}
          >
            <div className="add-to-chat-icon-wrap">
              <Image size={22} />
            </div>
            <span className="add-to-chat-card-label">图片</span>
          </button>

          <button
            type="button"
            className="add-to-chat-card"
            onClick={() => fileInputRef.current?.click()}
          >
            <div className="add-to-chat-icon-wrap">
              <FileUp size={22} />
            </div>
            <span className="add-to-chat-card-label">文件</span>
          </button>
        </div>

        {/* List options */}
        <div className="add-to-chat-list">
          {!inExistingTask && <button type="button" className="add-to-chat-row" onClick={() => { setOpen(false); setTaskSetupSection('location') }}>
            <div className="add-to-chat-row-left"><div className="add-to-chat-row-icon"><Folder size={18} /></div><div className="add-to-chat-row-info"><span className="add-to-chat-row-title">所属空间</span><span className="add-to-chat-row-subtitle">{selectedSpaceId ? spaceBreadcrumb(bootstrap?.spaces ?? [], selectedSpaceId) : '独立任务'}</span></div></div>
            <ChevronRight size={18} />
          </button>}
          {!inExistingTask && <button type="button" className="add-to-chat-row" onClick={() => { setOpen(false); setTaskSetupSection('project') }}>
            <div className="add-to-chat-row-left"><div className="add-to-chat-row-icon"><Folder size={18} /></div><div className="add-to-chat-row-info"><span className="add-to-chat-row-title">所属项目</span><span className="add-to-chat-row-subtitle">{selectedProject?.name ?? (projects.length ? '不加入项目' : '电脑端暂无项目')}</span></div></div>
            <ChevronRight size={18} />
          </button>}

        </div>
      </div>
    </>
  )
}

const PERMISSION_NAMES = { follow: '跟随电脑 / 当前任务', ask: '默认权限', readonly: '只读模式', auto: '允许完全访问' } as const

function PermissionSheet() {
  const open = useRemoteStore(s => s.isPermissionSheetOpen)
  const setOpen = useRemoteStore(s => s.setPermissionSheetOpen)
  const mode = useRemoteStore(s => s.toolAccessMode)
  const setMode = useRemoteStore(s => s.setToolAccessMode)
  const descriptions = { follow: '新对话使用电脑端默认权限，已有对话沿用任务权限。', ask: '敏感操作在执行前请求确认。', readonly: '仅允许读取与分析，不修改文件或执行命令。', auto: '允许直接执行更多操作，包括文件修改或外部执行。' }
  return <>
    <div className={`claude-sheet-backdrop ${open ? 'open' : ''}`} onClick={() => setOpen(false)} />
    <div className={`claude-sheet remote-permission-sheet ${open ? 'open' : ''}`} data-sheet="permission" aria-hidden={!open} inert={!open}>
      <div className="claude-sheet-grabber" />
      <div className="claude-sheet-header"><button className="claude-sheet-close-btn" onClick={() => setOpen(false)} aria-label="关闭权限控制"><X size={20} /></button><span className="claude-sheet-title">权限控制</span></div>
      <div className="permission-options" role="radiogroup" aria-label="权限模式">
        {(Object.keys(PERMISSION_NAMES) as Array<keyof typeof PERMISSION_NAMES>).map(value => <button key={value} role="radio" aria-checked={mode === value} className="permission-option" onClick={() => {
          if (value === 'auto' && !window.confirm('确认允许完全访问？\nAI 可以直接执行更多操作，包括文件修改或外部执行。仅在信任当前任务时使用。')) return
          setMode(value); setOpen(false)
        }}><span><strong>{PERMISSION_NAMES[value]}</strong><small>{descriptions[value]}</small></span>{mode === value && <Check size={18} />}</button>)}
      </div>
      <p className="permission-sheet-note">选择后随下一条消息应用，提交成功后恢复“跟随”。</p>
    </div>
  </>
}

/* ==========================================================================
   Select Model Bottom Sheet（数据来自 /v1/bootstrap 的真实模型目录）
   ========================================================================== */
function SelectModelSheet() {
  const open = useRemoteStore((s) => s.isModelSheetOpen)
  const setOpen = useRemoteStore((s) => s.setModelSheetOpen)
  const selectedModelId = useRemoteStore((s) => s.selectedModelId)
  const setSelectedModelId = useRemoteStore((s) => s.setSelectedModelId)
  const bootstrap = useRemoteStore((s) => s.bootstrap)
  const activeTaskId = useRemoteStore((s) => s.activeTaskId)
  const refreshModels = useRemoteStore((s) => s.refreshModels)
  const client = useRemoteStore((s) => s.client)
  const [managing, setManaging] = useState(false)
  const [settingsModels, setSettingsModels] = useState<Awaited<ReturnType<NonNullable<typeof client>['modelSettings']>>>([])
  const [settingsBusy, setSettingsBusy] = useState(false)
  const [settingsError, setSettingsError] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null)

  const models = bootstrap?.models ?? []
  const defaultModel = models.find((m) => m.id === bootstrap?.defaultModelId)
  // P1 修复：跟随档说明按三层解析展示——已有任务先看任务自身模型，新任务看电脑端默认
  const taskModel = activeTaskId
    ? bootstrap?.tasks.find((t) => t.id === activeTaskId)?.modelId
    : undefined
  const followModel = models.find((m) => m.id === (taskModel ?? bootstrap?.defaultModelId))
  const followDesc = activeTaskId
    ? (taskModel ? `任务当前：${followModel?.name ?? taskModel}` : defaultModel ? `默认：${defaultModel.name}` : '使用电脑端设置的默认模型')
    : (defaultModel ? `默认：${defaultModel.name}` : '使用电脑端设置的默认模型')

  const handleSelect = (id: string | null) => {
    setSelectedModelId(id)
    setOpen(false)
  }

  const refresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    setRefreshNotice(null)
    try {
      const { errors } = await refreshModels()
      if (errors.length) setRefreshNotice(`部分 Provider 刷新失败：${errors.map(error => `${error.providerId}（${error.message}）`).join('；')}`)
    } catch (error) {
      setRefreshNotice(`刷新模型失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setRefreshing(false)
    }
  }

  const openSettings = async () => {
    setManaging(true)
    setSettingsBusy(true)
    setSettingsError(null)
    try {
      if (!client) throw new Error('未连接到电脑端')
      setSettingsModels(await client.modelSettings())
    } catch (error) {
      setSettingsError(`加载模型设置失败：${error instanceof Error ? error.message : String(error)}`)
    } finally { setSettingsBusy(false) }
  }

  const toggleSetting = async (id: string, enabled: boolean) => {
    if (!client || settingsBusy) return
    setSettingsBusy(true)
    setSettingsError(null)
    try {
      const updated = await client.setModelEnabled(id, enabled)
      setSettingsModels(updated)
      useRemoteStore.setState(state => ({
        bootstrap: state.bootstrap ? { ...state.bootstrap, models: updated.filter(m => m.enabled && m.available).map(({ enabled: _enabled, available: _available, ...model }) => model) } : null,
        selectedModelId: state.selectedModelId && !updated.some(m => m.id === state.selectedModelId && m.enabled && m.available) ? null : state.selectedModelId,
      }))
    } catch (error) {
      setSettingsError(`保存模型设置失败：${error instanceof Error ? error.message : String(error)}`)
    } finally { setSettingsBusy(false) }
  }

  const modelDesc = (m: (typeof models)[number]) => {
    const parts: string[] = [m.vendor]
    if (m.contextWindow) parts.push(`${Math.round(m.contextWindow / 1000)}K 上下文`)
    if (m.supportsReasoning) parts.push('深度思考')
    if (m.supportsImages) parts.push('支持图片')
    return parts.join(' · ')
  }

  return (
    <>
      <div
        className={`claude-sheet-backdrop ${open ? 'open' : ''}`}
        onClick={() => setOpen(false)}
      />
      <div className={`claude-sheet ${open ? 'open' : ''}`} data-sheet="model" aria-hidden={!open} inert={!open}>
        <div className="claude-sheet-grabber" />
        <div className="claude-sheet-header">
          <button
            type="button"
            className="claude-sheet-close-btn"
            onClick={() => setOpen(false)}
            aria-label="关闭"
          >
            <X size={20} />
          </button>
          <span className="claude-sheet-title">{managing ? '模型启用设置' : 'Select model'}</span>
        </div>

        {managing ? <div className="select-model-group">
          <button type="button" className="add-to-chat-row" onClick={() => setManaging(false)}>返回选择模型</button>
          {settingsError && <div role="alert" style={{ padding: '8px 16px' }}>{settingsError} <button type="button" onClick={() => void openSettings()}>重试</button></div>}
          {settingsBusy && <div role="status" style={{ padding: '8px 16px' }}>正在处理…</div>}
          {settingsModels.map(model => <button key={model.id} type="button" className="select-model-item" role="switch" aria-checked={model.enabled} disabled={settingsBusy} onClick={() => void toggleSetting(model.id, !model.enabled)}>
            <div className="select-model-info"><span className="select-model-name">{model.name}</span><span className="select-model-desc">{model.vendor}{model.available ? '' : ' · 电脑端未认证或不可用'}</span></div>
            <span>{model.enabled ? '已启用' : '已关闭'}</span>
          </button>)}
        </div> : <div className="select-model-group">
          <button type="button" className="add-to-chat-row" onClick={() => void openSettings()}>管理模型启用状态 <ChevronRight size={18} /></button>
          <button type="button" className="add-to-chat-row" onClick={() => void refresh()} disabled={refreshing}>
            <div className="add-to-chat-row-left">
              <div className="add-to-chat-row-icon"><RotateCcw size={18} /></div>
              <div className="add-to-chat-row-info">
                <span className="add-to-chat-row-title">{refreshing ? '正在刷新模型…' : '刷新电脑端模型'}</span>
                <span className="add-to-chat-row-subtitle">从已登录 Provider 获取最新目录</span>
              </div>
            </div>
            <ChevronRight size={18} />
          </button>
          {refreshNotice && <div role="status" style={{ padding: '8px 16px', fontSize: '13px', color: 'var(--fg-muted)' }}>{refreshNotice}</div>}
          <button
            type="button"
            className={`select-model-item ${selectedModelId === null ? 'active' : ''}`}
            onClick={() => handleSelect(null)}
          >
            <div className="select-model-info">
              <div className="select-model-title-row">
                <span className="select-model-name">{activeTaskId ? '跟随任务 / 电脑默认' : '跟随电脑默认'}</span>
              </div>
              <span className="select-model-desc">{followDesc}</span>
            </div>
            {selectedModelId === null && <Check size={20} className="select-model-check" strokeWidth={2.5} />}
          </button>

          {models.map((m) => {
            const active = selectedModelId === m.id
            return (
              <button
                key={m.id}
                type="button"
                className={`select-model-item ${active ? 'active' : ''}`}
                onClick={() => handleSelect(m.id)}
              >
                <div className="select-model-info">
                  <div className="select-model-title-row">
                    <span className="select-model-name">{m.name}</span>
                    {m.id === bootstrap?.defaultModelId && <span className="select-model-badge">默认</span>}
                  </div>
                  <span className="select-model-desc">{modelDesc(m)}</span>
                </div>
                {active && <Check size={20} className="select-model-check" strokeWidth={2.5} />}
              </button>
            )
          })}

          {models.length === 0 && (
            <div style={{ padding: '18px 16px', fontSize: '13px', color: 'var(--fg-muted)' }}>
              暂未获取到电脑端模型目录，稍后下拉刷新后重试。
            </div>
          )}
        </div>}
      </div>
    </>
  )
}

/* ==========================================================================
   ACP Agent Bottom Sheet（数据来自 /v1/bootstrap.acpAgents，即电脑端 ACP 目录）
   ========================================================================== */
function AcpAgentSheet() {
  const open = useRemoteStore((s) => s.isAcpSheetOpen)
  const setOpen = useRemoteStore((s) => s.setAcpSheetOpen)
  const selectedAcpAgentId = useRemoteStore((s) => s.selectedAcpAgentId)
  const setSelectedAcpAgentId = useRemoteStore((s) => s.setSelectedAcpAgentId)
  const acpNewSession = useRemoteStore((s) => s.acpNewSession)
  const setAcpNewSession = useRemoteStore((s) => s.setAcpNewSession)
  const setAcpAgentPolicy = useRemoteStore((s) => s.setAcpAgentPolicy)
  const [policyBusy, setPolicyBusy] = useState(false)
  const refreshAcpAgents = useRemoteStore((s) => s.refreshAcpAgents)
  const bootstrap = useRemoteStore((s) => s.bootstrap)
  const [refreshing, setRefreshing] = useState(false)

  const agents = bootstrap?.acpAgents ?? []

  const select = (id: string | null) => {
    setSelectedAcpAgentId(id)
    setOpen(false)
  }

  const refresh = async () => {
    if (refreshing) return
    setRefreshing(true)
    try { await refreshAcpAgents() } finally { setRefreshing(false) }
  }

  return (
    <>
      <div className={`claude-sheet-backdrop ${open ? 'open' : ''}`} onClick={() => setOpen(false)} />
      <div className={`claude-sheet ${open ? 'open' : ''}`} data-sheet="acp" aria-hidden={!open} inert={!open}>
        <div className="claude-sheet-grabber" />
        <div className="claude-sheet-header">
          <button type="button" className="claude-sheet-close-btn" onClick={() => setOpen(false)} aria-label="关闭">
            <X size={20} />
          </button>
          <span className="claude-sheet-title">ACP Agent</span>
        </div>

        <div className="select-model-group">
          <button
            type="button"
            className={`select-model-item ${selectedAcpAgentId === null ? 'active' : ''}`}
            onClick={() => select(null)}
          >
            <div className="select-model-info">
              <div className="select-model-title-row">
                <span className="select-model-name">内置 MyBuddy（默认）</span>
              </div>
              <span className="select-model-desc">在本机模型上执行，支持模型选择与工具审批</span>
            </div>
            {selectedAcpAgentId === null && <Check size={20} className="select-model-check" strokeWidth={2.5} />}
          </button>

          {agents.map((agent) => {
            const active = selectedAcpAgentId === agent.id
            const disabled = !agent.available
            return (
              <button
                key={agent.id}
                type="button"
                className={`select-model-item ${active ? 'active' : ''}`}
                disabled={disabled}
                title={agent.detail}
                onClick={() => { if (!disabled) select(agent.id) }}
              >
                <div className="select-model-info">
                  <div className="select-model-title-row">
                    <span className="select-model-name">{agent.name}</span>
                    <span className="select-model-badge">ACP</span>
                    {disabled && <span className="select-model-badge">电脑端未就绪</span>}
                  </div>
                  <span className="select-model-desc">
                    {agent.detail || agent.commandLabel}
                    {agent.configOptionNames.length ? ` · ${agent.configOptionNames.join(' / ')}` : ''}
                    {agent.permissionPolicy === 'auto-allow'
                      ? ' · 权限：自动允许（不再打断）'
                      : agent.permissionPolicy === 'auto-deny'
                        ? ' · 权限：自动拒绝'
                        : ' · 权限：每次询问'}
                  </span>
                </div>
                {active && <Check size={20} className="select-model-check" strokeWidth={2.5} />}
              </button>
            )
          })}

          {agents.length === 0 && (
            <div style={{ padding: '18px 16px', fontSize: '13px', color: 'var(--fg-muted)' }}>
              电脑端没有可用的 ACP Agent。请在电脑端「设置 → ACP 管理」启用并安装对应 CLI 后点下方刷新。
            </div>
          )}

          {/* 权限策略：直接写电脑端设置，之后这个 Agent 不再逐条弹审批 */}
          {selectedAcpAgentId && (() => {
            const current = agents.find((agent) => agent.id === selectedAcpAgentId)
            const policy: RemoteAcpPermissionPolicy = current?.permissionPolicy ?? 'ask'
            const options: Array<{ value: RemoteAcpPermissionPolicy; title: string; desc: string }> = [
              { value: 'ask', title: '每次询问', desc: '每次都弹审批卡片（默认）' },
              { value: 'auto-allow', title: '自动允许', desc: '不再打断；电脑端按 Agent 的 allow 选项放行并留痕' },
              { value: 'auto-deny', title: '自动拒绝', desc: '只读分析场景：所有权限请求自动拒绝' },
            ]
            return (
              <div className="acp-policy-block">
                <div className="acp-policy-title">权限策略 · {current?.name ?? selectedAcpAgentId}</div>
                {options.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    className={`add-to-chat-row acp-policy-row ${policy === option.value ? 'acp-policy-row-on' : ''}`}
                    disabled={policyBusy}
                    aria-pressed={policy === option.value}
                    onClick={async () => {
                      if (policyBusy || policy === option.value) return
                      setPolicyBusy(true)
                      try {
                        await setAcpAgentPolicy(selectedAcpAgentId, option.value)
                      } catch (error) {
                        alert(`设置失败：${error instanceof Error ? error.message : String(error)}`)
                      } finally {
                        setPolicyBusy(false)
                      }
                    }}
                  >
                    <div className="add-to-chat-row-left">
                      <div className="add-to-chat-row-icon"><Shield size={18} /></div>
                      <div className="add-to-chat-row-info">
                        <span className="add-to-chat-row-title">{option.title}</span>
                        <span className="add-to-chat-row-subtitle">{option.desc}</span>
                      </div>
                    </div>
                    {policy === option.value ? <Check size={18} /> : <ChevronRight size={18} />}
                  </button>
                ))}
              </div>
            )
          })()}

          <button type="button" className="add-to-chat-row" onClick={() => void refresh()} disabled={refreshing}>
            <div className="add-to-chat-row-left">
              <div className="add-to-chat-row-icon"><RotateCcw size={18} /></div>
              <div className="add-to-chat-row-info">
                <span className="add-to-chat-row-title">{refreshing ? '正在重新探测…' : '重新探测电脑端 ACP'}</span>
                <span className="add-to-chat-row-subtitle">安装/更新 CLI 后使用</span>
              </div>
            </div>
            <ChevronRight size={18} />
          </button>

          {/* ACP 进程每轮都会新起，但会话上下文默认续接；这里给出「下一轮清空上下文」的一次性开关 */}
          {selectedAcpAgentId && (
            <button
              type="button"
              className={`add-to-chat-row ${acpNewSession ? 'acp-new-session-on' : ''}`}
              aria-pressed={acpNewSession}
              onClick={() => setAcpNewSession(!acpNewSession)}
            >
              <div className="add-to-chat-row-left">
                <div className="add-to-chat-row-icon"><RotateCcw size={18} /></div>
                <div className="add-to-chat-row-info">
                  <span className="add-to-chat-row-title">
                    {acpNewSession ? '下一轮：开新会话（已开启）' : '下一轮：开新会话'}
                  </span>
                  <span className="add-to-chat-row-subtitle">
                    {acpNewSession ? '将丢弃该任务里本 Agent 的上下文，仅本轮生效' : '默认自动续接上次会话上下文'}
                  </span>
                </div>
              </div>
              {acpNewSession ? <Check size={18} /> : <ChevronRight size={18} />}
            </button>
          )}
        </div>
      </div>
    </>
  )
}

/* ==========================================================================
   5. Process Panel — 思考过程 + 工具调用合并为一个折叠面板
   ========================================================================== */
function ProcessPanel({ thinking, tools, activity, running = false }: {
  thinking?: string
  tools?: Array<{ id: string; tool: string; summary: string; detail?: string; output?: string; status: string }>
  running?: boolean
  activity?: 'thinking' | 'responding' | 'tool'
}) {
  const toolList = tools ?? []
  const anyRunning = running || toolList.some((t) => t.status === 'running' || t.status === 'pending')
  const anyError = toolList.some((t) => t.status === 'error')
  const [open, setOpen] = useState(false)
  const thinkingRef = useRef<HTMLDivElement>(null)
  const followThinking = useRef(true)
  const thinkingActive = running && activity === 'thinking'
  useLayoutEffect(() => {
    const node = thinkingRef.current
    if (node && followThinking.current && thinkingActive) node.scrollTop = node.scrollHeight
  }, [thinking, open, thinkingActive])
  const toggle = () => { followThinking.current = true; setOpen(value => !value) }

  if (!thinking && toolList.length === 0 && !running) return null

  const runningCount = toolList.filter((t) => t.status === 'running').length
  const successCount = toolList.filter((t) => t.status === 'success').length

  const activeTool = toolList.find((tool) => tool.status === 'running')
  const title = activeTool
    ? activeTool.tool === 'request_user_input' ? '等待用户回答…' : `正在执行 ${activeTool.tool}…`
    : running ? activity === 'thinking' ? '正在思考…' : activity === 'responding' ? '正在生成回复…' : '等待模型响应…'
      : thinking ? '思考记录' : toolList.length ? `调用了 ${toolList.length} 个工具` : '等待回复…'

  return (
    <div className={`process-panel ${open ? 'open' : ''} ${anyRunning ? 'running' : anyError ? 'error' : 'success'}`} aria-busy={anyRunning}>
      <div
        className="process-panel-header"
        aria-expanded={open}
        onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle() } }}
        onClick={toggle}
        role="button"
        tabIndex={0}
      >
        <div className="process-panel-left">
          {anyRunning ? <LoaderCircle size={13} className="process-panel-icon process-spinner" /> : <Sparkles size={13} className="process-panel-icon" />}
          <span className="process-panel-title" role="status">{title}</span>
          {toolList.length > 0 && (
            <span className="process-panel-sub">
              {anyRunning ? `运行中 ${runningCount}/${toolList.length}` : `完成 ${successCount}/${toolList.length}`}
            </span>
          )}
        </div>
        <div className="process-panel-right">
          {toolList.length > 0 && (
            <span className={`tool-card-status ${anyRunning ? 'running' : anyError ? 'error' : 'success'}`}>
              {anyRunning ? '运行中' : anyError ? '包含错误' : '完成'}
            </span>
          )}
          <ChevronDown className="process-panel-chevron" size={14} />
        </div>
      </div>

      {/* 这里原本有一段“实时思考预览”：它会在思考阶段从 0 长到 208px、思考结束后又收回 0，
          高度变化发生在**回答上方**，于是整条时间轴被反复推开/拉回 —— 这就是长对话“自己乱跳”
          的主因。预览删除，思考内容只在用户主动展开的面板里（300px 内部滚动）。 */}

      <AnimatedDisclosure open={open}>
        <div className="process-panel-body">
          {thinking && (
            <div className="process-thinking" ref={node => {
              thinkingRef.current = node
              if (node && thinkingActive && followThinking.current) node.scrollTop = node.scrollHeight
            }} onScroll={event => {
              const node = event.currentTarget
              followThinking.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24
            }}>
              <div className="process-section-label">思考过程</div>
              {thinking}{thinkingActive && <span className="streaming-caret" aria-hidden="true" />}
            </div>
          )}
          {toolList.map((tool) => (
            <ClaudeToolCard key={tool.id} tool={tool} />
          ))}
        </div>
      </AnimatedDisclosure>
    </div>
  )
}

/* ==========================================================================
   7. Claude Sidebar Drawer (Space-grouped Task Tree & User Profile)
   ========================================================================== */
function ClaudeDrawer({
  open,
  onClose,
  onNewChat,
  tasks,
  onSelectTask,
}: {
  open: boolean
  onClose: () => void
  onNewChat: (spaceId?: string) => void
  tasks: RemoteTaskSummary[]
  onSelectTask: (id: string) => void
}) {
  const taskModes = useRemoteStore((state) => state.bootstrap?.taskModes)
  const setConnectionSettingsOpen = useRemoteStore((state) => state.setConnectionSettingsOpen)
  const spaces = useRemoteStore((state) => state.bootstrap?.spaces)
  const activeTaskId = useRemoteStore((state) => state.activeTaskId)
  const notifications = useRemoteStore((state) => state.notifications)
  const readNotification = useRemoteStore((state) => state.readNotification)
  const showNotifications = useRemoteStore((state) => state.isNotificationsOpen)
  const setShowNotifications = useRemoteStore((state) => state.setNotificationsOpen)
  const unreadCount = notifications.filter((notice) => !notice.readAt).length
  const serverConfig = useRemoteStore((state) => state.serverConfig)
  const activeServer = useRemoteStore((state) => state.activeServer)
  const connection = useRemoteStore((state) => state.connection)
  const switchServer = useRemoteStore((state) => state.switchServer)
  const [showServerPicker, setShowServerPicker] = useState(false)
  /**
   * 展开集合：默认全部收起（与桌面侧栏一致），只记录用户显式展开过的 spaceId。
   * 不用「收起集合」：那样无法区分「用户主动收起」和「默认未展开」，默认值会随历史状态漂移。
   */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())

  const groups = useMemo(() => buildSpaceTaskGroups(spaces ?? [], tasks), [spaces, tasks])

  const toggleSpace = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const renderTask = (task: RemoteTaskSummary, depth: number) => {
    const dot = taskStatusDot(task, localDoneAckAt(task.id))
    return (
      <button
        key={task.id}
        type="button"
        className={`drawer-item-btn ${task.id === activeTaskId ? 'active' : ''}`}
        style={{ paddingLeft: 12 + depth * 18 }}
        onClick={() => onSelectTask(task.id)}
      >
        <span className="drawer-task-row">
          <span className="drawer-task-title">{task.title}</span>
          {dot && (
            <span
              className={`task-status-dot task-status-dot--${dot}`}
              role="img"
              aria-label={taskDotLabel(dot)}
              title={taskDotLabel(dot)}
            />
          )}
        </span>
        <span className="task-mode-label">{taskModeLabel(task, taskModes)}</span>
      </button>
    )
  }

  const renderSpace = (node: SpaceGroupNode, depth: number): React.ReactNode => {
    // 默认收起：只有用户在本次会话里显式展开过的空间才展开
    const isCollapsed = !expanded.has(node.space.id)
    return (
      <div key={node.space.id} className="drawer-space">
        <div className="drawer-space-row">
        <button
          type="button"
          className="drawer-space-header"
          style={{ paddingLeft: 12 + depth * 18 }}
          onClick={() => toggleSpace(node.space.id)}
          aria-expanded={!isCollapsed}
        >
          {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
          <Folder size={15} className="drawer-space-icon" />
          <span className="drawer-space-name">{node.space.name}</span>
          {node.totalTasks > 0 && <span className="drawer-space-count">{node.totalTasks}</span>}
        </button>
        <button type="button" className="drawer-space-new-task" aria-label={`在 ${node.space.name} 中新建任务`}
          title={node.space.pathMissing ? '文件夹不可用，请在电脑端修复' : `在 ${node.space.name} 中新建任务`}
          disabled={node.space.pathMissing} onClick={() => onNewChat(node.space.id)}><Plus size={18} /></button>
        </div>
        <AnimatedDisclosure open={!isCollapsed}>
          <div className="drawer-space-children">
            {node.children.map((child) => renderSpace(child, depth + 1))}
            {node.tasks.map((task) => renderTask(task, depth + 1))}
            {node.totalTasks === 0 && node.children.length === 0 && (
              <div className="drawer-space-empty" style={{ paddingLeft: 12 + (depth + 1) * 18 }}>暂无任务</div>
            )}
          </div>
        </AnimatedDisclosure>
      </div>
    )
  }

  return (
    <>
      <div
        className={`drawer-backdrop ${open ? 'open' : ''}`}
        onClick={onClose}
      />
      <aside className={`claude-drawer ${open ? 'open' : ''}`} aria-hidden={!open} inert={!open}>
        <div className="drawer-top-bar">
          <div className="header-brand">
            <MyBuddyIcon className="header-brand-icon" size={18} />
            <span>Mybuddy</span>
          </div>
          <button type="button" className="drawer-new-chat-btn" onClick={() => onNewChat()}>
            <Plus size={14} /> 新对话
          </button>
        </div>

        {/* 方案 A：侧边栏顶部常驻电脑切换条 */}
        <div className="drawer-server-bar">
          <button
            type="button"
            className={`drawer-server-card ${showServerPicker ? 'expanded' : ''}`}
            onClick={() => setShowServerPicker(!showServerPicker)}
            aria-expanded={showServerPicker}
            title="点击切换连接的电脑"
          >
            <div className="drawer-server-icon">
              {activeServer?.channel === 'tailscale' ? <Globe size={15} /> : <Cloud size={15} />}
            </div>
            <div className="drawer-server-main">
              <span className="drawer-server-name">{activeServer?.name ?? '未选择电脑'}</span>
              <span className="drawer-server-meta">
                <span className={`drawer-server-status-dot dot-${connection}`} />
                {connection === 'connected' ? '在线' : connection === 'connecting' ? '连接中' : '离线'} · {activeServer?.channel === 'tailscale' ? 'Tailscale' : 'Cloudflare'}
              </span>
            </div>
            <ChevronDown size={14} className={`drawer-server-arrow ${showServerPicker ? 'rotated' : ''}`} />
          </button>

          <AnimatedDisclosure open={showServerPicker}>
            <div className="drawer-server-dropdown">
              <div className="drawer-server-list">
                {serverConfig.servers.map((srv) => {
                  const isCurrent = srv.id === activeServer?.id
                  return (
                    <button
                      key={srv.id}
                      type="button"
                      className={`drawer-server-option ${isCurrent ? 'active' : ''}`}
                      onClick={async () => {
                        setShowServerPicker(false)
                        if (!isCurrent) {
                          onClose()
                          await switchServer(srv.id)
                        }
                      }}
                    >
                      <span className="drawer-server-opt-icon">
                        {srv.channel === 'tailscale' ? <Globe size={14} /> : <Cloud size={14} />}
                      </span>
                      <span className="drawer-server-opt-text">
                        <span className="drawer-server-opt-name">{srv.name}</span>
                        <span className="drawer-server-opt-sub">
                          {srv.channel === 'tailscale' ? 'Tailscale' : 'Cloudflare'} · {srv.baseUrl.replace(/^https?:\/\//, '')}
                        </span>
                      </span>
                      {isCurrent && <Check size={14} className="drawer-server-check" />}
                    </button>
                  )
                })}
              </div>
              <button
                type="button"
                className="drawer-server-manage-btn"
                onClick={() => {
                  setShowServerPicker(false)
                  onClose()
                  setConnectionSettingsOpen(true)
                }}
              >
                <Plus size={14} /> 添加或管理电脑…
              </button>
            </div>
          </AnimatedDisclosure>
        </div>

        <DotsEntry placement="drawer" onOpen={onSelectTask} />

        <div className="drawer-task-groups">
          {groups.roots.length > 0 && <div className="drawer-group-title">空间任务</div>}
          {groups.roots.map((node) => renderSpace(node, 0))}

          {groups.standalone.length > 0 && (
            <>
              <div className="drawer-group-title">独立任务</div>
              {groups.standalone.map((task) => renderTask(task, 0))}
            </>
          )}

          {groups.roots.length === 0 && groups.standalone.length === 0 && (
            <div style={{ color: 'var(--fg-muted)', fontSize: '13px', padding: '20px 10px' }}>
              暂无历史对话
            </div>
          )}
        </div>

        <div className="drawer-footer">
          <div className="drawer-user-pill">
            <div className="drawer-user-avatar">人</div>
            <span className="drawer-user-name">人类指挥官</span>
          </div>
          <div className="drawer-footer-actions">
            <button
              type="button"
              className="header-icon-btn header-badge-btn"
              aria-label="通知"
              onClick={() => setShowNotifications(!showNotifications)}
            >
              <Bell size={17} />
              {unreadCount > 0 && (
                <span className="notification-count-badge">{unreadCount}</span>
              )}
            </button>
            <button
              type="button"
              className="header-icon-btn"
              aria-label="连接设置"
              onClick={() => { onClose(); setConnectionSettingsOpen(true) }}
            >
              <Settings size={17} />
            </button>
          </div>
        </div>

        <AnimatedDisclosure open={showNotifications} floating>
          <NotificationsOverlay
            notifications={notifications}
            onClose={() => setShowNotifications(false)}
            onSelect={async (notice) => {
              const client = useRemoteStore.getState().client
              setShowNotifications(false)
              await readNotification(notice.id)
              if (useRemoteStore.getState().client !== client) return
              if (notice.taskId) {
                onClose()
                onSelectTask(notice.taskId)
              }
            }}
          />
        </AnimatedDisclosure>
      </aside>
    </>
  )
}

/* ==========================================================================
   8. Notifications Dropdown
   ========================================================================== */
function NotificationsOverlay({
  notifications,
  onClose,
  onSelect,
}: {
  notifications: Array<{ id: string; title: string; body?: string; createdAt: number; taskId?: string; readAt?: number | null }>
  onClose: () => void
  onSelect: (notice: any) => void
}) {
  const readAllNotifications = useRemoteStore((state) => state.readAllNotifications)
  const clearAllNotifications = useRemoteStore((state) => state.clearAllNotifications)
  const unreadCount = notifications.filter((n) => !n.readAt).length

  return (
    <div className="notifications-card">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '4px 6px 10px', borderBottom: '1px solid var(--border-subtle)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="notifications-title" style={{ padding: 0 }}>通知</span>
          {unreadCount > 0 ? (
            <span style={{ fontSize: '11px', color: 'var(--accent)', fontWeight: 600, backgroundColor: 'var(--accent-soft)', padding: '1px 6px', borderRadius: 999 }}>
              {unreadCount} 条新通知
            </span>
          ) : (
            <span style={{ fontSize: '11px', color: 'var(--fg-muted)' }}>
              全部已读
            </span>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {unreadCount > 0 && (
            <button
              type="button"
              className="btn-action-notice read-all"
              onClick={() => void readAllNotifications()}
            >
              全部已读
            </button>
          )}
          {notifications.length > 0 && (
            <button
              type="button"
              className="btn-action-notice clear-all"
              onClick={() => void clearAllNotifications()}
            >
              全部清理
            </button>
          )}
          <button type="button" className="header-icon-btn" style={{ width: 28, height: 28 }} onClick={onClose} aria-label="关闭通知">
            <X size={15} />
          </button>
        </div>
      </div>
      {notifications.length === 0 ? (
        <div style={{ padding: '24px 10px', textAlign: 'center', fontSize: '13px', color: 'var(--fg-muted)' }}>
          暂无通知
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 6 }}>
          {notifications.map((n) => {
            const isUnread = !n.readAt
            return (
              <button
                key={n.id}
                type="button"
                className={`notification-row ${isUnread ? 'unread' : ''}`}
                onClick={() => onSelect(n)}
              >
                <div className="notice-title-row">
                  {isUnread && <span className="notice-unread-dot" title="新通知" />}
                  <strong>{n.title}</strong>
                </div>
                {n.body && <span>{n.body}</span>}
                <time>{new Date(n.createdAt).toLocaleTimeString()}</time>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )
}

/* ==========================================================================
   Helpers & SVG Marks
   ========================================================================== */
function pickGreeting(): string {
  const hour = new Date().getHours()
  if (hour < 5) return '深夜了，还在忙什么呢？'
  if (hour < 11) return '早上好，今天想做什么？'
  if (hour < 14) return '中午好，需要帮点什么？'
  if (hour < 18) return '下午好，继续推进任务吧。'
  if (hour < 22) return '晚上好，今天进展如何？'
  return '夜深了，休息还是再战？'
}

function formatRelativeTime(timestamp: number): string {
  // 与桌面端同一条规则：未知（缺失/0/NaN）渲染成「—」，不要算出「1970/1/1」之类的假日期。
  const at = activityTimeOrUndefined(timestamp)
  if (at === undefined) return '—'
  const diff = Date.now() - at
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes}分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}小时前`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}天前`
  return new Date(at).toLocaleDateString()
}
