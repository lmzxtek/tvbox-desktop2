import { useEffect, useId, useRef } from 'react'
import { Icon } from '@/components/icons'

interface ConfirmModalProps {
  title: string
  desc: string
  confirmLabel: string
  cancelLabel?: string
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmModal({
  title,
  desc,
  confirmLabel,
  cancelLabel = '取消',
  onConfirm,
  onCancel
}: ConfirmModalProps): JSX.Element {
  const titleId = useId()
  const descId = useId()
  const cancelRef = useRef<HTMLButtonElement>(null)
  const onCancelRef = useRef(onCancel)
  onCancelRef.current = onCancel

  useEffect(() => {
    cancelRef.current?.focus()
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onCancelRef.current()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div
        className="modal-card"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        style={{ maxWidth: 380 }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head">
          <div id={titleId} className="modal-title">
            {title}
          </div>
          <button type="button" className="btn btn-sm" aria-label="关闭" onClick={onCancel}>
            <Icon name="close" size={14} />
          </button>
        </div>
        <div id={descId} className="fs-13 text-2" style={{ lineHeight: 1.6, marginBottom: 16 }}>
          {desc}
        </div>
        <div className="hstack" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <button ref={cancelRef} type="button" className="btn btn-sm" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            style={{ background: 'var(--danger)', borderColor: 'var(--danger)', color: '#fff' }}
            onClick={() => {
              onCancel()
              onConfirm()
            }}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
