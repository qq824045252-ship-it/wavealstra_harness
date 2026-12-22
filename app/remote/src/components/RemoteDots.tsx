import { useMemo } from 'react'
import { Dots, ChevronRight } from '../icons'
import type { RemoteFileArtifact, RemoteHistoryMessage, RemoteImageArtifact } from '@mybuddy/shared'
import { taskDotLabel, taskStatusDot } from '../lib/taskStatusDot'
import { localDoneAckAt, useRemoteStore } from '../store/remoteStore'
import { RemoteMarkdown } from './RemoteMarkdown'
import { RemoteFileSummary } from './RemoteFiles'
import { extractDotsCardFromMarkdown, hasDotsCardMarker } from '../../../../src/shared/dots-resident-card'
import { DotsResidentCard } from '../../../../src/renderer/src/components/dots/DotsResidentCard'

export function DotsEntry({ placement, onOpen }: { placement: 'home' | 'drawer'; onOpen: (id: string) => void }) {
  const dots = useRemoteStore(state => state.bootstrap?.dots)
  const active = useRemoteStore(state => !!dots && state.activeTaskId === dots.id)
  const busy = useRemoteStore(state => dots ? state.runtimes[dots.id]?.busy : undefined)
  if (!dots) return null
  const status = taskStatusDot({ ...dots, busy: busy ?? dots.busy }, localDoneAckAt(dots.id))

  return <button type="button" className={`dots-entry dots-entry--${placement}`}
    aria-current={active ? 'page' : undefined} onClick={() => onOpen(dots.id)}>
    <span className="dots-entry-icon"><Dots size={21} /></span>
    <span className="dots-entry-label">
      <strong>MyBuddy Dots</strong>
      {placement === 'home' && <span>问问题、交办和跟进任务</span>}
    </span>
    {status && <span className={`task-status-dot task-status-dot--${status}`} role="img" aria-label={taskDotLabel(status)} />}
    <ChevronRight size={17} aria-hidden />
  </button>
}

/** Dots 消息正文：带隐藏卡片标记时渲染固定卡片，其余照旧走 Markdown（与桌面 DotsMessageBody 一致）。 */
export function DotsMessageText({ text, messageId, images }: {
  text: string
  messageId?: string
  images?: readonly RemoteImageArtifact[]
}) {
  const parsed = useMemo(() => hasDotsCardMarker(text) ? extractDotsCardFromMarkdown(text) : null, [text])
  const markdown = parsed ? parsed.cleanMarkdown : text
  const body = markdown.trim() ? <RemoteMarkdown text={markdown} images={images} messageId={messageId} /> : null
  if (parsed?.card) {
    if (parsed.card.kind === 'task_dispatch' && body) {
      return <><DotsResidentCard card={parsed.card} />{body}</>
    }
    return <DotsResidentCard card={parsed.card} />
  }
  return <>{body}</>
}

const deliveryLabels = { conclusion: '交付结果', question: '待你确认', progress: '进展' } as const

export function DotsDelivery({ message, onOpenTask, images, messageId }: {
  message: RemoteHistoryMessage & { dotsDelivery: NonNullable<RemoteHistoryMessage['dotsDelivery']> }
  onOpenTask: (id: string) => void
  images?: readonly RemoteImageArtifact[]
  messageId?: string
}) {
  const delivery = message.dotsDelivery
  const task = useRemoteStore(state => state.bootstrap?.tasks.find(item => item.id === delivery.taskId && !item.archived))
  const taskAvailable = useRemoteStore(state => !task?.spaceId ||
    state.bootstrap?.spaces.some(space => space.id === task.spaceId && !space.archived && !space.effectiveArchived))
  const label = deliveryLabels[delivery.kind]
  const contents = <>
    {message.text.trim() && <DotsMessageText text={message.text} messageId={messageId ?? message.id} images={images} />}
    {delivery.files.length > 0 && (
      <div className="dots-delivery-files" aria-label="交付文件">
        <RemoteFileSummary
          taskId={delivery.taskId}
          files={delivery.files.map((file): RemoteFileArtifact => ({
            id: file.id,
            name: file.name,
            kind: file.kind,
            version: file.version ?? 0,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
          }))}
        />
      </div>
    )}
    {task && taskAvailable && <button type="button" className="dots-delivery-link" onClick={() => onOpenTask(task.id)}>
      打开原任务 <ChevronRight size={15} aria-hidden />
    </button>}
  </>

  return <div className="dots-delivery" data-message-id={message.id}>
    {delivery.kind === 'progress' ? <details>
      <summary>{label}{delivery.title && ` · ${delivery.title}`}</summary>
      <div className="dots-delivery-body">{contents}</div>
    </details> : <>
      <div className="dots-delivery-heading"><strong>{label}</strong>{delivery.title && <span>{delivery.title}</span>}</div>
      {contents}
    </>}
  </div>
}
