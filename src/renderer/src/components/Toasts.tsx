import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AvailableAppUpdate } from '@shared/types'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'

const ICON: Record<string, string> = {
  info: 'ℹ',
  success: '✓',
  warn: '!',
  danger: '×'
}

export function Toasts(): JSX.Element {
  const toasts = useApp((s) => s.toasts)
  const dismiss = useApp((s) => s.dismiss)
  const notify = useApp((s) => s.notify)
  const [fullscreen, setFullscreen] = useState(() => document.fullscreenElement)
  const [update, setUpdate] = useState<AvailableAppUpdate | null>(null)

  useEffect(() => {
    let active = true
    void window.api.startupUpdate()
      .then((result) => {
        if (active) setUpdate(result)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    const onFullscreenChange = (): void => setFullscreen(document.fullscreenElement)
    document.addEventListener('fullscreenchange', onFullscreenChange)
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange)
  }, [])

  const content = (
    <div className="toast-wrap" role="status">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`} onClick={() => dismiss(t.id)}>
          <span className="toast-icon">{ICON[t.kind]}</span>
          <span className="toast-text">{t.text}</span>
        </div>
      ))}
      {update ? (
        <div className="toast toast-info toast-update">
          <span className="toast-icon" aria-hidden="true">{ICON.info}</span>
          <span className="toast-text grow">发现新版本 v{update.version}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => void window.api.openExternal(update.releaseUrl).catch(() => notify('无法打开 GitHub 发布页', 'danger'))}
          >
            <Icon name="external" size={13} /> 查看发布页
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-label="关闭更新提示"
            title="关闭更新提示"
            onClick={() => {
              window.api.dismissStartupUpdate()
              setUpdate(null)
            }}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      ) : null}
    </div>
  )
  // 原生全屏只显示全屏元素内的内容。
  return fullscreen ? createPortal(content, fullscreen) : content
}
