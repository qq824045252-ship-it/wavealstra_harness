import { Capacitor } from '@capacitor/core'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { RemoteFileArtifact } from '@mybuddy/shared'
import { FileText, X } from '../icons'
import { useRemoteStore } from '../store/remoteStore'

type FileAction = 'open' | 'save' | 'share'

interface FileActionState {
  busyAction: FileAction | null
  notice: string | null
  error: string | null
}

const IDLE_STATE: FileActionState = { busyAction: null, notice: null, error: null }

export function formatFileSize(bytes?: number): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatFileFormat(file: Pick<RemoteFileArtifact, 'name' | 'mimeType' | 'kind'>): string {
  const dot = file.name.lastIndexOf('.')
  if (dot > 0 && dot < file.name.length - 1) {
    const ext = file.name.slice(dot + 1).trim().toUpperCase()
    if (ext.length <= 6 && /^[A-Z0-9]+$/.test(ext)) return ext
  }
  if (file.kind && file.kind !== 'office') return file.kind.toUpperCase()
  const sub = file.mimeType?.split(';')[0]?.split('/')[1]?.trim()
  if (sub && sub.length <= 8) return sub.toUpperCase()
  return 'FILE'
}

function fileDetail(file: Pick<RemoteFileArtifact, 'name' | 'mimeType' | 'kind' | 'sizeBytes'>): string {
  const fmt = formatFileFormat(file)
  const size = formatFileSize(file.sizeBytes)
  return size ? `${fmt} · ${size}` : fmt
}

function formatSummary(files: readonly RemoteFileArtifact[]): string {
  const formats = [...new Set(files.map(formatFileFormat).filter(Boolean))].slice(0, 3)
  return formats.join('·')
}

function useFileDownloader(taskId: string) {
  const client = useRemoteStore((state) => state.client)
  const [states, setStates] = useState<Record<string, FileActionState>>({})
  const isNative = Capacitor.isNativePlatform()

  const runAction = async (file: RemoteFileArtifact, action: FileAction) => {
    if (!client) {
      setStates((prev) => ({
        ...prev,
        [file.id]: { busyAction: null, notice: null, error: '当前未连接到电脑端' },
      }))
      return
    }
    setStates((prev) => ({
      ...prev,
      [file.id]: { busyAction: action, notice: null, error: null },
    }))
    try {
      const result = await client.downloadFile(taskId, file.id, {
        fileName: file.name,
        version: file.version > 0 ? file.version : undefined,
        mimeType: file.mimeType,
        action,
      })
      const notice = action === 'save'
        ? (result.savedPath ? `已保存至 ${result.savedPath}` : '已开始下载')
        : null
      setStates((prev) => ({
        ...prev,
        [file.id]: { busyAction: null, notice, error: null },
      }))
    } catch (cause) {
      setStates((prev) => ({
        ...prev,
        [file.id]: {
          busyAction: null,
          notice: null,
          error: cause instanceof Error ? cause.message : '文件下载失败',
        },
      }))
    }
  }

  return { states, runAction, isNative }
}

function SingleRemoteFileRow({ taskId, file }: { taskId: string; file: RemoteFileArtifact }) {
  const { states, runAction, isNative } = useFileDownloader(taskId)
  const status = states[file.id] ?? IDLE_STATE
  const busy = status.busyAction !== null
  const primaryAction: FileAction = isNative ? 'open' : 'save'

  return (
    <div className="remote-file-single">
      <div className="remote-file-card">
        <div className="remote-file-card-head">
          <span className="remote-file-card-icon" aria-hidden="true"><FileText size={16} /></span>
          {/* 中文交付文件名普遍很长且区分信息在末尾，允许两行而不是直接省略 */}
          <span className="remote-file-card-name" title={file.name}>{file.name}</span>
        </div>
        <div className="remote-file-card-foot">
          <span className="remote-file-card-detail">{fileDetail(file)}</span>
          <div className="remote-file-card-actions">
            <button
              type="button"
              className="remote-file-action remote-file-action--primary"
              disabled={busy}
              onClick={() => void runAction(file, primaryAction)}
            >
              {status.busyAction === primaryAction
                ? (isNative ? '打开中…' : '下载中…')
                : (isNative ? '打开' : '下载')}
            </button>
            {isNative && (
              <button
                type="button"
                className="remote-file-action"
                disabled={busy}
                onClick={() => void runAction(file, 'save')}
              >
                {status.busyAction === 'save' ? '保存中…' : '保存'}
              </button>
            )}
          </div>
        </div>
      </div>
      {status.notice && <div className="remote-file-feedback" role="status">{status.notice}</div>}
      {status.error && (
        <div className="remote-file-feedback remote-file-feedback--error" role="alert">
          <span>{status.error}</span>
          <button type="button" onClick={() => void runAction(file, primaryAction)}>重试</button>
        </div>
      )}
    </div>
  )
}

