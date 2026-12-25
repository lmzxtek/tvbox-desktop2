import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { detailKey, libraryKey, toFavoriteInput, useApp } from '@/store/useApp'
import { formatBytes, formatClock } from '@/utils/format'
import { buildEpisodeGroups, findEpisodeGroupIndex, matchEpisodeIndex, pickPlayableLine } from '@/utils/media'
import { parseDetailParams } from '@/utils/detailRoute'

/** 从列表页/收藏/历史里先凑出来的一份「已知信息」，用来把详情页的头几秒填满 */
interface PreviewInfo {
  name: string
  pic?: string
  remarks?: string
  score?: string
}

/** 同一部片往返播放页时记忆选集线路、正倒序与选集容器滚动位置 */
const savedDetailUi = {
  key: '',
  lineIndex: 0,
  reversed: false,
  episodeScrollTop: 0
}

/** 仅滚动指定容器，将目标元素置于其垂直居中位置，不拉动外层页面 */
function centerChildInScrollBox(container: HTMLElement | null, child: HTMLElement | null): void {
  if (!container || !child) return
  const cRect = container.getBoundingClientRect()
  const tRect = child.getBoundingClientRect()
  const targetTop =
    container.scrollTop + (tRect.top - cRect.top) - (container.clientHeight - tRect.height) / 2
  container.scrollTop = Math.max(0, targetTop)
}

