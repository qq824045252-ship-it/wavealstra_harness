import { useEffect, useRef, useState } from 'react'
import { LoaderCircle } from '../icons'
import { useRemoteStore } from '../store/remoteStore'

/** 网络断线/重连/凭证失效时的顶部状态条；重连成功后短暂提示「已重新连接」。 */
export function RemoteConnectionStatus() {
  const connection = useRemoteStore(state => state.connection)
  const error = useRemoteStore(state => state.error)
  const client = useRemoteStore(state => state.client)
  const bootstrap = useRemoteStore(state => state.bootstrap)
  const resume = useRemoteStore(state => state.resume)
  const setConnectionSettingsOpen = useRemoteStore(state => state.setConnectionSettingsOpen)
  const previous = useRef(connection)
  const [recovered, setRecovered] = useState(false)

  useEffect(() => {
    const was = previous.current
    previous.current = connection
    if (was !== 'connected' && connection === 'connected' && (was === 'reconnecting' || was === 'disconnected')) {
      setRecovered(true)
      const timer = window.setTimeout(() => setRecovered(false), 2200)
      return () => window.clearTimeout(timer)
    }
  }, [connection])

  if (!client || !bootstrap) return null
  if (connection === 'connected') {
    return recovered ? <div className="remote-connection-banner is-recovered" role="status">已重新连接</div> : null
  }
  const reconnecting = connection === 'reconnecting' || connection === 'connecting'
  return (
    <div className={`remote-connection-banner ${connection === 'unauthorized' ? 'is-unauthorized' : 'is-reconnecting'}`} role="status" aria-live="polite">
      {reconnecting && <LoaderCircle size={14} className="remote-connection-spinner" aria-hidden />}
      <span>
        {connection === 'reconnecting' && '网络已断开，正在重新连接…'}
        {connection === 'connecting' && '正在连接电脑端…'}
        {connection === 'disconnected' && `无法连接到电脑端${error ? `：${error}` : ''}`}
        {connection === 'unauthorized' && '登录凭证已失效，请重新连接'}
      </span>
      {connection === 'unauthorized'
        ? <button type="button" onClick={() => setConnectionSettingsOpen(true)}>重新连接</button>
        : <button type="button" onClick={() => void resume().catch(() => undefined)}>重试</button>}
    </div>
  )
}
