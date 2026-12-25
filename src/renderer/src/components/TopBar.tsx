import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useApp } from '@/store/useApp'
import { Icon } from './icons'

export function TopBar(): JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const info = useApp((s) => s.info)
  const syncAll = useApp((s) => s.syncAll)
  const syncing = useApp((s) => s.syncing)
  const searchHistory = useApp((s) => s.searchHistory)
  const removeSearchHistory = useApp((s) => s.removeSearchHistory)
  const clearSearchHistory = useApp((s) => s.clearSearchHistory)

  const [keyword, setKeyword] = useState('')
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const busy = Object.keys(syncing).length > 0

  // 全局快捷键：Ctrl/Cmd+K 或非输入态按 / 快速聚焦搜索框
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      const inEditable =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        target?.isContentEditable
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
        setOpen(true)
        return
      }
      if (
        e.key === '/' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !inEditable &&
        !document.querySelector('.modal-backdrop')
      ) {
        e.preventDefault()
        inputRef.current?.focus()
        setOpen(true)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  useEffect(() => {
    void window.api.window.getAlwaysOnTop().then(setPinned).catch(() => undefined)
  }, [])

  async function togglePin(): Promise<void> {
    try {
      const next = await window.api.window.setAlwaysOnTop(!pinned)
      setPinned(next)
    } catch {
      /* ignore */
    }
  }

  // 从搜索页返回时把关键词带回输入框
  useEffect(() => {
    if (location.pathname === '/search') {
      const wd = new URLSearchParams(location.search).get('wd') ?? ''
      setKeyword(wd)
    }
  }, [location])

  const filteredHistory = keyword.trim()
    ? searchHistory.filter((h) => h.toLowerCase().includes(keyword.trim().toLowerCase()))
    : searchHistory

  function submit(target?: string): void {
    const wd = (target ?? keyword).trim()
    if (!wd) return
    setKeyword(wd)
    setOpen(false)
    navigate(`/search?wd=${encodeURIComponent(wd)}`, { state: { forceSearch: Date.now() } })
  }

  return (
    <header className="topbar">
      <div className="search-box">
        <span className="search-icon">
          <Icon name="search" size={15} />
        </span>
        <input
          ref={inputRef}
          value={keyword}
          placeholder="搜索影片、剧集、动漫…（回车聚合全部站点）"
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onChange={(e) => {
            setKeyword(e.target.value)
            setOpen(true)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submit()
            else if (e.key === 'Escape') setOpen(false)
          }}
        />
        {keyword ? (
          <button
            type="button"
            className="search-clear"
            aria-label="清空搜索词"
            title="清空"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setKeyword('')
              setOpen(true)
              inputRef.current?.focus()
            }}
          >
            <Icon name="close" size={13} />
          </button>
        ) : null}
        {open && filteredHistory.length > 0 ? (
          <div
            className="search-history-pop"
            onMouseDown={(e) => {
              // 阻止点击下拉项时触发 input onBlur 导致菜单先关闭
              e.preventDefault()
            }}
          >
            <div className="search-history-head">
              <span>最近搜索</span>
              <button type="button" className="search-history-clear" onClick={clearSearchHistory}>
                清空
              </button>
            </div>
            <div className="search-history-list">
              {filteredHistory.map((item) => (
                <div key={item} className="search-history-item" onClick={() => submit(item)}>
                  <Icon name="clock" size={13} />
                  <span className="search-history-text truncate">{item}</span>
                  <button
                    type="button"
                    className="search-history-del"
                    title="删除"
                    onClick={(e) => {
                      e.stopPropagation()
                      removeSearchHistory(item)
                    }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <div className="topbar-spacer" />

      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={busy}
        onClick={() => void syncAll()}
        title="重新拉取所有已启用的配置源"
      >
        {busy ? <span className="spin" /> : <Icon name="refresh" size={14} />} 同步配置
      </button>

      {info ? (
        <span className="tag tag-outline mono" title={`用户数据目录：${info.userData}`}>
          v{info.version}
        </span>
      ) : null}

      <button
        type="button"
        className={`btn btn-ghost btn-sm topbar-pin ${pinned ? 'active' : ''}`}
        aria-pressed={pinned}
        aria-label={pinned ? '取消窗口置顶' : '窗口置顶'}
        title={pinned ? '取消窗口置顶' : '窗口置顶'}
        onClick={() => void togglePin()}
      >
        <Icon name="pin" size={15} />
      </button>
    </header>
  )
}