export function Detail(): JSX.Element {
  const location = useLocation()
  const { siteKey, vodId } = parseDetailParams(location.pathname)
  const navigate = useNavigate()
  const sites = useApp((s) => s.sites)
  const details = useApp((s) => s.details)
  const loadDetail = useApp((s) => s.loadDetail)
  const searchResults = useApp((s) => s.search.results)
  const browseResults = useApp((s) => s.browse.results)
  const favorites = useApp((s) => s.favorites)
  const history = useApp((s) => s.history)
  const toggleFavorite = useApp((s) => s.toggleFavorite)

  /**
   * 从搜索页点进来时数据在 search.results，从分类浏览点进来时在 browse.results。
   * 两个都要看，否则分类浏览进来的详情页既拿不到片源列表、也没有可用的已知信息。
   */
  const crossResults = useMemo(() => {
    const hasSite = (rs: typeof searchResults): boolean => rs.some((r) => r.siteKey === siteKey)
    if (hasSite(searchResults)) return searchResults
    if (hasSite(browseResults)) return browseResults
    return searchResults
  }, [searchResults, browseResults, siteKey])

  const [favoriteBusy, setFavoriteBusy] = useState(false)

  const key = detailKey(siteKey, vodId)
  const detail = details[key]
  const site = sites.find((s) => s.key === siteKey)
  const favorited = favorites.some((f) => libraryKey(f.siteKey, f.vodId) === libraryKey(siteKey, vodId))

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [retrySeq, setRetrySeq] = useState(0)
  const [lineIndex, setLineIndex] = useState(() => (savedDetailUi.key === key ? savedDetailUi.lineIndex : 0))
  const [descOpen, setDescOpen] = useState(false)
  const [descOverflow, setDescOverflow] = useState(false)
  const [reversed, setReversed] = useState(() => (savedDetailUi.key === key ? savedDetailUi.reversed : false))
  const descRef = useRef<HTMLDivElement | null>(null)
  const episodeGridRef = useRef<HTMLDivElement | null>(null)

  /**
   * 点进来的那张卡上其实已经有片名、海报、备注了 —— 先拿它把详情页画出来。
   *
   * 详情要等一到三秒（一个站点一次请求），以前这段时间只有一个转圈，
   * 页面看上去像卡住了。搜索/分类的结果、收藏、观看历史都留着这些字段，
   * 按优先级找一遍；都没有（比如直接刷新详情页）才回退到骨架屏。
   */
  const preview = useMemo<PreviewInfo | null>(() => {
    for (const r of crossResults) {
      if (r.siteKey !== siteKey) continue
      const hit = r.list.find((v) => v.vod_id === vodId)
      if (hit) {
        return {
          name: hit.vod_name,
          pic: hit.vod_pic,
          remarks: hit.vod_remarks,
          score: hit.vod_score
        }
      }
    }
    const fav = favorites.find((f) => f.siteKey === siteKey && f.vodId === vodId)
    if (fav) return { name: fav.name, pic: fav.pic, remarks: fav.remarks, score: fav.score }
    for (const g of history) {
      const h = g.items.find((i) => i.siteKey === siteKey && i.vodId === vodId)
      if (h) return { name: h.name, pic: h.pic }
    }
    return null
  }, [crossResults, favorites, history, siteKey, vodId])

  useLayoutEffect(() => {
    document.querySelector('.app-content')?.scrollTo({ top: 0 })
  }, [siteKey, vodId])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    setLineIndex(0)
    setDescOpen(false)
    if (!siteKey || !vodId) {
      setError('影片标识不完整，请返回列表重新点击')
      setLoading(false)
      return
    }
    loadDetail(siteKey, vodId)
      .then((d) => {
        if (!alive) return
        // 优先选中上次观看记录对应的线路；其次保留同片返回时的线路；最后选可直播线路
        let nextLine = pickPlayableLine(d.lines)
        const curHistory = useApp.getState().history
        let matchedHistoryLine = -1
        for (const g of curHistory) {
          const hit = g.items.find((i) => i.siteKey === siteKey && i.vodId === vodId)
          if (hit && hit.lineIndex >= 0 && hit.lineIndex < d.lines.length) {
            matchedHistoryLine = hit.lineIndex
            break
          }
        }
        if (matchedHistoryLine >= 0) {
          nextLine = matchedHistoryLine
        } else if (savedDetailUi.key === key && savedDetailUi.lineIndex >= 0 && savedDetailUi.lineIndex < d.lines.length) {
          nextLine = savedDetailUi.lineIndex
        }
        setLineIndex(nextLine)
        setLoading(false)
      })
      .catch((err: Error) => {
        if (alive) {
          setError(err.message)
          setLoading(false)
        }
      })
    return () => {
      alive = false
    }
  }, [siteKey, vodId, loadDetail, retrySeq])

  const line = detail?.lines[lineIndex]
  const rawEpisodes = line?.episodes ?? []
  const episodeGroups = useMemo(
    () => buildEpisodeGroups(rawEpisodes, reversed),
    [rawEpisodes, reversed]
  )
  const [epGroupIndex, setEpGroupIndex] = useState(0)

  /** 当前影片在观看历史中的最近记录，用于「继续播放」直达上次线路与集数 */
  const resumeInfo = useMemo(() => {
    if (!detail?.lines.length) return null
    for (const g of history) {
      const hit = g.items.find((i) => i.siteKey === siteKey && i.vodId === vodId)
      if (!hit) continue
      const targetLineIdx =
        hit.lineIndex >= 0 && hit.lineIndex < detail.lines.length ? hit.lineIndex : lineIndex
      const targetLine = detail.lines[targetLineIdx]
      if (!targetLine?.episodes.length) continue
      const epMatch = hit.epName
        ? matchEpisodeIndex(targetLine.episodes, hit.epName, hit.epIndex)
        : { index: Math.max(0, Math.min(hit.epIndex, targetLine.episodes.length - 1)), matched: true }
      const targetEp = targetLine.episodes[epMatch.index]
      return {
        lineIndex: targetLineIdx,
        epIndex: epMatch.index,
        epName: targetEp?.name || hit.epName,
        position: hit.position
      }
    }
    return null
  }, [history, detail, siteKey, vodId, lineIndex])

  useEffect(() => {
    if (!episodeGroups.length) {
      setEpGroupIndex(0)
      return
    }
    if (resumeInfo?.lineIndex === lineIndex) {
      setEpGroupIndex(findEpisodeGroupIndex(episodeGroups, resumeInfo.epIndex))
    } else {
      setEpGroupIndex(0)
    }
  }, [key, lineIndex, reversed, episodeGroups, resumeInfo?.lineIndex, resumeInfo?.epIndex])

  const safeGroupIndex = Math.min(epGroupIndex, Math.max(0, episodeGroups.length - 1))
  const episodes = episodeGroups[safeGroupIndex]?.items ?? []

  useEffect(() => {
    savedDetailUi.key = key
    savedDetailUi.lineIndex = lineIndex
    savedDetailUi.reversed = reversed
  }, [key, lineIndex, reversed])

  // 仅在收起状态下真实超出 3 行时才显示渐隐遮罩与「展开」按钮
  useLayoutEffect(() => {
    const el = descRef.current
    if (!el || !detail?.vod_content) {
      setDescOverflow(false)
      return
    }
    const measure = (): void => {
      if (descOpen) return
      setDescOverflow(el.scrollHeight > el.clientHeight + 1)
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [detail?.vod_content, descOpen])

  // 选集容器定位：有高亮「继续播放」集数时自动滚动居中；无历史时恢复上次选集滚动位置
  useLayoutEffect(() => {
    const grid = episodeGridRef.current
    if (!grid || !episodes.length) return
    let alive = true
    const activeEl = grid.querySelector<HTMLElement>('.episode.active')
    if (activeEl) {
      centerChildInScrollBox(grid, activeEl)
      requestAnimationFrame(() => {
        if (alive) centerChildInScrollBox(grid, grid.querySelector<HTMLElement>('.episode.active'))
      })
    } else if (savedDetailUi.key === key && savedDetailUi.lineIndex === lineIndex && savedDetailUi.episodeScrollTop > 0) {
      const target = savedDetailUi.episodeScrollTop
      grid.scrollTop = target
      requestAnimationFrame(() => {
        if (alive) grid.scrollTop = target
      })
    }
    const onScroll = (): void => {
      savedDetailUi.key = key
      savedDetailUi.lineIndex = lineIndex
      savedDetailUi.episodeScrollTop = grid.scrollTop
    }
    grid.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      alive = false
      savedDetailUi.key = key
      savedDetailUi.lineIndex = lineIndex
      savedDetailUi.episodeScrollTop = grid.scrollTop
      grid.removeEventListener('scroll', onScroll)
    }
  }, [key, lineIndex, reversed, safeGroupIndex, resumeInfo?.lineIndex, resumeInfo?.epIndex, episodes.length])

  if (loading && !detail) {
    return (
      <div className="page">
        <div className="detail-head">
          <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
            <Icon name="chevron-left" size={14} /> 返回
          </button>
          <span className="text-3 fs-12">
            {site?.name ?? siteKey}
            {site?.sourceName ? ` · ${site.sourceName}` : ''}
          </span>
        </div>

        <div className="detail-hero">
          <Poster src={preview?.pic} name={preview?.name ?? ''} className="poster-detail" />
          <div className="detail-info">
            <h1 className="detail-title">
              {preview?.name ?? <span className="skeleton sk-title" />}
            </h1>
            <div className="detail-meta">
              {preview?.score && Number(preview.score) > 0 ? (
                <span className="detail-score">{Number(preview.score).toFixed(1)}</span>
              ) : null}
              {preview?.remarks ? <span className="tag tag-outline">{preview.remarks}</span> : null}
            </div>
            <div className="detail-pending">
              <span className="spin" /> 正在获取线路与剧集…
            </div>
          </div>
        </div>

        <div className="section">
          <div className="section-head">
            <div className="section-title">选集</div>
            <span className="text-3 fs-12">正在获取剧集列表…</span>
          </div>
          <div className="episode-grid">
            {Array.from({ length: 24 }, (_, i) => (
              <span key={i} className="skeleton sk-ep" />
            ))}
          </div>
        </div>
      </div>
    )
  }

  if (error && !detail) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <div className="page-title">影片详情</div>
            <div className="page-sub">{site?.name ?? siteKey}</div>
          </div>
        </div>
        <EmptyState
          icon={<Icon name="alert" size={26} />}
          title="获取详情失败"
          desc={error}
          actions={
            <>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setRetrySeq((n) => n + 1)}
              >
                重试
              </button>
              <button type="button" className="btn" onClick={() => navigate(-1)}>
                返回
              </button>
              <Link className="btn" to="/sites">
                检查影视源
              </Link>
            </>
          }
        />
      </div>
    )
  }

  if (!detail) return <div className="page" />

  const meta = [
    detail.vod_year,
    detail.vod_area,
    detail.type_name,
    detail.vod_remarks
  ].filter(Boolean)

  return (
    <div className="page">
      <div className="detail-head">
        <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
          <Icon name="chevron-left" size={14} /> 返回
        </button>
        <span className="text-3 fs-12">
          {detail.siteName}
          {site?.sourceName ? ` · ${site.sourceName}` : ''}
        </span>
      </div>

      <div className="detail-hero">
        <Poster src={detail.vod_pic} name={detail.vod_name} className="poster-detail" />
        <div className="detail-info">
          <h1 className="detail-title">{detail.vod_name}</h1>
          <div className="detail-meta">
            {detail.vod_score && Number(detail.vod_score) > 0 ? (
              <span className="detail-score">{Number(detail.vod_score).toFixed(1)}</span>
            ) : null}
            {meta.map((m) => (
              <span key={m} className="tag tag-outline">
                {m}
              </span>
            ))}
          </div>

          {detail.vod_director || detail.vod_actor ? (
            <div className="detail-crew">
              {detail.vod_director ? (
                <div>
                  <span className="text-3">导演</span> {detail.vod_director}
                </div>
              ) : null}
              {detail.vod_actor ? (
                <div>
                  <span className="text-3">主演</span> {detail.vod_actor}
                </div>
              ) : null}
            </div>
          ) : null}

          {detail.vod_content ? (
            <div className="detail-desc-wrap">
              <div
                ref={descRef}
                className={`detail-desc${descOpen ? ' open' : descOverflow ? ' is-clamped' : ''}`}
              >
                {detail.vod_content}
              </div>
              {descOverflow || descOpen ? (
                <button
                  type="button"
                  className="detail-desc-toggle"
                  onClick={() => setDescOpen((v) => !v)}
                >
                  {descOpen ? '收起' : '展开全部'}
                </button>
              ) : null}
            </div>
          ) : null}

          {detail.lines.length ? (
            <div className="detail-actions">
              <Link
                className="btn btn-primary"
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${
                  resumeInfo ? resumeInfo.lineIndex : lineIndex
                }/${resumeInfo ? resumeInfo.epIndex : 0}`}
              >
                <Icon name="play" size={15} />{' '}
                {resumeInfo
                  ? `继续播放 · ${resumeInfo.epName}${resumeInfo.position > 5 ? ` ${formatClock(resumeInfo.position)}` : ''}`
                  : '立即播放'}
              </Link>
              <button
                type="button"
                className={`btn${favorited ? ' btn-ghost' : ''}`}
                disabled={favoriteBusy}
                onClick={() => {
                  setFavoriteBusy(true)
                  void toggleFavorite(toFavoriteInput(detail)).finally(() => setFavoriteBusy(false))
                }}
              >
                <Icon name="star" size={15} />
                {favorited ? '已收藏' : '收藏'}
              </button>
              <span className="text-3 fs-12">
                共 {detail.lines.length} 条线路，{detail.lines.reduce((n, l) => n + l.episodes.length, 0)} 个剧集
              </span>
            </div>
          ) : (
            <div className="banner banner-warn" style={{ marginTop: 8 }}>
              当前站点未返回可播放的剧集，换个来源试试。
            </div>
          )}
        </div>
      </div>

      {detail.lines.length ? (
        <div className="section">
          <div className="section-head">
            <div className="section-title">选集</div>
            <button type="button" className="btn btn-sm" onClick={() => setReversed((v) => !v)}>
              <Icon name="filter" size={13} /> {reversed ? '正序' : '倒序'}
            </button>
          </div>

          <div className="panel panel-body-pad detail-episodes-panel">
            {detail.lines.length > 1 ? (
              <div className="chips">
                {detail.lines.map((l, i) => (
                  <button
                    key={`${l.name}-${i}`}
                    type="button"
                    className={`chip ${i === lineIndex ? 'active' : ''}`}
                    onClick={() => setLineIndex(i)}
                  >
                    {l.name}
                    <span className="chip-count">{l.episodes.length}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {episodeGroups.length > 1 ? (
              <div className="ep-group-tabs" role="tablist" aria-label="集数分组">
                {episodeGroups.map((g, i) => (
                  <button
                    key={g.label}
                    type="button"
                    role="tab"
                    aria-selected={i === safeGroupIndex}
                    className={`ep-group-tab ${i === safeGroupIndex ? 'active' : ''}`}
                    onClick={() => {
                      savedDetailUi.episodeScrollTop = 0
                      if (episodeGridRef.current) episodeGridRef.current.scrollTop = 0
                      setEpGroupIndex(i)
                    }}
                  >
                    {g.label}
                  </button>
                ))}
              </div>
            ) : null}

            <div
              ref={episodeGridRef}
              className={`episode-grid ${episodes.some((e) => e.name.length > 18) ? 'episode-grid-wide' : ''}`}
            >
              {episodes.map((ep) => {
                const isResume =
                  resumeInfo?.lineIndex === lineIndex && resumeInfo.epIndex === ep.index
                return (
                  <Link
                    key={`${ep.index}-${ep.url}`}
                    className={`episode${isResume ? ' active' : ''}`}
                    to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${ep.index}`}
                    title={ep.size ? `${ep.name} · ${formatBytes(ep.size)}` : ep.name}
                  >
                    {ep.name}
                  </Link>
                )
              })}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
