import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { ScrollFab } from '@/components/ScrollFab'
import { VodCard } from '@/components/VodCard'
import { Icon } from '@/components/icons'
import { mergeResults, useApp } from '@/store/useApp'
import { buildVodDetailPath } from '@/utils/detailRoute'

/** 跨详情页往返保留搜索页筛选、滚动位置与已处理的强制刷新标记 */
const savedSearchUi = {
  wd: '',
  siteFilter: null as string | null,
  scrollTop: 0,
  handledForce: 0
}

export function Search(): JSX.Element {
  const [params, setParams] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const sites = useApp((s) => s.sites)
  const search = useApp((s) => s.search)
  const searchHistory = useApp((s) => s.searchHistory)
  const runSearch = useApp((s) => s.runSearch)
  const clearSearch = useApp((s) => s.clearSearch)
  const removeSearchHistory = useApp((s) => s.removeSearchHistory)
  const clearSearchHistory = useApp((s) => s.clearSearchHistory)

  const wdParam = params.get('wd') ?? ''
  const forceToken = (location.state as { forceSearch?: number } | null)?.forceSearch ?? 0
  const [siteFilter, setSiteFilter] = useState<string | null>(() =>
    savedSearchUi.wd === wdParam ? savedSearchUi.siteFilter : null
  )

  const usable = useMemo(
    () => sites.filter((s) => s.enabled && s.searchable && !s.unsupported),
    [sites]
  )

  useEffect(() => {
    if (wdParam) {
      savedSearchUi.wd = wdParam
      savedSearchUi.siteFilter = siteFilter
    }
  }, [wdParam, siteFilter])

  // 顶部搜索框进来时自动开搜；从详情页返回相同关键词且已有缓存结果时直接复用，不重搜
  useEffect(() => {
    if (!wdParam || !usable.length) return
    const isForced = forceToken > 0 && forceToken !== savedSearchUi.handledForce
    const cur = useApp.getState().search
    const hasReusableCache = cur.wd === wdParam && (cur.running || cur.results.length > 0)

    if (isForced || !hasReusableCache) {
      if (isForced) savedSearchUi.handledForce = forceToken
      savedSearchUi.wd = wdParam
      savedSearchUi.siteFilter = null
      savedSearchUi.scrollTop = 0
      setSiteFilter(null)
      document.querySelector('.app-content')?.scrollTo({ top: 0 })
      void runSearch(wdParam)
    } else {
      savedSearchUi.wd = wdParam
      setSiteFilter(savedSearchUi.siteFilter)
    }
  }, [wdParam, usable.length, forceToken, runSearch])

  // 在 DOM 卸载前同步记录滚动位置，并在返回绘制前同步恢复，避免卸载后容器高度坍塌把 scrollTop 归零覆盖
  useLayoutEffect(() => {
    if (!wdParam) return
    const container = document.querySelector('.app-content')
    if (!container) return
    let alive = true
    const isSameKeyword = savedSearchUi.wd === wdParam
    const isForced = forceToken > 0 && forceToken !== savedSearchUi.handledForce
    const targetTop = isSameKeyword && !isForced ? savedSearchUi.scrollTop : 0
    if (targetTop > 0) {
      container.scrollTop = targetTop
      requestAnimationFrame(() => {
        if (alive) container.scrollTop = targetTop
      })
    }
    const onScroll = (): void => {
      savedSearchUi.scrollTop = container.scrollTop
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      alive = false
      savedSearchUi.scrollTop = container.scrollTop
      container.removeEventListener('scroll', onScroll)
    }
  }, [wdParam, forceToken])

  const { merged } = useMemo(
    () =>
      mergeResults(search.results, {
        keyword: search.wd
      }),
    [search.results, search.wd]
  )

  const visible = useMemo(() => {
    if (!siteFilter) return merged
    return merged.flatMap((v) => {
      if (!v.allSiteKeys.includes(siteFilter)) return []
      const picked =
        v.siteKey === siteFilter ? v : v.alternatives.find((a) => a.siteKey === siteFilter)
      if (!picked) return []
      return [{ ...picked, vod_pic: picked.vod_pic || v.vod_pic, allSiteKeys: [picked.siteKey], alternatives: [] }]
    })
  }, [merged, siteFilter])

  const okSites = search.results.filter((r) => r.ok)
  const failedSites = search.results.filter((r) => !r.ok)
  const hitCount = okSites.reduce((sum, r) => sum + r.list.length, 0)
  const progressTotal = search.total || usable.length

  function clearResults(): void {
    savedSearchUi.wd = ''
    savedSearchUi.siteFilter = null
    savedSearchUi.scrollTop = 0
    clearSearch()
    setSiteFilter(null)
    setParams({}, { replace: true })
  }

  function refreshSearch(): void {
    if (!wdParam || !usable.length) return
    savedSearchUi.wd = wdParam
    savedSearchUi.siteFilter = null
    savedSearchUi.scrollTop = 0
    setSiteFilter(null)
    document.querySelector('.app-content')?.scrollTo({ top: 0 })
    void runSearch(wdParam)
  }

  /**
   * 搜索结果海报墙的事件委托兜底：
   * VodCard 自身的 onClick 会 stopPropagation，正常路径只跳转一次；
   * 若卡片点击被子元素/外层吞掉，这里仍能根据 data-site-key/data-vod-id 进入对应详情页。
   */
  function onGridNavigate(e: MouseEvent<HTMLDivElement> | KeyboardEvent<HTMLDivElement>): void {
    if ('button' in e && (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) return
    const card = (e.target as HTMLElement | null)?.closest<HTMLElement>('.vod-card')
    if (!card) return
    const to = buildVodDetailPath({ ...card.dataset }, useApp.getState().sites)
    if (to) navigate(to)
    else useApp.getState().notify('该影片缺少详情标识，无法打开详情', 'warn')
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">聚合搜索</div>
          <div className="page-sub">
            {wdParam
              ? `「${search.wd || wdParam}」· ${okSites.length}/${progressTotal} 个站点有响应 · 命中 ${hitCount} 条 · 合并后 ${merged.length} 部`
              : '在顶部搜索框输入片名即可聚合搜索全部已启用影视源'}
          </div>
        </div>
        <div className="page-actions">
          {search.running ? (
            <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
              <span className="spin" />
              正在搜索 {search.done}/{progressTotal}
            </span>
          ) : null}
          {wdParam ? (
            <>
              <button
                type="button"
                className="btn btn-sm"
                disabled={search.running}
                onClick={refreshSearch}
              >
                <Icon name="refresh" size={13} /> 重新搜索
              </button>
              <button type="button" className="btn btn-sm" onClick={clearResults}>
                清空结果
              </button>
            </>
          ) : null}
        </div>
      </div>

      {!usable.length ? (
        <EmptyState
          icon={<Icon name="screen-off" size={26} />}
          title="没有可用的影视源"
          desc="先到「设置」导入配置源，再到「影视源」页启用对应站点。"
          actions={
            <Link className="btn btn-primary" to="/sites">
              前往影视源
            </Link>
          }
        />
      ) : !wdParam ? (
        <>
          <EmptyState
            icon={<Icon name="search" size={26} />}
            title="输入片名开始聚合搜索"
            desc="支持按片名、演员或关键词一次检索所有已启用站点。"
            actions={
              <Link className="btn btn-primary" to="/">
                返回首页
              </Link>
            }
          />
          {searchHistory.length > 0 ? (
            <section className="section">
              <div className="section-head">
                <div className="section-title">最近搜索</div>
                <button type="button" className="btn btn-sm btn-ghost" onClick={clearSearchHistory}>
                  清空记录
                </button>
              </div>
              <div className="chips">
                {searchHistory.map((item) => (
                  <span key={item} className="chip search-history-chip">
                    <button
                      type="button"
                      className="search-history-chip-btn"
                      onClick={() => navigate(`/search?wd=${encodeURIComponent(item)}`, { state: { forceSearch: Date.now() } })}
                    >
                      {item}
                    </button>
                    <button
                      type="button"
                      className="search-history-chip-del"
                      title="删除"
                      onClick={() => removeSearchHistory(item)}
                    >
                      <Icon name="close" size={11} />
                    </button>
                  </span>
                ))}
              </div>
            </section>
          ) : null}
        </>
      ) : (
        <>
          <div className="chips" style={{ marginBottom: 14 }}>
            <button
              type="button"
              className={`chip ${siteFilter === null ? 'active' : ''}`}
              onClick={() => setSiteFilter(null)}
            >
              全部站点
              <span className="chip-count">{merged.length}</span>
            </button>
            {search.results.map((r) => (
              <button
                key={r.siteKey}
                type="button"
                className={`chip ${siteFilter === r.siteKey ? 'active' : ''}`}
                onClick={() => setSiteFilter(siteFilter === r.siteKey ? null : r.siteKey)}
                title={r.ok ? `用时 ${r.ms}ms` : r.message}
              >
                <span className={`dot ${r.ok && r.list.length ? 'ok' : r.ok ? '' : 'bad'}`} />
                {r.siteName}
                <span className="chip-count">{r.list.length}</span>
              </button>
            ))}
          </div>

          {search.running || search.results.length ? (
            visible.length ? (
              <div
                className="poster-grid"
                onClick={onGridNavigate}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') onGridNavigate(e)
                }}
              >
                {visible.map((vod) => (
                  <VodCard key={`${vod.siteKey}-${vod.vod_id}`} vod={vod} />
                ))}
              </div>
            ) : (
              <EmptyState
                title={search.running ? '正在加载…' : '这里还没有内容'}
                desc={
                  search.running
                    ? '正在等待其余站点响应，结果会陆续出现。'
                    : '换个关键词试试，或者检查站点是否可用。'
                }
              />
            )
          ) : null}

          {!search.running && search.results.length && failedSites.length ? (
            <details className="failed-sites">
              <summary>
                {failedSites.length} 个站点没有返回结果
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
