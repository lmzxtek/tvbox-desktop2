import { useEffect, useRef, useState } from 'react'
import { Icon } from '@/components/icons'

interface ScrollFabProps {
  containerSelector?: string
  threshold?: number
}

export function ScrollFab({
  containerSelector = '.app-content',
  threshold = 360
}: ScrollFabProps): JSX.Element {
  const [scrollBtns, setScrollBtns] = useState({ top: false, bottom: false })
  const stopScrollAnimRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    const el = document.querySelector<HTMLElement>(containerSelector)
    if (!el) return

    const syncBtns = (): void => {
      const top = el.scrollTop > threshold
      const bottom = el.scrollHeight - el.clientHeight - el.scrollTop > threshold
      setScrollBtns((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }))
    }

    const raf = requestAnimationFrame(syncBtns)
    el.addEventListener('scroll', syncBtns, { passive: true })
    window.addEventListener('resize', syncBtns, { passive: true })

    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && el.firstElementChild) {
      ro = new ResizeObserver(syncBtns)
      ro.observe(el.firstElementChild)
    }

    return () => {
      cancelAnimationFrame(raf)
      el.removeEventListener('scroll', syncBtns)
      window.removeEventListener('resize', syncBtns)
      ro?.disconnect()
      stopScrollAnimRef.current?.()
    }
  }, [containerSelector, threshold])

  function smoothJump(toBottom: boolean): void {
    const el = document.querySelector<HTMLElement>(containerSelector)
    if (!el) return
    stopScrollAnimRef.current?.()
    const start = el.scrollTop
    const startAt = performance.now()
    const duration = 260
    let raf = 0
    const stop = (): void => {
      cancelAnimationFrame(raf)
      el.removeEventListener('wheel', stop)
      el.removeEventListener('pointerdown', stop)
      if (stopScrollAnimRef.current === stop) stopScrollAnimRef.current = null
    }
    stopScrollAnimRef.current = stop
    el.addEventListener('wheel', stop, { passive: true })
    el.addEventListener('pointerdown', stop, { passive: true })
    const step = (now: number): void => {
      const t = Math.min(1, (now - startAt) / duration)
      const target = toBottom ? Math.max(0, el.scrollHeight - el.clientHeight) : 0
      const eased = 1 - (1 - t) ** 3
      el.scrollTop = t < 1 ? start + (target - start) * eased : target
      if (t < 1) {
        raf = requestAnimationFrame(step)
      } else {
        stop()
      }
    }
    raf = requestAnimationFrame(step)
  }

  return (
    <div className="scroll-fab-group">
      <button
        type="button"
        className={`scroll-fab-btn ${scrollBtns.top ? '' : 'is-hidden'}`}
        aria-label="回到顶部"
        aria-hidden={!scrollBtns.top}
        tabIndex={scrollBtns.top ? 0 : -1}
        title="回到顶部"
        onClick={(e) => {
          e.currentTarget.blur()
          smoothJump(false)
        }}
      >
        <Icon name="arrow-up" size={16} />
      </button>
      <button
        type="button"
        className={`scroll-fab-btn ${scrollBtns.bottom ? '' : 'is-hidden'}`}
        aria-label="滚动到底部"
        aria-hidden={!scrollBtns.bottom}
        tabIndex={scrollBtns.bottom ? 0 : -1}
        title="滚动到底部"
        onClick={(e) => {
          e.currentTarget.blur()
          smoothJump(true)
        }}
      >
        <Icon name="arrow-down" size={16} />
      </button>
    </div>
  )
}
