import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import type { MouseEvent } from 'react'
import type { FavoriteItem, HistoryGroup, HistoryItem } from '@shared/types'
import { ConfirmModal } from '@/components/ConfirmModal'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { libraryKey, useApp } from '@/store/useApp'
import { formatClock, relativeTime, watchPercent } from '@/utils/format'
import { buildPlayPath, buildVodDetailPath, resolveSiteName, resolveVodIdentity } from '@/utils/detailRoute'

type Tab = 'favorites' | 'history'

interface ConfirmAction {
  title: string
  desc: string
  confirmLabel: string
  onConfirm: () => void
}

/** 会话内跨路由往返保留当前标签、筛选关键词、多源选择与各标签滚动位置 */
const savedLibraryUi = {
  tab: null as Tab | null,
  kw: '',
  scrollTop: { favorites: 0, history: 0 } as Record<Tab, number>,
  pick: {} as Record<string, string>
}

export function Library(): JSX.Element {
  const navigate = useNavigate()
  const favorites = useApp((s) => s.favorites)
  const history = useApp((s) => s.history)
  const loadLibrary = useApp((s) => s.loadLibrary)
  const clearFavorites = useApp((s) => s.clearFavorites)
  const clearHistory = useApp((s) => s.clearHistory)
  const removeFavorite = useApp((s) => s.removeFavorite)
  const removeHistory = useApp((s) => s.removeHistory)
  const [tab, setTab] = useState<Tab>(
    () => savedLibraryUi.tab ?? (!favorites.length && history.length ? 'history' : 'favorites')
  )
  const [kw, setKw] = useState(() => savedLibraryUi.kw)
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  // 同一部剧在多个源上看过时，记住用户在每一组里手动选了哪个源
  const [pick, setPick] = useState<Record<string, string>>(() => savedLibraryUi.pick)

  /** 这一组当前要展示哪一条：默认是最近看过的那条，用户点过就以点过的为准 */
  const shownOf = useCallback(
    (group: HistoryGroup): HistoryItem => {
      const want = pick[group.key]
      if (want) {
        const hit = group.items.find((i) => libraryKey(i.siteKey, i.vodId) === want)
        if (hit) return hit
      }
      return group.items[0]
    },
    [pick]
  )

  useEffect(() => {
    void loadLibrary()
  }, [loadLibrary])

  useEffect(() => {
    savedLibraryUi.kw = kw
  }, [kw])

  useEffect(() => {
    savedLibraryUi.pick = pick
  }, [pick])

  // 在 DOM 卸载或切标签前同步记录滚动位置，并在返回绘制前同步恢复，避免高度坍塌归零覆盖
  useLayoutEffect(() => {
    const container = document.querySelector('.app-content')
    if (!container) return
    let alive = true
    const target = savedLibraryUi.scrollTop[tab]
    container.scrollTop = target
    const raf = requestAnimationFrame(() => {
      if (alive) container.scrollTop = target
    })
    const onScroll = (): void => {
      savedLibraryUi.scrollTop[tab] = container.scrollTop
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      alive = false
      cancelAnimationFrame(raf)
      savedLibraryUi.scrollTop[tab] = container.scrollTop
      container.removeEventListener('scroll', onScroll)
    }
  }, [tab])

  // 尚未手动选过标签且没有收藏但有历史时，默认落到历史那一栏，否则用户会看到一个空页面
  useEffect(() => {
    if (!savedLibraryUi.tab && !favorites.length && history.length) setTab('history')
  }, [favorites.length, history.length])

  const selectTab = (next: Tab): void => {
    savedLibraryUi.tab = next
    setTab(next)
  }

  const query = kw.trim().toLowerCase()
  const filteredFavorites = useMemo(() => {
    if (!query) return favorites
    return favorites.filter((f) =>
      [f.name, f.siteName, f.remarks].some((s) => s?.toLowerCase().includes(query))
    )
  }, [favorites, query])

  const filteredHistory = useMemo(() => {
    if (!query) return history
    return history.filter(
      (g) =>
        g.name.toLowerCase().includes(query) ||
        g.items.some((i) => i.siteName.toLowerCase().includes(query) || i.epName?.toLowerCase().includes(query))
    )
  }, [history, query])

  const body = useMemo(() => {
    if (tab === 'favorites') {
      if (!favorites.length) {
        return (
          <EmptyState
            icon={<Icon name="star" size={26} />}
            title="还没有收藏"
            desc="在影片详情页点击「收藏」，即可在此快速查看。"
          />
        )
      }
      if (!filteredFavorites.length) {
        return (
          <EmptyState
            icon={<Icon name="search" size={26} />}
            title="没有匹配的收藏"
            desc="换个关键词，或清空搜索词查看全部收藏。"
            actions={
              <button type="button" className="btn btn-sm" onClick={() => setKw('')}>
                清空搜索词
              </button>
            }
          />
        )
      }
      return (
        <div className="poster-grid">
          {filteredFavorites.map((item: FavoriteItem) => {
            const sites = useApp.getState().sites
            const detailTo = buildVodDetailPath(item, sites)
            const siteName = resolveSiteName(item, sites)
            return (
              <div
                className="vod-card"
                key={libraryKey(item.siteKey, item.vodId)}
                role="link"
                tabIndex={0}
                aria-label={`查看影片详情：${item.name}`}
                data-site-key={item.siteKey}
                data-vod-id={item.vodId}
                onClick={(e: MouseEvent<HTMLDivElement>) => {
                  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                  e.stopPropagation()
                  if (detailTo) navigate(detailTo)
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return
                  e.preventDefault()
                  e.stopPropagation()
                  if (detailTo) navigate(detailTo)
                }}
              >
                <Poster src={item.pic} name={item.name} />
                <div className="vod-card-body">
                  <div className="vod-card-title truncate" title={item.name}>
                    {item.name}
                  </div>
                  <div className="vod-card-meta">
                    {item.remarks ? <span className="truncate">{item.remarks}</span> : null}
                    {item.score ? <span className="vod-card-score">{item.score}</span> : null}
                  </div>
                  <div className="vod-card-tags">
                    <span className="tag tag-outline truncate">{siteName}</span>
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      title="取消收藏"
                      onClick={(e) => {
                        e.stopPropagation()
                        void removeFavorite(libraryKey(item.siteKey, item.vodId))
                      }}
                    >
                      <Icon name="trash" size={13} />
                    </button>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )
    }

    if (!history.length) {
      return (
        <EmptyState
          icon={<Icon name="clock" size={26} />}
          title="还没有观看记录"
          desc="播放影片后会自动记录集数与进度，方便下次继续观看。"
        />
      )
    }
    if (!filteredHistory.length) {
      return (
        <EmptyState
          icon={<Icon name="search" size={26} />}
          title="没有匹配的观看记录"
          desc="换个关键词，或清空搜索词查看全部记录。"
          actions={
            <button type="button" className="btn btn-sm" onClick={() => setKw('')}>
              清空搜索词
            </button>
          }
        />
      )
    }
    return (
      <div className="library-history">
        {filteredHistory.map((group) => {
          const item = shownOf(group)
          const pct = watchPercent(item)
          const altKey = libraryKey(item.siteKey, item.vodId)
          const identity = resolveVodIdentity(item, useApp.getState().sites)
          const playTo = buildPlayPath(identity.siteKey, identity.vodId, item.lineIndex, item.epIndex) || '#'
          return (
            <div className="history-row" key={group.key}>
              <Link className="history-poster" to={playTo}>
                <Poster src={item.pic ?? group.pic} name={group.name} />
              </Link>
              <div className="history-main">
                <div className="history-title">
                  <Link to={buildVodDetailPath(item, useApp.getState().sites) || '#'}>
                    {group.name}
                  </Link>
                </div>
                <div className="history-sub">
                  {item.epName ? <span>看到 {item.epName}</span> : <span>第 {item.epIndex + 1} 集</span>}
                  <span className="text-3">·</span>
                  <span className="text-3">{item.siteName}</span>
                  <span className="text-3">·</span>
                  <span className="text-3">{relativeTime(item.updatedAt)}</span>
                </div>
                {pct !== null ? (
                  <div className="history-progress" title={`已看 ${pct}%`}>
                    <span className="history-progress-track">
                      <span className="history-progress-fill" style={{ width: `${pct}%` }} />
                    </span>
                    <span className="history-progress-text">
                      看到 {formatClock(item.position)} / {formatClock(item.duration)}
                    </span>
                  </div>
                ) : null}
                {group.items.length > 1 ? (
                  <div className="history-sources">
                    <span className="text-3 fs-12">{group.items.length} 个源</span>
                    {group.items.map((alt) => {
                      const key = libraryKey(alt.siteKey, alt.vodId)
                      return (
                        <button
                          type="button"
                          key={key}
                          className={`chip${key === altKey ? ' active' : ''}`}
                          title={`${alt.siteName} · 看到 ${alt.epName || `第 ${alt.epIndex + 1} 集`} · ${relativeTime(alt.updatedAt)}`}
                          onClick={() => setPick((p) => ({ ...p, [group.key]: key }))}
                        >
                          {alt.siteName}
                        </button>
                      )
                    })}
                  </div>
                ) : null}
              </div>
              <div className="history-actions">
                <Link className="btn btn-sm btn-primary" to={playTo}>
                  <Icon name="play" size={13} />
                  继续观看
                </Link>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  title={group.items.length > 1 ? '删除这部片在所有源上的记录' : '从历史里删除'}
                  onClick={() => {
                    if (group.items.length > 1) {
                      setConfirmAction({
                        title: '删除观看记录',
                        desc: `确定删除「${group.name}」在 ${group.items.length} 个源上的观看记录吗？`,
                        confirmLabel: '删除',
                        onConfirm: () => void removeHistory(group.key)
                      })
                      return
                    }
                    void removeHistory(group.key)
                  }}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          )
        })}
      </div>
    )
  }, [tab, favorites.length, history.length, filteredFavorites, filteredHistory, removeFavorite, removeHistory, shownOf])

  const activeTotal = tab === 'favorites' ? favorites.length : history.length
  const activeShown = tab === 'favorites' ? filteredFavorites.length : filteredHistory.length

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">收藏与历史</div>
          <div className="page-sub">
            收藏 {favorites.length} 部 · 观看记录 {history.length} 条
          </div>
        </div>
        <div className="page-actions">
          <div className="settings-tabs" role="tablist" aria-label="收藏与历史切换">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'favorites'}
              className={`settings-tab${tab === 'favorites' ? ' active' : ''}`}
              onClick={() => selectTab('favorites')}
            >
              <span>收藏</span>
              <span className="settings-tab-count">{favorites.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'history'}
              className={`settings-tab${tab === 'history' ? ' active' : ''}`}
              onClick={() => selectTab('history')}
            >
              <span>观看历史</span>
              <span className="settings-tab-count">{history.length}</span>
            </button>
          </div>
          {tab === 'favorites' && favorites.length ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                setConfirmAction({
                  title: '清空收藏',
                  desc: `确定清空全部 ${favorites.length} 部收藏吗？清空后无法恢复。`,
                  confirmLabel: '确认清空',
                  onConfirm: () => void clearFavorites()
                })
              }
            >
              <Icon name="trash" size={13} />
              清空收藏
            </button>
          ) : null}
          {tab === 'history' && history.length ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() =>
                setConfirmAction({
                  title: '清空观看记录',
                  desc: `确定清空全部 ${history.length} 条观看记录吗？清空后无法恢复。`,
                  confirmLabel: '确认清空',
                  onConfirm: () => void clearHistory()
                })
              }
            >
              <Icon name="trash" size={13} />
              清空记录
            </button>
          ) : null}
        </div>
      </div>

      {activeTotal > 0 ? (
        <div className="filter-bar">
          <div className="search-box" style={{ width: 280 }}>
            <span className="search-icon">
              <Icon name="search" size={15} />
            </span>
            <input
              ref={searchRef}
              value={kw}
              placeholder="筛选片名或来源站点…"
              onChange={(e) => setKw(e.target.value)}
            />
            {kw ? (
              <button
                type="button"
                className="search-clear"
                aria-label="清空筛选词"
                title="清空"
                onClick={() => {
                  setKw('')
                  searchRef.current?.focus()
                }}
              >
                <Icon name="close" size={13} />
              </button>
            ) : null}
          </div>
          {query ? (
            <span className="text-3 fs-12">
              匹配 {activeShown} / {activeTotal}
            </span>
          ) : null}
        </div>
      ) : null}

      {body}

      {confirmAction ? (
        <ConfirmModal
          title={confirmAction.title}
          desc={confirmAction.desc}
          confirmLabel={confirmAction.confirmLabel}
          onConfirm={confirmAction.onConfirm}
          onCancel={() => setConfirmAction(null)}
        />
      ) : null}
    </div>
  )
}
