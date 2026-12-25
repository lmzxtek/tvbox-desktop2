import { useLayoutEffect } from 'react'

const scrollCache = new Map<string, number>()

/** 在 DOM 卸载或 key 切换前同步保存滚动位置，并在挂载/切回绘制前同步恢复 */
export function useScrollMemory(
  key: string,
  target: string | (() => HTMLElement | null) = '.app-content',
  ready = true
): void {
  useLayoutEffect(() => {
    if (!ready) return
    const el = typeof target === 'string' ? document.querySelector<HTMLElement>(target) : target()
    if (!el) return
    let alive = true
    const saved = scrollCache.get(key) ?? 0
    el.scrollTop = saved
    const raf = requestAnimationFrame(() => {
      if (alive) el.scrollTop = saved
    })
    const onScroll = (): void => {
      scrollCache.set(key, el.scrollTop)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      alive = false
      cancelAnimationFrame(raf)
      scrollCache.set(key, el.scrollTop)
      el.removeEventListener('scroll', onScroll)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ready])
}
