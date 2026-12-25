import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, NavLink } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { ScrollFab } from '@/components/ScrollFab'
import { VodCard } from '@/components/VodCard'
import { Icon } from '@/components/icons'
import { mergeResults, useApp } from '@/store/useApp'
import { relativeTime, watchPercent } from '@/utils/format'
import { normalizeName } from '@/utils/normalize'
import { buildPlayPath, resolveVodIdentity } from '@/utils/detailRoute'

/** 跨详情页往返保留首页滚动位置 */
let savedHomeScroll = 0

interface HomeProps {
  autoOpenPicker?: boolean
  onPickerAutoOpened?: () => void
}

export function Home({ autoOpenPicker = false, onPickerAutoOpened }: HomeProps = {}): JSX.Element {
  const sites = useApp((s) => s.sites)
  const history = useApp((s) => s.history)
  const favorites = useApp((s) => s.favorites)
  const toggleFavorite = useApp((s) => s.toggleFavorite)
  const removeHistory = useApp((s) => s.removeHistory)
  const home = useApp((s) => s.home)
  const homeLoading = useApp((s) => s.homeLoading)
  const homeLoaded = useApp((s) => s.homeLoaded)
  const loadHome = useApp((s) => s.loadHome)
  const categories = useApp((s) => s.categories)
  const categoriesLoading = useApp((s) => s.categoriesLoading)
  const categoriesLoaded = useApp((s) => s.categoriesLoaded)
  const loadCategories = useApp((s) => s.loadCategories)
  const browse = useApp((s) => s.browse)
  const browseCategory = useApp((s) => s.browseCategory)
  const browseMore = useApp((s) => s.browseMore)
  const clearBrowse = useApp((s) => s.clearBrowse)
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)

  const selectedKey = settings?.homeSites?.[0] ?? ''

  const [pickerOpen, setPickerOpen] = useState(false)
  const [switching, setSwitching] = useState(false)
  // 正在执行删除消失动画的卡片 key（播完动画再真正移除）
  const [removingKey, setRemovingKey] = useState<string | null>(null)
  const pickerRef = useRef<HTMLDivElement | null>(null)
  const pickerBtnRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!pickerOpen) return
    const onPointerDown = (e: MouseEvent): void => {
      const target = e.target as Node
      if (pickerRef.current?.contains(target) || pickerBtnRef.current?.contains(target)) return
      setPickerOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setPickerOpen(false)
        pickerBtnRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [pickerOpen])

  const homeSupportedSites = useMemo(
    () =>
      sites.filter(
        (s) =>
          s.enabled &&
          !s.unsupported &&
          (s.type === 3 || s.type === 4 || s.type === 't4')
      ),
    [sites]
  )

  const selectedSite = useMemo(
    () => homeSupportedSites.find((s) => s.key === selectedKey) ?? null,
    [homeSupportedSites, selectedKey]
  )

  useEffect(() => {
    if (!autoOpenPicker) return
    if (selectedSite) {
      onPickerAutoOpened?.()
      return
    }
    if (homeSupportedSites.length) {
      setPickerOpen(true)
      onPickerAutoOpened?.()
    }
  }, [autoOpenPicker, selectedSite, homeSupportedSites.length, onPickerAutoOpened])

  // 仅在已选中有效首页来源时才拉取该站的推荐内容位与分类标签
  useEffect(() => {
    if (!selectedSite) return
    if (!homeLoaded && !homeLoading) void loadHome()
  }, [selectedSite, homeLoaded, homeLoading, loadHome])

  // 每轮配置只拉一次分类目录：空目录或拉取失败时不能反复触发，否则会刷屏 IPC、拖垮详情页请求
  useEffect(() => {
    if (!selectedSite) return
    if (!categoriesLoaded && !categoriesLoading) void loadCategories()
  }, [selectedSite, categoriesLoaded, categoriesLoading, loadCategories])

  // 在 DOM 卸载前同步记录滚动位置，并在返回首页绘制前同步恢复，避免卸载后容器高度坍塌把 scrollTop 归零覆盖
  useLayoutEffect(() => {
    const container = document.querySelector('.app-content')
    if (!container) return
    let alive = true
    if (savedHomeScroll > 0) {
      const target = savedHomeScroll
      container.scrollTop = target
      requestAnimationFrame(() => {
        if (alive) container.scrollTop = target
      })
    }
    const onScroll = (): void => {
      savedHomeScroll = container.scrollTop
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      alive = false
      savedHomeScroll = container.scrollTop
      container.removeEventListener('scroll', onScroll)
    }
  }, [])

  const isCategory = Boolean(selectedSite && browse.bucket)

  // 分类浏览翻页保序（避免下一页同片名合并后把老卡片顶乱）
  const orderRef = useRef<{ key: string; map: Map<string, number>; seq: number }>({
    key: '',
    map: new Map(),
    seq: 0
  })
  const orderKey = `${selectedKey}::${browse.bucket}::${browse.sub}`
  const previousOrder =
    isCategory && browse.page > 1 && orderRef.current.key === orderKey
      ? orderRef.current.map
      : undefined

  const { merged } = useMemo(
    () =>
      isCategory
        ? mergeResults(browse.results, { keyword: '', previousOrder })
        : { merged: [] },
    [isCategory, browse.results, previousOrder]
  )

  useEffect(() => {
    if (!isCategory) return
    const order = orderRef.current
    if (order.key !== orderKey || browse.page <= 1) {
      order.key = orderKey
      order.map = new Map()
      order.seq = 0
    }
    for (const v of merged) {
      const k = normalizeName(v.vod_name)
      if (!order.map.has(k)) order.map.set(k, order.seq++)
    }
  }, [isCategory, merged, orderKey, browse.page])

  // 分类浏览向下滚动自动加载
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const [atBottom, setAtBottom] = useState(false)
  const sentinelVisible = isCategory && !browse.running
  const canLoadMore =
    sentinelVisible && !browse.error && browse.page < browse.pageCount && !browse.running

  useEffect(() => {
    const el = sentinelRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => setAtBottom(entries.some((e) => e.isIntersecting)),
      { rootMargin: '500px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [sentinelVisible, browse.bucket, browse.sub])

  useEffect(() => {
    if (!atBottom || !canLoadMore || browse.loadingMore) return
    void browseMore()
  }, [atBottom, canLoadMore, browse.loadingMore, browse.page, browseMore])

  const failedSites = useMemo(
    () => (isCategory ? browse.results.filter((r) => !r.ok) : []),
    [isCategory, browse.results]
  )

  function pickRecommend(): void {
    clearBrowse()
    savedHomeScroll = 0
    document.querySelector('.app-content')?.scrollTo({ top: 0 })
  }

  function pickCategory(name: string): void {
    setPickerOpen(false)
    savedHomeScroll = 0
    document.querySelector('.app-content')?.scrollTo({ top: 0 })
    const bucket = categories.find((c) => c.name === name)
    void browseCategory(name, bucket && bucket.subs.length > 1 ? bucket.subs[0].name : '')
  }

  /** 点选即切首页数据源（参考安卓 TVBox：同步刷新推荐内容位与顶部大类标签） */
  async function selectHomeSite(key: string): Promise<void> {
    if (switching) return
    setPickerOpen(false)
    if (key === selectedKey) return
    setSwitching(true)
    clearBrowse()
    savedHomeScroll = 0
    document.querySelector('.app-content')?.scrollTo({ top: 0 })
    try {
      await updateSettings({ homeSites: key ? [key] : [] })
      await Promise.all([loadHome(true), loadCategories()])
    } finally {
      setSwitching(false)
    }
  }

  const activeBucket = categories.find((c) => c.name === browse.bucket)

  return (
    <div className="page">
      <div className="home-top-bar">
        <div className="chips home-cat-tabs">
          {selectedSite ? (
            <>
              <button
                type="button"
                className={`chip ${!isCategory ? 'active' : ''}`}
                onClick={pickRecommend}
              >
                推荐
              </button>
              {categories.map((c) => (
                <button
                  key={c.name}
                  type="button"
                  className={`chip ${browse.bucket === c.name ? 'active' : ''}`}
                  onClick={() => pickCategory(c.name)}
                >
                  {c.name}
                </button>
              ))}
              {categoriesLoading && !categories.length ? (
                <span className="text-3 fs-12 hstack" style={{ gap: 6, marginLeft: 4 }}>
                  <span className="spin" /> 读取分类…
                </span>
              ) : null}
            </>
          ) : (
            <span className="fs-13 text-3">未选择首页来源</span>
          )}
        </div>

        <div className="home-top-actions">
          <button
            ref={pickerBtnRef}
            type="button"
            className={`btn btn-sm ${pickerOpen ? 'btn-primary' : ''}`}
            disabled={switching}
            onClick={() => setPickerOpen((v) => !v)}
          >
            {switching ? <span className="spin" /> : <Icon name="layers" size={13} />}
            {selectedSite ? selectedSite.name : '选择首页来源'}
          </button>

          {selectedSite && !isCategory ? (
            <button
              type="button"
              className="btn btn-sm"
              disabled={homeLoading || switching}
              onClick={() => void Promise.all([loadHome(true), loadCategories()])}
            >
              {homeLoading ? <span className="spin" /> : <Icon name="refresh" size={13} />} 刷新
            </button>
          ) : null}

          {isCategory ? (
            <button
              type="button"
              className="btn btn-sm"
              disabled={browse.running}
              onClick={() => void browseCategory(browse.bucket, browse.sub)}
            >
              {browse.running ? <span className="spin" /> : <Icon name="refresh" size={13} />} 刷新
            </button>
          ) : null}
        </div>
      </div>

      {pickerOpen ? (
        <div ref={pickerRef} className="panel home-source-picker">
          <div className="home-source-picker-head">
            <div>
              <div className="fs-13" style={{ fontWeight: 600 }}>
                选择首页来源
              </div>
              <div className="fs-12 text-3">
                点选任意影视源即可切换，推荐内容与顶部分类均来自所选站点。
              </div>
            </div>
            {selectedSite ? (
              <button
                type="button"
                className="btn btn-sm"
                disabled={switching}
                onClick={() => void selectHomeSite('')}
              >
                取消选择
              </button>
            ) : null}
          </div>
          <div className="chips" style={{ marginTop: 10 }}>
            {homeSupportedSites.map((s) => {
              const active = s.key === selectedKey
              return (
                <button
                  key={s.key}
                  type="button"
                  className={`chip ${active ? 'active' : ''}`}
                  disabled={switching}
                  onClick={() => void selectHomeSite(s.key)}
                >
                  {active ? <Icon name="check" size={12} /> : null}
                  {s.name}
                </button>
              )
            })}
            {!homeSupportedSites.length ? (
              <span className="fs-12 text-3">暂无可用影视源，请先到「影视源」页启用。</span>
            ) : null}
          </div>
        </div>
      ) : null}

      {!isCategory ? (
        <>
          {history.length ? (
            <div className="section">
              <div className="section-head">
                <div className="section-title">继续观看</div>
                <div className="section-more">
                  <NavLink to="/library">全部记录 →</NavLink>
                </div>
              </div>
              <div className="continue-row">
                {history.slice(0, 6).map((group) => {
                  const item = group.items[0]
                  const pct = watchPercent(item)
                  const identity = resolveVodIdentity(item, useApp.getState().sites)
                  const to = buildPlayPath(identity.siteKey, identity.vodId, item.lineIndex, item.epIndex) || '#'
                  // 是否已收藏（按站点+vod 唯一键）
                  const isFav = favorites.some((f) => f.siteKey === item.siteKey && f.vodId === item.vodId)
                  return (
                    <div className={`continue-card-wrap ${removingKey === group.key ? 'is-removing' : ''}`} key={group.key}>
                    <Link className="continue-card" to={to}>
                      <div className="continue-poster">
                        <Poster src={item.pic ?? group.pic} name={group.name} />
                        <span className="continue-play">
                          <Icon name="play" size={16} />
                        </span>
                      </div>
                      <div className="continue-body">
                        <div className="continue-title truncate" title={group.name}>
                          {group.name}
                        </div>
                        <div className="continue-sub truncate">
                          {item.epName || `第 ${item.epIndex + 1} 集`} · {relativeTime(item.updatedAt)}
                          {group.items.length > 1 ? ` · ${group.items.length} 个源` : ''}
                        </div>
                        {pct !== null ? (
                          <div className="continue-bar" title={`已看 ${pct}%`}>
                            <span style={{ width: `${pct}%` }} />
                          </div>
                        ) : null}
                      </div>
                    </Link>
                    {/* 右上角操作按钮组：收藏 + 删除（叠加在卡片上，不打断卡片跳转） */}
                    <div className="continue-actions">
                      <button
                        type="button"
                        className={`continue-action-btn ${isFav ? 'is-fav' : ''}`}
                        title={isFav ? '取消收藏' : '快捷收藏'}
                        aria-label={isFav ? '取消收藏' : '快捷收藏'}
                        onClick={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          void toggleFavorite({
                            siteKey: item.siteKey,
                            siteName: item.siteName ?? group.name,
                            vodId: item.vodId,
                            name: group.name,
                            pic: item.pic ?? group.pic
                          })
                        }}
                      >
                        <Icon name={isFav ? 'star' : 'star'} size={14} />
                      </button>
                      <button
                        type="button"
                        className="continue-action-btn continue-action-del"
                        title="从继续观看移除"
                        aria-label="从继续观看移除"
                        onClick={(e) => {
                          e.preventDefault()
                          e.stopPropagation()
                          // 先播消失动画，动画结束后再真正移除
                          setRemovingKey(group.key)
                          setTimeout(() => {
                            void removeHistory(group.key).then(() => setRemovingKey(null))
                          }, 280)
                        }}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}

          {!selectedSite ? (
            <EmptyState
              icon={<Icon name="layers" size={26} />}
              title="未选择首页来源"
              desc="选择一个影视源后，首页将展示该站的推荐更新与分类内容。"
              actions={
                homeSupportedSites.length ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setPickerOpen(true)}
                  >
                    选择首页来源
                  </button>
                ) : (
                  <Link className="btn btn-primary" to="/sites">
                    前往影视源
                  </Link>
                )
              }
            />
          ) : (
            <>
              {home.length
                ? home.map((section) => (
                    <div className="section" key={section.key}>
                      <div className="section-head">
                        <div className="section-title">{section.title}</div>
                        <div className="section-more">
                          {section.error ? (
                            <span className="text-3" title={section.error}>
                              {section.error}
                            </span>
                          ) : (
                            <span className="text-3">{section.items.length} 条</span>
                          )}
                        </div>
                      </div>
                      {section.items.length ? (
                        <div className="poster-grid">
                          {section.items.map((vod) => (
                            <VodCard key={`${vod.siteKey}-${vod.vod_id}`} vod={vod} />
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ))
                : null}

              {(homeLoading || switching) && !home.length ? (
                <div className="section">
                  <div className="section-head">
                    <div className="section-title">正在读取「{selectedSite.name}」的最近更新…</div>
                  </div>
                  <div className="poster-grid">
                    {Array.from({ length: 6 }, (_, i) => (
                      <div className="vod-card" key={i}>
                        <span className="skeleton sk-poster" />
                        <div className="vod-card-body">
                          <span className="skeleton sk-line" />
                          <span className="skeleton sk-line-short" />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </>
      ) : (
        <>
          {activeBucket && activeBucket.subs.length >= 2 ? (
            <div className="chips sub-bar">
              <button
                type="button"
                className={`chip ${browse.sub ? '' : 'active'}`}
                onClick={() => void browseCategory(activeBucket.name, '')}
              >
                全部
              </button>
              {activeBucket.subs.map((s) => (
                <button
                  key={s.name}
                  type="button"
                  className={`chip ${browse.sub === s.name ? 'active' : ''}`}
                  onClick={() =>
                    void browseCategory(activeBucket.name, browse.sub === s.name ? '' : s.name)
                  }
                >
                  {s.name}
                </button>
              ))}
            </div>
          ) : null}

          {browse.running || browse.results.length ? (
            merged.length ? (
              <div className="poster-grid">
                {merged.map((vod) => (
                  <VodCard key={`${vod.siteKey}-${vod.vod_id}`} vod={vod} />
                ))}
              </div>
            ) : (
              <EmptyState
                title={browse.running ? '正在加载…' : '这里还没有内容'}
                desc={
                  browse.running
                    ? '正在拉取分类内容…'
                    : '换个分类试试，或切换其他首页来源。'
                }
              />
            )
          ) : null}

          {!browse.running ? (
            <div className="load-more" ref={sentinelRef}>
              {browse.error ? (
                <>
                  <span className="text-3 fs-13">下一页加载失败：{browse.error}</span>
                  <button type="button" className="btn" onClick={() => void browseMore()}>
                    <Icon name="refresh" size={13} />
                    重试
                  </button>
                </>
              ) : browse.loadingMore ? (
                <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
                  <span className="spin" />
                  正在加载第 {browse.page + 1} / {browse.pageCount} 页…
                </span>
              ) : browse.page < browse.pageCount ? (
                <span className="text-3 fs-13">
                  向下滚动自动加载 · 第 {browse.page} / {browse.pageCount} 页
                </span>
              ) : (
                <span className="text-3 fs-13">已经到底了 · 共 {browse.page} 页</span>
              )}
            </div>
          ) : null}

          {!browse.running && browse.results.length && failedSites.length ? (
            <details className="failed-sites">
              <summary>
                加载失败
                <span className="text-3 fs-12">（点击查看原因）</span>
              </summary>
              <div className="list">
                {failedSites.map((r) => (
                  <div className="list-row" key={r.siteKey}>
                    <div className="list-row-main">
                      <div className="list-row-title">{r.siteName}</div>
                      <div className="list-row-sub">{r.message}</div>
                    </div>
                  </div>
                ))}
              </div>
            </details>
          ) : null}

          <ScrollFab />
        </>
      )}
    </div>
  )
}