function RemoteFileSheet({ taskId, files, onClose }: {
  taskId: string
  files: readonly RemoteFileArtifact[]
  onClose: () => void
}) {
  const { states, runAction, isNative } = useFileDownloader(taskId)

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  return createPortal(
    <div
      className="remote-file-sheet-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`本回复的 ${files.length} 个文件`}
      onClick={onClose}
    >
      <div className="remote-file-sheet" onClick={(event) => event.stopPropagation()}>
        <div className="remote-file-sheet-header">
          <strong>{files.length} 个文件</strong>
          <button type="button" autoFocus className="remote-file-sheet-close" aria-label="关闭文件列表" onClick={onClose}>
            <X size={18} />
          </button>
        </div>
        <ul className="remote-file-sheet-list">
          {files.map((file) => {
            const status = states[file.id] ?? IDLE_STATE
            const busy = status.busyAction !== null
            return (
              <li key={file.id} className="remote-file-sheet-item">
                <div className="remote-file-sheet-meta">
                  <span className="remote-file-chip-icon" aria-hidden="true"><FileText size={16} /></span>
                  <div className="remote-file-sheet-info">
                    <span className="remote-file-sheet-name">{file.name}</span>
                    <span className="remote-file-sheet-detail">{fileDetail(file)}</span>
                  </div>
                </div>
                <div className="remote-file-sheet-actions">
                  {isNative ? (
                    <>
                      <button
                        type="button"
                        className="remote-file-btn remote-file-btn--primary"
                        disabled={busy}
                        onClick={() => void runAction(file, 'open')}
                      >
                        {status.busyAction === 'open' ? '打开中…' : '打开'}
                      </button>
                      <button
                        type="button"
                        className="remote-file-btn"
                        disabled={busy}
                        onClick={() => void runAction(file, 'save')}
                      >
                        {status.busyAction === 'save' ? '保存中…' : '保存'}
                      </button>
                      <button
                        type="button"
                        className="remote-file-btn"
                        disabled={busy}
                        onClick={() => void runAction(file, 'share')}
                      >
                        {status.busyAction === 'share' ? '准备中…' : '分享'}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="remote-file-btn remote-file-btn--primary"
                      disabled={busy}
                      onClick={() => void runAction(file, 'save')}
                    >
                      {status.busyAction === 'save' ? '下载中…' : '下载'}
                    </button>
                  )}
                </div>
                {status.notice && <div className="remote-file-feedback" role="status">{status.notice}</div>}
                {status.error && (
                  <div className="remote-file-feedback remote-file-feedback--error" role="alert">
                    <span>{status.error}</span>
                    <button type="button" onClick={() => void runAction(file, isNative ? 'open' : 'save')}>重试</button>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      </div>
    </div>,
    document.body,
  )
}

/**
 * 一条回复的文件汇总（与 RemoteImageSummary 保持同一排版不变量：默认只占一行定高卡片）：
 *   1 个文件 → 直接显示文件名、格式与大小，点击打开/下载；
 *   2 个及以上 → 折叠汇总为「N 个文件」，点开抽屉列表逐个打开、保存或分享。
 */
export function RemoteFileSummary({ taskId, files }: { taskId: string; files: readonly RemoteFileArtifact[] }) {
  const [sheetFiles, setSheetFiles] = useState<readonly RemoteFileArtifact[] | null>(null)
  if (!files.length) return null
  if (files.length === 1) return <SingleRemoteFileRow taskId={taskId} file={files[0]!} />

  const summary = formatSummary(files)
  return (
    <>
      <button
        type="button"
        className="remote-file-chip remote-file-chip--summary"
        onClick={() => setSheetFiles([...files])}
        title="点击查看文件列表"
      >
        <span className="remote-file-chip-icon" aria-hidden="true"><FileText size={15} /></span>
        <span className="remote-file-chip-label">{files.length} 个文件</span>
        {summary ? <span className="remote-file-chip-detail">{summary}</span> : null}
        <span className="remote-file-chip-action">查看</span>
      </button>
      {sheetFiles && <RemoteFileSheet taskId={taskId} files={sheetFiles} onClose={() => setSheetFiles(null)} />}
    </>
  )
}
