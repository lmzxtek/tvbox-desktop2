import Artplayer from 'artplayer'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom'
import { writeText as copyToClipboard } from '@tauri-apps/plugin-clipboard-manager'
import type {
  DanmakuAnimeOption,
  DanmakuItem,
  DanmakuLoadResult,
  DanmakuSettings,
  DanmakuSource,
  ParseResult,
  SubtitleTrack
} from '@shared/types'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { detailKey, useApp } from '@/store/useApp'
import { createArt, getHlsTimeCuts, loadArtDanmaku, setDanmakuVisible } from '@/utils/artplayer'
import { formatClock } from '@/utils/format'
import { toFilteredHlsTime, toOriginalHlsTime } from '@/utils/hlsAds'
import {
  clearAllSkipConfigs,
  clearSkipConfig,
  formatSkipTime,
  getSkipConfig,
  parseSkipTime,
  setSkipConfig,
  type VodSkipConfig
} from '@/utils/skipConfig'
import {
  buildEpisodeGroups,
  extractEpisodeNumber,
  findEpisodeGroupIndex,
  isDirectMedia,
  matchEpisodeIndex,
  pickPlayableLine
} from '@/utils/media'
import { normalizeName } from '@/utils/normalize'

const PLAYBACK_TOAST_DURATION = 6000
const DM_LOCK_STORAGE_KEY = 'tvbox_danmaku_locks'
const DM_LOCK_MAX = 200
const DM_SOURCE_LABEL: Record<DanmakuSource, string> = {
  dandan: '自定义 API',
  tencent: '腾讯视频',
  bilibili: 'B站',
  iqiyi: '爱奇艺',
  youku: '优酷'
}

interface DanmakuLock {
  animeId: string
  source: DanmakuSource
  title?: string
  updatedAt: number
}

function readDanmakuLocks(): Record<string, DanmakuLock> {
  try {
    const raw = localStorage.getItem(DM_LOCK_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, DanmakuLock>)
      : {}
  } catch {
    return {}
  }
}

function getDanmakuLock(title: string): DanmakuLock | null {
  const k = normalizeName(title)
  if (!k) return null
  return readDanmakuLocks()[k] ?? null
}

function setDanmakuLock(title: string, lock: Omit<DanmakuLock, 'updatedAt'>): DanmakuLock | null {
  const k = normalizeName(title)
  if (!k) return null
  const map = readDanmakuLocks()
  const entry: DanmakuLock = { ...lock, updatedAt: Date.now() }
  delete map[k]
  map[k] = entry
  const keys = Object.keys(map)
  if (keys.length > DM_LOCK_MAX) {
    keys
      .sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0))
      .slice(0, keys.length - DM_LOCK_MAX)
      .forEach((old) => delete map[old])
  }
  try {
    localStorage.setItem(DM_LOCK_STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* ignore quota errors */
  }
  return entry
}

function removeDanmakuLock(title: string): void {
  const k = normalizeName(title)
  if (!k) return
  const map = readDanmakuLocks()
  if (!(k in map)) return
  delete map[k]
  try {
    localStorage.setItem(DM_LOCK_STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* ignore */
  }
}

function originalPlayhead(art: Artplayer | null): number {
  return toOriginalHlsTime(art?.currentTime || 0, getHlsTimeCuts(art))
}

function centerActiveInBox(box: HTMLElement | null, selector: string, resetIfMissing = false): void {
  if (!box) return
  const active = box.querySelector<HTMLElement>(selector)
  if (!active) {
    if (resetIfMissing) box.scrollTop = 0
    return
  }
  const bRect = box.getBoundingClientRect()
  const aRect = active.getBoundingClientRect()
  const top = box.scrollTop + (aRect.top - bRect.top) - (box.clientHeight - aRect.height) / 2
  box.scrollTop = Math.max(0, top)
}

export function Player(): JSX.Element {
  const params = useParams()
  const siteKey = params.siteKey ?? ''
  const vodId = params.vodId ?? ''
  const lineIndex = Number(params.lineIndex ?? 0) || 0
  const epIndex = Number(params.epIndex ?? 0) || 0

  const navigate = useNavigate()
  const location = useLocation()
  const playbackPath = location.pathname
  const sites = useApp((s) => s.sites)
  const details = useApp((s) => s.details)
  const loadDetail = useApp((s) => s.loadDetail)
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const notify = useApp((s) => s.notify)
  const dismiss = useApp((s) => s.dismiss)
  const recordHistory = useApp((s) => s.recordHistory)

  const containerRef = useRef<HTMLDivElement>(null)
  const episodeListRef = useRef<HTMLDivElement>(null)
  const dmAnimeListRef = useRef<HTMLDivElement>(null)
  const dmEpListRef = useRef<HTMLDivElement>(null)
  const artRef = useRef<Artplayer | null>(null)
  /** 同一集播放失败时最多自动切一次线路，避免循环切线 */
  const autoSwitchedEpRef = useRef('')
  const playbackRef = useRef<{
    path: string
    adToastShown: boolean
    danmakuItems: DanmakuItem[]
    pendingDanmakuToast: boolean
  } | null>(null)
  const nextTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const autoPlayNextRef = useRef(true)
  autoPlayNextRef.current = settings?.autoPlayNext !== false
  const nextEpInfoRef = useRef<{ index: number; name: string }>({ index: -1, name: '' })
  const goToNextRef = useRef<() => void>(() => undefined)
  const danmakuSettingsRef = useRef<DanmakuSettings>({
    enabled: false,
    apiBase: '',
    opacity: 0.8,
    fontSize: 22,
    area: 50,
    speed: 7,
    antiOverlap: true,
    modes: [0, 1, 2]
  })
  if (settings?.danmaku) danmakuSettingsRef.current = settings.danmaku

  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [hint, setHint] = useState('')
  /** 正在向解析接口换地址 */
  const [resolving, setResolving] = useState(false)
  /** 这一次是靠哪条路换出的地址，或者为什么没换出来 */
  const [resolveNote, setResolveNote] = useState('')
  const [resolved, setResolved] = useState<ParseResult | null>(null)
  const [codecWarn, setCodecWarn] = useState(false)

  // 弹幕状态与手动匹配弹窗
  const [dmLoading, setDmLoading] = useState(false)
  const [dmInfo, setDmInfo] = useState<{
    count: number
    source: string
    label: string
    animeId?: string
    episodeId?: string
    error?: string
  }>({ count: 0, source: '', label: '' })
  const [dmModalOpen, setDmModalOpen] = useState(false)
  const [dmKeyword, setDmKeyword] = useState('')
  const [dmSearching, setDmSearching] = useState(false)
  const [dmAnimes, setDmAnimes] = useState<DanmakuAnimeOption[]>([])
  const [dmSelectedAnimeId, setDmSelectedAnimeId] = useState('')
  const [dmUrlInput, setDmUrlInput] = useState('')
  const [dmActionBusy, setDmActionBusy] = useState(false)
  const [dmEpReversed, setDmEpReversed] = useState(false)
  const [dmEpGroupIndex, setDmEpGroupIndex] = useState(0)
  const [epReversed, setEpReversed] = useState(false)
  const [epGroupIndex, setEpGroupIndex] = useState(0)
  const [sideCollapsed, setSideCollapsed] = useState(false)
  const [urlExpanded, setUrlExpanded] = useState(false) // 播放链接展示区展开状态
  const [dmLocked, setDmLocked] = useState<DanmakuLock | null>(null)
  const [playerHost, setPlayerHost] = useState<HTMLElement | null>(null)
  const [nextCountdown, setNextCountdown] = useState<number | null>(null)

  // 片头/片尾跳过配置
  const [skipModalOpen, setSkipModalOpen] = useState(false)
  const [skipConfigData, setSkipConfigData] = useState<VodSkipConfig | null>(null)
  const [introStartInput, setIntroStartInput] = useState('')
  const [introEndInput, setIntroEndInput] = useState('')
  const [endStartInput, setEndStartInput] = useState('')
  const [endEndInput, setEndEndInput] = useState('')
  /** 记录上次跳过通知时间，避免频繁弹出 */
  const lastSkipToastRef = useRef<number>(0)
  /** 标记当前区间是否已跳过，防止同一区间重复触发 */
  const skippedRef = useRef<{ intro: boolean; end: boolean }>({ intro: false, end: false })

  const clearNextCountdown = useCallback((): void => {
    if (nextTimerRef.current) {
      clearInterval(nextTimerRef.current)
      nextTimerRef.current = null
    }
    setNextCountdown(null)
  }, [])

  const detail = details[detailKey(siteKey, vodId)]
  const site = sites.find((s) => s.key === siteKey)
  const line = detail?.lines[lineIndex]
  const episode = line?.episodes[epIndex]
  const nextEpisodeIdx = line && epIndex < line.episodes.length - 1 ? epIndex + 1 : -1
  nextEpInfoRef.current = {
    index: nextEpisodeIdx,
    name: nextEpisodeIdx >= 0 ? line?.episodes[nextEpisodeIdx]?.name ?? `第 ${nextEpisodeIdx + 1} 集` : ''
  }
  goToNextRef.current = () => {
    if (nextEpInfoRef.current.index < 0) return
    navigate(
      `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${nextEpInfoRef.current.index}`,
      { replace: true }
    )
  }

  useEffect(() => {
    setDmLocked(detail?.vod_name ? getDanmakuLock(detail.vod_name) : null)
  }, [detail?.vod_name])

  const referer = useMemo(() => {
    const api = site?.api ?? ''
    if (!/^https?:\/\//i.test(api)) return undefined
    try {
      return `${new URL(api).origin}/`
    } catch {
      return undefined
    }
  }, [site?.api])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    setDmAnimes([])
    // 重置跳过标记，新一集需要重新判断
    skippedRef.current = { intro: false, end: false }
    setDmSelectedAnimeId('')
    loadDetail(siteKey, vodId)
      .then(() => {
        if (alive) setLoading(false)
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
  }, [siteKey, vodId, loadDetail])

  // 换集时重建播放器实例：Artplayer 的 url 不支持热切换 hls 流。
  //
  // 很多采集站的线路给的不是直链，而是一个分享页地址（素博的 subyun 线路就是
  // https://play.xluuss.com/play/nelOoxJd 这种）。这种地址直接丢给 Artplayer 只会报错，
  // 所以先让主进程解析一遍：它通常自己读一遍那个页面就能拿到 m3u8，读不出来才问解析接口。
  useEffect(() => {
    if (playbackRef.current?.path !== playbackPath) {
      playbackRef.current = { path: playbackPath, adToastShown: false, danmakuItems: [], pendingDanmakuToast: false }
    }
    const playback = playbackRef.current
    const el = containerRef.current
    if (loading || !el || !episode) return
    el.innerHTML = ''
    setHint('')
    setError('')
    setResolving(false)
    setResolveNote('')
    setResolved(null)
    setCodecWarn(false)

    let alive = true
    let art: Artplayer | null = null
    let lastSaved = 0
    const raw = episode.url
    const epKey = `${siteKey}:${vodId}:${epIndex}`

    const tryAutoSwitchLine = (): boolean => {
      if (!detail || detail.lines.length < 2) return false
      if (autoSwitchedEpRef.current === epKey) return false
      for (let offset = 1; offset < detail.lines.length; offset++) {
        const nextIdx = (lineIndex + offset) % detail.lines.length
        const nextLine = detail.lines[nextIdx]
        if (!nextLine?.episodes.length) continue
        autoSwitchedEpRef.current = epKey
        const matched = matchEpisodeIndex(nextLine.episodes, episode.name, epIndex)
        const curSec = Math.floor(originalPlayhead(artRef.current))
        notify(`当前线路播放失败，已自动切换至「${nextLine.name}」`, 'warn')
        navigate(
          `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${nextIdx}/${matched.index}`,
          { replace: true, state: matched.matched && curSec > 1 ? { resumeAt: curSec } : undefined }
        )
        return true
      }
      return false
    }

    // 计算本集起播续播秒数：优先取切线传入的 resumeAt，其次取历史记录中本集的保存进度
    const stateResumeAt = Number((location.state as { resumeAt?: number } | null)?.resumeAt ?? 0)
    let pendingResumeSec = Number.isFinite(stateResumeAt) && stateResumeAt > 1 ? Math.floor(stateResumeAt) : 0
    let explicitResume = pendingResumeSec > 0
    if (!pendingResumeSec) {
      const curEpNum = extractEpisodeNumber(episode.name)
      for (const g of useApp.getState().history) {
        const hit = g.items.find((i) => i.siteKey === siteKey && i.vodId === vodId)
        if (!hit || hit.position <= 5) continue
        const sameEp =
          (hit.lineIndex === lineIndex && hit.epIndex === epIndex) ||
          hit.epName === episode.name ||
          (curEpNum !== null && extractEpisodeNumber(hit.epName) === curEpNum)
        if (sameEp && (!hit.duration || hit.position < hit.duration - 10)) {
          pendingResumeSec = Math.floor(hit.position)
        }
        break
      }
    }
    let resumedOnce = false

    const save = (force = false): void => {
      if (!art) return
      const curPos = Math.floor(originalPlayhead(art))
      // 尚未完成自动续播跳转时，不以 0 秒覆盖历史进度
      if (pendingResumeSec > 0 && !resumedOnce && curPos === 0) return
      const now = Date.now()
      if (!force && now - lastSaved < 5000) return
      lastSaved = now
      void recordHistory({
        siteKey,
        siteName: site?.name ?? siteKey,
        vodId,
        name: detail?.vod_name ?? siteKey,
        pic: detail?.vod_pic,
        lineIndex,
        epIndex,
        epName: episode.name,
        position: curPos,
        duration: Number.isFinite(art.duration) ? Math.floor(toOriginalHlsTime(art.duration, getHlsTimeCuts(art))) : 0
      })
    }

    const mount = (url: string, subtitles?: SubtitleTrack[], fallbackTranscodeUrl?: string): void => {
      if (art) {
        if (resumedOnce || pendingResumeSec <= 0) {
          pendingResumeSec = originalPlayhead(art)
          explicitResume = pendingResumeSec > 0
        }
        resumedOnce = false
      }
      el.innerHTML = ''
      setPlayerHost(null)
      art?.destroy(false)
      const fallbackToTranscode = (reason: string): boolean => {
        if (!fallbackTranscodeUrl || !alive) return false
        setCodecWarn(false)
        setError('')
        setResolveNote(`${reason}，已自动回退至官方转码流`)
        notify(`${reason}，已自动切换至官方转码流`, 'info')
        mount(fallbackTranscodeUrl, subtitles, undefined)
        return true
      }
      let hlsFallbackUsed = /^http:\/\/127\.0\.0\.1:/i.test(url)
      art = createArt(el, {
        url,
        referer,
        accent: settings?.accent,
        filterAds: settings?.filterAds !== false,
        adFilterConfig: settings?.adFilterConfig ? {
          enableDomainRule: settings.adFilterConfig.enableDomainRule,
          enableHeuristicRule: settings.adFilterConfig.enableHeuristicRule,
          customAdDomains: settings.adFilterConfig.customAdDomains,
          customSafeDomains: settings.adFilterConfig.customSafeDomains
        } : undefined,
        onHlsAdsFiltered: (count, duration) => {
          if (!alive || playback.adToastShown) return
          playback.adToastShown = true
          const sec = Math.round(duration * 10) / 10
          notify(
            sec > 0 ? `已过滤 ${count} 条广告，过滤时长 ${sec}s` : `已过滤 ${count} 条广告`,
            'success',
            PLAYBACK_TOAST_DURATION
          )
        },
        subtitles,
        danmaku: {
          items: playback.danmakuItems,
          settings: danmakuSettingsRef.current,
          onLoaded: (count) => {
            if (!alive || !playback.pendingDanmakuToast || count === 0) return
            playback.pendingDanmakuToast = false
            notify(`已加载 ${count} 条弹幕`, 'success', PLAYBACK_TOAST_DURATION)
          },
          onSettingsChange: (patch) => {
            const prev = danmakuSettingsRef.current
            const next = { ...prev, ...patch }
            danmakuSettingsRef.current = next
            const enabledChanged = patch.enabled !== undefined && patch.enabled !== prev.enabled
            if (!enabledChanged && Object.keys(patch).every((k) => k === 'enabled')) return
            void updateSettings({ danmaku: next })
          }
        },
        onVideoNoFrame: () => {
          if (!fallbackToTranscode('原画编码暂不支持内嵌解码')) setCodecWarn(true)
        },
        onHlsNetworkFallback: () => {
          if (hlsFallbackUsed || !alive || !/^https?:/i.test(url)) return false
          hlsFallbackUsed = true
          void window.api.parse
            .proxyHls(url, referer)
            .then((proxyUrl) => {
              if (!alive || artRef.current !== art) return
              setResolveNote('已自动切换稳定通道播放')
              mount(proxyUrl, subtitles, fallbackTranscodeUrl)
            })
            .catch(() => undefined)
          return true
        },
        skipConfig: {
          getIntroRange: () => {
            const cfg = getSkipConfig(siteKey, vodId)
            return cfg?.intro ? [cfg.intro.start, cfg.intro.end] : null
          },
          getEndRange: () => {
            const cfg = getSkipConfig(siteKey, vodId)
            return cfg?.end ? [cfg.end.start, cfg.end.end] : null
          },
          onSkipIntro: () => {
            const player = artRef.current
            if (!player) return
            // 将当前播放时间设为片头结束位置，自动设置 intro = { start: 0, end: 当前时间 }
            const current = Math.round(player.currentTime * 10) / 10
            if (current <= 1) {
              player.notice.show = '请先播放到片头结束位置再点击「跳过片头」'
              return
            }
            setSkipConfig(siteKey, vodId, { intro: { start: 0, end: current } })
            skippedRef.current.intro = false // 重置标记使新配置立即生效
            player.notice.show = `片头跳过已设置：0:00 → ${formatSkipTime(current)}`
          },
          onSkipEnd: () => {
            const player = artRef.current
            if (!player) return
            const dur = player.duration
            if (!dur || dur <= 0) {
              player.notice.show = '视频时长未知，无法设置片尾跳过'
              return
            }
            // 将当前播放时间设为片尾开始位置，自动设置 end = { start: 当前时间, end: 视频总时长 }
            const current = Math.round(player.currentTime * 10) / 10
            if (current >= dur - 1) {
              player.notice.show = '请先播放到片尾开始位置再点击「跳过片尾」'
              return
            }
            setSkipConfig(siteKey, vodId, { end: { start: current, end: dur } })
            skippedRef.current.end = false
            player.notice.show = `片尾跳过已设置：${formatSkipTime(current)} → ${formatSkipTime(dur)}`
          },
          onClearSkip: () => {
            clearSkipConfig(siteKey, vodId)
            skippedRef.current = { intro: false, end: false }
            setSkipConfigData(null)
            notify('已清除片头片尾跳过设置', 'info', 2500)
          }
        }
      })
      artRef.current = art
      setPlayerHost(art.template?.$player ?? null)

      const applyResume = (): void => {
        if (!alive || !art || artRef.current !== art || resumedOnce || pendingResumeSec <= 0) return
        const dur = Number.isFinite(art.duration) ? art.duration : 0
        const resumeAt = toFilteredHlsTime(pendingResumeSec, getHlsTimeCuts(art))
        if (!explicitResume && dur > 0 && resumeAt >= dur - 10) {
          resumedOnce = true
          return
        }
        resumedOnce = true
        const target = dur > 0 ? Math.min(resumeAt, Math.max(0, dur - 2)) : resumeAt
        if (target > 0) {
          art.currentTime = target
          art.notice.show = `已续播至 ${formatClock(target)}`
        }
      }

      art.on('video:loadedmetadata', applyResume)
      art.on('video:canplay', () => {
        if (!alive || artRef.current !== art) return
        setError('')
        applyResume()
      })
      art.on('video:playing', () => {
        if (!alive || artRef.current !== art) return
        setError('')
      })
      art.on('video:error', () => {
        if (!alive || artRef.current !== art) return
        const code = art?.video?.error?.code
        // 忽略切集/切流中止或浏览器瞬态重试未写入 mediaError 的误报
        if (!code || code === 1) return
        if (fallbackToTranscode('原画解码失败')) return
        if (!tryAutoSwitchLine()) {
          setError('视频加载失败，可能是地址已失效或需要 Referer，可尝试切换其它线路。')
        }
      })
      if (!pendingResumeSec) save(true)
      art.on('video:timeupdate', () => {
        save()
        // 片头/片尾自动跳过
        if (!art) return
        const skipCfg = getSkipConfig(siteKey, vodId)
        if (skipCfg) {
          const ct = art.currentTime
          // 跳过片头
          if (skipCfg.intro && !skippedRef.current.intro) {
            if (ct >= skipCfg.intro.start && ct < skipCfg.intro.end) {
              art.currentTime = skipCfg.intro.end
              skippedRef.current.intro = true
              const now = Date.now()
              if (now - lastSkipToastRef.current > 3000) {
                art.notice.show = `已跳过片头 ${formatSkipTime(skipCfg.intro.start)} - ${formatSkipTime(skipCfg.intro.end)}`
                lastSkipToastRef.current = now
              }
            }
          }
          // 跳过片尾
          if (skipCfg.end && !skippedRef.current.end) {
            const dur = art.duration
            if (dur > 0 && ct >= skipCfg.end.start && ct < skipCfg.end.end) {
              art.currentTime = skipCfg.end.end
              skippedRef.current.end = true
              const now = Date.now()
              if (now - lastSkipToastRef.current > 3000) {
                art.notice.show = `已跳过片尾 ${formatSkipTime(skipCfg.end.start)} - ${formatSkipTime(skipCfg.end.end)}`
                lastSkipToastRef.current = now
              }
            }
          }
        }
      })
      art.on('video:pause', () => save(true))
      art.on('video:play', clearNextCountdown)
      art.on('video:seeking', clearNextCountdown)
      art.on('video:ended', () => {
        save(true)
        if (!alive || !autoPlayNextRef.current || nextEpInfoRef.current.index < 0) return
        clearNextCountdown()
        let left = 3
        setNextCountdown(left)
        nextTimerRef.current = setInterval(() => {
          left -= 1
          if (left <= 0) {
            clearNextCountdown()
            goToNextRef.current()
          } else {
            setNextCountdown(left)
          }
        }, 1000)
      })
    }

    const boot = async (): Promise<void> => {
      if (isDirectMedia(raw)) {
        mount(raw)
        return
      }
      setResolving(true)
      try {
        const r = await window.api.parse.resolve(raw, { siteKey, flag: line?.name })
        if (!alive) return
        setResolved(r)
        if (r.ok) {
          const playUrl = r.proxyUrl || r.url
          setResolveNote(
            r.direct
              ? '这个地址本来就是直链'
              : `「${r.parseName ?? '解析接口'}」已就绪 · ${r.ms}ms`
          )
          mount(playUrl, r.subtitles)
        } else {
          const msg = (r.error ?? '没能换出播放地址').replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
          if (!tryAutoSwitchLine()) {
            setResolveNote(msg)
            setError(`未能获取播放地址：${msg}`)
          }
        }
      } catch (err) {
        if (alive) {
          const msg = (err as Error).message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
          if (!tryAutoSwitchLine()) setError(msg)
        }
      } finally {
        if (alive) setResolving(false)
      }
    }
    void boot()

    return () => {
      clearNextCountdown()
      save(true)
      alive = false
      artRef.current = null
      setPlayerHost(null)
      art?.destroy(false)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, playbackPath, episode?.url, referer, settings?.accent])

  const applyDanmakuResult = useCallback((res: DanmakuLoadResult, automatic = false): void => {
    const playback = playbackRef.current
    if (playback?.path !== playbackPath) return
    playback.danmakuItems = res.items
    playback.pendingDanmakuToast = automatic && res.ok && res.items.length > 0
    loadArtDanmaku(artRef.current, res.items)
    const label = [res.title, res.episodeTitle].filter(Boolean).join(' · ')
    setDmInfo({
      count: res.items.length,
      source: res.source,
      label,
      animeId: res.ok ? res.animeId : undefined,
      episodeId: res.ok ? res.episodeId : undefined,
      error: res.ok ? undefined : res.error
    })
  }, [playbackPath])

  // 弹幕默认关闭：开关变化时仅同步弹幕层可见性，不重建播放器
  useEffect(() => {
    setDanmakuVisible(artRef.current, settings?.danmaku?.enabled === true)
  }, [settings?.danmaku?.enabled, playbackPath])

  // 仅在用户手动开启弹幕后，后台异步自动匹配当前集弹幕，不阻塞视频起播
  useEffect(() => {
    const title = detail?.vod_name?.trim()
    const playback = playbackRef.current
    if (!title || !episode?.url || !playback) return

    // 前置校验：弹幕功能未开启时不发起任何弹幕资源请求、不加载弹幕数据；
    // 用户手动开启后本 effect 会重新执行并触发匹配
    if (settings?.danmaku?.enabled !== true) {
      playback.danmakuItems = []
      playback.pendingDanmakuToast = false
      loadArtDanmaku(artRef.current, [])
      setDmInfo({ count: 0, source: '', label: '' })
      return
    }

    let alive = true
    const empty: DanmakuItem[] = []
    playback.danmakuItems = empty
    playback.pendingDanmakuToast = false
    loadArtDanmaku(artRef.current, empty)
    setDmLoading(true)
    setDmInfo({ count: 0, source: '', label: '' })
    const matchingToast = notify('正在匹配本集弹幕…', 'info', PLAYBACK_TOAST_DURATION)

    const locked = getDanmakuLock(title)

    void window.api.danmaku
      .match({
        title,
        epName: episode.name,
        epIndex,
        animeId: locked?.animeId,
        source: locked?.source
      })
      .then((res) => {
        if (!alive || playback.danmakuItems !== empty) return
        applyDanmakuResult(res, true)
        if (!res.ok || res.items.length === 0) {
          notify('本集未匹配到弹幕', 'info', PLAYBACK_TOAST_DURATION)
        }
      })
      .catch(() => {
        if (alive && playback.danmakuItems === empty) {
          setDmInfo({ count: 0, source: '', label: '', error: '弹幕匹配失败' })
          notify('弹幕匹配失败', 'warn', PLAYBACK_TOAST_DURATION)
        }
      })
      .finally(() => {
        if (!alive) return
        dismiss(matchingToast)
        setDmLoading(false)
      })

    return () => {
      alive = false
      dismiss(matchingToast)
    }
  }, [detail?.vod_name, episode?.url, episode?.name, epIndex, siteKey, vodId, settings?.danmaku?.enabled, applyDanmakuResult, notify, dismiss])

  const runDmSearch = useCallback(async (kw: string, preferredAnimeId?: string): Promise<void> => {
    const q = kw.trim()
    if (!q) return
    setDmSearching(true)
    try {
      const list = await window.api.danmaku.search(q)
      setDmAnimes(list)
      const hit = preferredAnimeId ? list.find((a) => a.id === preferredAnimeId) : undefined
      setDmSelectedAnimeId(hit?.id ?? list[0]?.id ?? '')
    } catch (err) {
      notify(`弹幕搜索失败：${(err as Error).message}`, 'danger')
    } finally {
      setDmSearching(false)
    }
  }, [notify])

  const openDmModal = useCallback((): void => {
    const kw = detail?.vod_name?.trim() ?? ''
    setDmKeyword(kw)
    setDmModalOpen(true)
    if (dmAnimes.length) {
      if (dmInfo.animeId && dmAnimes.some((a) => a.id === dmInfo.animeId)) {
        setDmSelectedAnimeId(dmInfo.animeId)
      }
      return
    }
    if (kw) void runDmSearch(kw, dmInfo.animeId)
  }, [detail?.vod_name, dmAnimes, dmInfo.animeId, runDmSearch])

  const pickDmEpisode = useCallback(
    async (anime: DanmakuAnimeOption, epId: string, epTitle: string): Promise<void> => {
      setDmActionBusy(true)
      try {
        const res = await window.api.danmaku.load({
          source: anime.source,
          episodeId: epId,
          title: anime.title,
          episodeTitle: epTitle,
          animeId: anime.id
        })
        applyDanmakuResult(res)
        if (detail?.vod_name) {
          setDmLocked(
            setDanmakuLock(detail.vod_name, {
              animeId: anime.id,
              source: anime.source,
              title: anime.title
            })
          )
        }
        if (res.ok) {
          notify(`已加载 ${res.items.length} 条弹幕（${anime.title} · ${epTitle}）`, 'success')
          setDmModalOpen(false)
        } else {
          notify(res.error ?? '该集暂无弹幕', 'warn')
        }
      } finally {
        setDmActionBusy(false)
      }
    },
    [applyDanmakuResult, notify, detail?.vod_name]
  )

  const importLocalDm = useCallback(async (): Promise<void> => {
    setDmActionBusy(true)
    try {
      const res = await window.api.danmaku.pickFile()
      if (!res) return
      applyDanmakuResult(res)
      if (res.ok) {
        notify(`已导入本地弹幕 ${res.items.length} 条`, 'success')
        setDmModalOpen(false)
      } else {
        notify(res.error ?? '未解析到有效弹幕', 'warn')
      }
    } finally {
      setDmActionBusy(false)
    }
  }, [applyDanmakuResult, notify])

  const loadDmUrl = useCallback(async (): Promise<void> => {
    const u = dmUrlInput.trim()
    if (!u) return
    setDmActionBusy(true)
    try {
      const res = await window.api.danmaku.loadUrl(u)
      applyDanmakuResult(res)
      if (res.ok) {
        notify(`已加载链接弹幕 ${res.items.length} 条`, 'success')
        setDmModalOpen(false)
      } else {
        notify(res.error ?? '未解析到有效弹幕', 'warn')
      }
    } finally {
      setDmActionBusy(false)
    }
  }, [dmUrlInput, applyDanmakuResult, notify])

  const openExternal = useCallback(async (): Promise<void> => {
    if (!episode) return
    try {
      const token = resolved?.streamToken
      const targetUrl = (resolved?.ok ? resolved.proxyUrl || resolved.url : '') || episode.url
      const result = await window.api.player.open(
        targetUrl,
        `${detail?.vod_name ?? ''} ${episode.name}`.trim(),
        token ? { streamToken: token } : undefined
      )
      notify(`已交给外部播放器：${result.player.split(/[\\/]/).pop()}`, 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }, [episode, resolved?.streamToken, resolved?.ok, resolved?.proxyUrl, resolved?.url, detail?.vod_name, notify])

  /** 把地址丢给系统默认浏览器 / 下载器 */
  const openInBrowser = useCallback(async (): Promise<void> => {
    if (!episode) return
    try {
      await window.api.openExternal(episode.url)
      notify('已用系统默认浏览器打开这个地址', 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }, [episode, notify])

  /** 复制地址到剪贴板（Tauri 剪贴板插件优先，降级 navigator.clipboard） */
  const copyUrl = useCallback(async (): Promise<void> => {
    if (!episode) return
    const target = resolved?.proxyUrl || episode.url
    try {
      try {
        await copyToClipboard(target)
      } catch {
        // Tauri 插件不可用时降级到 Web 剪贴板
        await navigator.clipboard.writeText(target)
      }
      notify('地址已复制到剪贴板', 'success', 2500)
    } catch (err) {
      notify('复制失败，请手动选中地址复制', 'danger')
    }
  }, [episode, resolved?.proxyUrl, notify])

  // 从别的片源切过来时链接只带 /0/0，而第 0 条线路常常是网页分享页。
  // 只在「第 0 线路 + 第 0 集 + 当前地址不是直链」时自动纠一次，
  // 用户自己选的线路不会被改掉。
  const autoFixed = useRef('')
  useEffect(() => {
    if (!detail || lineIndex !== 0 || epIndex !== 0) return
    const key = detailKey(siteKey, vodId)
    if (autoFixed.current === key) return
    if (isDirectMedia(detail.lines[0]?.episodes[0]?.url ?? '')) return
    const better = pickPlayableLine(detail.lines)
    if (better === 0) return
    autoFixed.current = key
    navigate(`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${better}/0`, {
      replace: true
    })
  }, [detail, lineIndex, epIndex, siteKey, vodId, navigate])

  // 当前线路放不了、但另一条线路看起来是直链时，给一个一键切换的入口。
  // 这个 useMemo 必须在下面任何提前 return 之前，否则会打乱 hooks 顺序。
  const direct = isDirectMedia(episode?.url ?? '')
  const betterLine = useMemo(() => {
    if (direct || !detail) return -1
    const i = pickPlayableLine(detail.lines)
    const first = detail.lines[i]?.episodes[0]?.url ?? ''
    return i !== lineIndex && isDirectMedia(first) ? i : -1
  }, [direct, detail, lineIndex])

  const episodes = line?.episodes ?? []
  const episodeGroups = useMemo(
    () => buildEpisodeGroups(episodes, epReversed),
    [episodes, epReversed]
  )

  useEffect(() => {
    if (!episodeGroups.length) {
      setEpGroupIndex(0)
      return
    }
    setEpGroupIndex(findEpisodeGroupIndex(episodeGroups, epIndex))
  }, [lineIndex, epIndex, epReversed, episodeGroups])

  const safeGroupIndex = Math.min(epGroupIndex, Math.max(0, episodeGroups.length - 1))

  // 进播放页、切集、切换正倒序、切分组或重新展开侧栏时，自动把右侧选集框内当前高亮集滚动到视野居中；切到其他分组时回到顶部
  useLayoutEffect(() => {
    if (sideCollapsed) return
    const center = (): void => centerActiveInBox(episodeListRef.current, '.episode.active', true)
    center()
    const raf = requestAnimationFrame(center)
    return () => cancelAnimationFrame(raf)
  }, [lineIndex, epIndex, epReversed, safeGroupIndex, sideCollapsed, episodes.length])

  const dmChosen = useMemo(
    () => dmAnimes.find((a) => a.id === dmSelectedAnimeId) ?? dmAnimes[0] ?? null,
    [dmAnimes, dmSelectedAnimeId]
  )
  const dmEpGroups = useMemo(
    () => buildEpisodeGroups(dmChosen?.episodes ?? [], dmEpReversed),
    [dmChosen, dmEpReversed]
  )

  useEffect(() => {
    if (!dmModalOpen) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setDmModalOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [dmModalOpen])

  useEffect(() => {
    if (!dmModalOpen || !dmEpGroups.length) {
      setDmEpGroupIndex(0)
      return
    }
    const matchesAnime = Boolean(dmInfo.episodeId && (!dmInfo.animeId || dmChosen?.id === dmInfo.animeId))
    if (matchesAnime) {
      const hit = dmEpGroups.findIndex((g) => g.items.some((ep) => ep.id === dmInfo.episodeId))
      setDmEpGroupIndex(hit >= 0 ? hit : 0)
    } else {
      setDmEpGroupIndex(0)
    }
  }, [dmModalOpen, dmChosen?.id, dmEpReversed, dmEpGroups, dmInfo.animeId, dmInfo.episodeId])

  const safeDmGroupIndex = Math.min(dmEpGroupIndex, Math.max(0, dmEpGroups.length - 1))

  // 打开弹幕弹窗、加载搜索结果、切换剧目/分组/正倒序时，居中定位已加载的剧目与集数；切到未匹配剧目或分组时停在顶部
  useLayoutEffect(() => {
    if (!dmModalOpen) return
    const syncScroll = (): void => {
      centerActiveInBox(dmAnimeListRef.current, '.chip.active')
      centerActiveInBox(dmEpListRef.current, '.episode.active', true)
    }
    syncScroll()
    const raf = requestAnimationFrame(syncScroll)
    return () => cancelAnimationFrame(raf)
  }, [dmModalOpen, dmSelectedAnimeId, dmEpReversed, safeDmGroupIndex, dmInfo.animeId, dmInfo.episodeId, dmAnimes])

  if (loading && !detail) {
    return (
      <div className="page">
        <div className="detail-loading">
          <span className="spin" />
          正在准备播放…
        </div>
      </div>
    )
  }

  if (error && !detail) {
    return (
      <div className="page">
        <EmptyState
          icon={<Icon name="alert" size={26} />}
          title="无法播放"
          desc={error}
          actions={
            <button type="button" className="btn" onClick={() => navigate(-1)}>
              返回
            </button>
          }
        />
      </div>
    )
  }

  if (!detail || !episode) {
    return (
      <div className="page">
        <EmptyState
          icon={<Icon name="screen-off" size={26} />}
          title="找不到这一集"
          desc="线路或剧集可能已经变更，回到详情页重新选择。"
          actions={
            <Link
              className="btn btn-primary"
              to={`/detail/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}`}
            >
              回到详情页
            </Link>
          }
        />
      </div>
    )
  }

  const shownEpisodes = episodeGroups[safeGroupIndex]?.items ?? []
  const prev = epIndex > 0 ? epIndex - 1 : -1
  const next = epIndex < episodes.length - 1 ? epIndex + 1 : -1
  const goTo = (index: number): void => {
    navigate(
      `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${index}`,
      { replace: true }
    )
  }

  return (
    <div className="page page-player">
      <div className="detail-head">
        <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
          <Icon name="chevron-left" size={14} /> 返回
        </button>
        <span className="detail-title-inline" title={detail.vod_name}>
          {detail.vod_name}
        </span>
        <span className="text-3 fs-12">
          {line?.name} · {episode.name}
        </span>
      </div>

      <div className={`player-layout ${sideCollapsed ? 'side-collapsed' : ''}`}>
        <div className="player-main">
          <div className="player-stage">
            <div ref={containerRef} className="player-stage-inner" />
            {resolving ? (
              <div className="player-stage-note">
                <span className="spin" />
                这条线路给的不是直链，正在换播放地址…
              </div>
            ) : null}
          </div>

          {!resolving && resolveNote ? (
            <div className="player-note">
              <Icon name="info" size={13} />
              {resolveNote}
            </div>
          ) : null}

          <div className="player-bar">
            <button
              type="button"
              className="btn btn-sm"
              disabled={prev < 0}
              onClick={() => goTo(prev)}
            >
              <Icon name="chevron-left" size={13} /> 上一集
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={next < 0}
              onClick={() => goTo(next)}
            >
              下一集 <Icon name="chevron-right" size={13} />
            </button>
            <span className="grow" />
            {/* 广告过滤快捷开关：纯图标 */}
            <button
              type="button"
              className={`btn btn-icon btn-sm ${settings?.filterAds === false ? 'btn-ghost' : ''}`}
              title={settings?.filterAds === false ? '关闭广告过滤' : '开启广告过滤'}
              aria-label="广告过滤开关"
              onClick={() => {
                const next = !(settings?.filterAds !== false)
                void updateSettings({ filterAds: next })
                notify(next ? '广告过滤已开启' : '广告过滤已关闭', 'info', 2500)
              }}
            >
              <Icon name={settings?.filterAds === false ? 'ban' : 'shield'} size={15} />
            </button>
            {/* 弹幕：纯图标（仅弹幕功能开启时显示） */}
            {settings?.danmaku?.enabled === true ? (
              <button
                type="button"
                className="btn btn-icon btn-sm"
                title={dmInfo.label ? `${dmInfo.source} · ${dmInfo.label}` : '手动匹配或导入本地弹幕'}
                aria-label="弹幕设置"
                onClick={openDmModal}
              >
                {dmLoading ? <span className="spin" /> : <Icon name="comment" size={15} />}
              </button>
            ) : null}
            {/* 片头片尾跳过设置 */}
            <button
              type="button"
              className="btn btn-icon btn-sm"
              title="片头/片尾跳过设置"
              aria-label="片头片尾跳过设置"
              onClick={() => {
                const cfg = getSkipConfig(siteKey, vodId)
                setSkipConfigData(cfg)
                setIntroStartInput(cfg?.intro ? formatSkipTime(cfg.intro.start) : '')
                setIntroEndInput(cfg?.intro ? formatSkipTime(cfg.intro.end) : '')
                setEndStartInput(cfg?.end ? formatSkipTime(cfg.end.start) : '')
                setEndEndInput(cfg?.end ? formatSkipTime(cfg.end.end) : '')
                setSkipModalOpen(true)
              }}
            >
              <Icon name="clock" size={15} />
            </button>
            {/* 外部播放器：纯图标 */}
            <button type="button" className="btn btn-icon btn-sm" title="用外部播放器打开" aria-label="外部播放器" onClick={() => void openExternal()}>
              <Icon name="external" size={15} />
            </button>
            {/* 复制地址：纯图标，点击切换播放链接展示区展开 */}
            <button
              type="button"
              className={`btn btn-icon btn-sm ${urlExpanded ? 'btn-active' : ''}`}
              title={urlExpanded ? '收起播放链接' : '展开播放链接 / 复制地址'}
              aria-label="播放链接"
              onClick={() => setUrlExpanded((v) => !v)}
            >
              <Icon name="link" size={15} />
            </button>
            {sideCollapsed ? (
              <button
                type="button"
                className="btn btn-icon btn-sm player-side-expand"
                aria-label="展开右侧选集面板"
                title="展开选集面板"
                onClick={() => setSideCollapsed(false)}
              >
                <Icon name="chevron-left" size={15} />
              </button>
            ) : null}
          </div>

          {codecWarn && !error ? (
            <div className="banner banner-warn">
              当前视频格式在内置播放器中可能无法正常出画：
              <button
                type="button"
                className="btn btn-sm"
                style={{ marginLeft: 8 }}
                onClick={() => void openExternal()}
              >
                使用外部播放器
              </button>
            </div>
          ) : null}

          {error ? <div className="banner banner-danger">{error}</div> : null}

          {!direct && betterLine >= 0 ? (
            <div className="banner banner-info">
              这条线路放不出来时，可以试试
              <Link
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${betterLine}/0`}
              >
                「{detail.lines[betterLine].name}」
              </Link>
            </div>
          ) : null}

          {hint ? <div className="banner banner-info">{hint}</div> : null}

          {urlExpanded ? (
            <div className="player-url">
              <button
                type="button"
                className="player-url-text"
                title={`点击复制地址：\n${resolved?.proxyUrl || episode.url}`}
                onClick={() => void copyUrl()}
              >
                {resolved?.parseName ? `${resolved.parseName} · ${episode.url}` : episode.url}
              </button>
              <button
                type="button"
                className="player-url-go"
                title={`点击用系统默认浏览器打开：\n${resolved?.proxyUrl || episode.url}`}
                onClick={() => void openInBrowser()}
              >
                <Icon name="external" size={12} />
                浏览器打开
              </button>
            </div>
          ) : null}
        </div>

        <div className="player-side-wrap" aria-hidden={sideCollapsed}>
          <aside className="player-side">
          <div className="player-side-head">
            <Poster src={detail.vod_pic} name={detail.vod_name} className="poster-side" />
            <div className="grow" style={{ minWidth: 0 }}>
              <div className="player-side-title">{detail.vod_name}</div>
              <div className="text-3 fs-12">{line?.name}</div>
              <div className="text-3 fs-12">
                第 {epIndex + 1} / {episodes.length} 集
              </div>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-ghost player-side-collapse"
              aria-label="收起右侧选集面板"
              title="收起选集面板"
              onClick={() => setSideCollapsed(true)}
            >
              <Icon name="chevron-right" size={14} />
            </button>
          </div>

          <div className="player-sources">
            <div className="player-side-label">
              <span>线路</span>
              <span className="text-3 fs-12">{detail.lines.length} 条</span>
            </div>
            <div className="source-chips">
              {detail.lines.map((l, i) => {
                const active = i === lineIndex
                return active ? (
                  <span
                    key={`${l.name}-${i}`}
                    className="chip chip-source active"
                    title={`${l.name} · 正在播放`}
                  >
                    <Icon name="check" size={12} />
                    {l.name}
                    <span className="chip-count">{l.episodes.length}</span>
                  </span>
                ) : (
                  <button
                    key={`${l.name}-${i}`}
                    type="button"
                    className="chip chip-source"
                    title={`切换到「${l.name}」`}
                    onClick={() => {
                      const matched = matchEpisodeIndex(l.episodes, episode.name, epIndex)
                      const curSec = Math.floor(originalPlayhead(artRef.current))
                      if (!matched.matched) {
                        const targetName = l.episodes[matched.index]?.name || `第 ${matched.index + 1} 集`
                        notify(`目标线路未找到同集，已切至 ${targetName}`, 'info')
                      }
                      navigate(
                        `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${i}/${matched.index}`,
                        {
                          replace: true,
                          state: matched.matched && curSec > 1 ? { resumeAt: curSec } : undefined
                        }
                      )
                    }}
                  >
                    {l.name}
                    <span className="chip-count">{l.episodes.length}</span>
                  </button>
                )
              })}
            </div>
          </div>

          <div className="player-side-label">
            <span>选集</span>
            {episodes.length > 1 ? (
              <button type="button" className="btn btn-sm" onClick={() => setEpReversed((v) => !v)}>
                <Icon name="filter" size={12} /> {epReversed ? '正序' : '倒序'}
              </button>
            ) : null}
          </div>

          {episodeGroups.length > 1 ? (
            <div className="ep-group-tabs ep-group-tabs-sm" role="tablist" aria-label="集数分组">
              {episodeGroups.map((g, i) => (
                <button
                  key={g.label}
                  type="button"
                  role="tab"
                  aria-selected={i === safeGroupIndex}
                  className={`ep-group-tab ${i === safeGroupIndex ? 'active' : ''}`}
                  onClick={() => setEpGroupIndex(i)}
                >
                  {g.label}
                </button>
              ))}
            </div>
          ) : null}

          <div ref={episodeListRef} className="player-episodes">
            {shownEpisodes.map((ep) => (
              <button
                key={`${ep.index}-${ep.url}`}
                type="button"
                className={`episode episode-sm ${ep.index === epIndex ? 'active' : ''}`}
                onClick={() => goTo(ep.index)}
                title={ep.name}
              >
                {ep.name}
              </button>
            ))}
          </div>
          </aside>
        </div>
      </div>

      {dmModalOpen ? (
        <div className="modal-backdrop" onClick={() => setDmModalOpen(false)}>
          <div
            className="modal-card"
            style={{ maxWidth: 620, width: '92vw' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <div className="modal-title">弹幕匹配与导入</div>
              <button type="button" className="btn btn-sm" onClick={() => setDmModalOpen(false)}>
                <Icon name="close" size={14} />
              </button>
            </div>

            <div className="banner banner-info" style={{ marginBottom: 12 }}>
              {dmInfo.count > 0
                ? `当前已加载 ${dmInfo.count} 条（${dmInfo.source}${dmInfo.label ? ` · ${dmInfo.label}` : ''}）`
                : dmInfo.error || '当前未加载弹幕，可搜索剧集或导入本地 XML 文件'}
            </div>

            {dmLocked && detail?.vod_name ? (
              <div
                className="hstack fs-12 text-2"
                style={{ justifyContent: 'space-between', gap: 8, marginBottom: 12 }}
              >
                <span className="truncate">
                  已绑定剧目：<b>{dmLocked.title || dmLocked.animeId}</b>（{DM_SOURCE_LABEL[dmLocked.source] ?? dmLocked.source}）
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    removeDanmakuLock(detail.vod_name)
                    setDmLocked(null)
                    notify('已解除弹幕剧目绑定，下次换集将自动匹配', 'info')
                  }}
                >
                  解除绑定
                </button>
              </div>
            ) : null}

            <form
              className="hstack"
              style={{ gap: 8, marginBottom: 12 }}
              onSubmit={(e) => {
                e.preventDefault()
                void runDmSearch(dmKeyword)
              }}
            >
              <input
                className="input grow"
                placeholder="输入片名搜索弹幕库…"
                value={dmKeyword}
                onChange={(e) => setDmKeyword(e.target.value)}
              />
              <button
                type="submit"
                className="btn btn-sm btn-primary"
                disabled={dmSearching || !dmKeyword.trim()}
              >
                {dmSearching ? <span className="spin" /> : <Icon name="search" size={13} />} 搜索
              </button>
            </form>

            {dmAnimes.length ? (
              <>
                <div ref={dmAnimeListRef} className="chips" style={{ marginBottom: 10, maxHeight: 84, overflowY: 'auto' }}>
                  {dmAnimes.map((a) => (
                    <button
                      key={`${a.source}-${a.id}`}
                      type="button"
                      className={`chip ${dmSelectedAnimeId === a.id ? 'active' : ''}`}
                      onClick={() => setDmSelectedAnimeId(a.id)}
                    >
                      {a.title}
                      {a.type ? <span className="chip-count">{a.type}</span> : null}
                    </button>
                  ))}
                </div>
                {dmChosen ? (
                  <>
                    <div className="player-side-label" style={{ marginBottom: 6 }}>
                      <span>选集</span>
                      {dmChosen.episodes.length > 1 ? (
                        <button type="button" className="btn btn-sm" onClick={() => setDmEpReversed((v) => !v)}>
                          <Icon name="filter" size={12} /> {dmEpReversed ? '正序' : '倒序'}
                        </button>
                      ) : null}
                    </div>
                    {dmEpGroups.length > 1 ? (
                      <div
                        className="ep-group-tabs ep-group-tabs-sm"
                        role="tablist"
                        aria-label="弹幕集数分组"
                        style={{ marginBottom: 8 }}
                      >
                        {dmEpGroups.map((g, i) => (
                          <button
                            key={g.label}
                            type="button"
                            role="tab"
                            aria-selected={i === safeDmGroupIndex}
                            className={`ep-group-tab ${i === safeDmGroupIndex ? 'active' : ''}`}
                            onClick={() => setDmEpGroupIndex(i)}
                          >
                            {g.label}
                          </button>
                        ))}
                      </div>
                    ) : null}
                    <div
                      ref={dmEpListRef}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: 'repeat(auto-fill, minmax(112px, 1fr))',
                        gap: 6,
                        maxHeight: 210,
                        overflowY: 'auto',
                        padding: 2,
                        marginBottom: 12
                      }}
                    >
                      {(dmEpGroups[safeDmGroupIndex]?.items ?? []).map((ep) => {
                        const isMatchedEp = Boolean(
                          dmInfo.episodeId &&
                            ep.id === dmInfo.episodeId &&
                            (!dmInfo.animeId || dmChosen.id === dmInfo.animeId)
                        )
                        return (
                          <button
                            key={ep.id}
                            type="button"
                            className={`episode episode-sm ${isMatchedEp ? 'active' : ''}`}
                            disabled={dmActionBusy}
                            title={ep.title}
                            onClick={() => void pickDmEpisode(dmChosen, ep.id, ep.title)}
                          >
                            {ep.title}
                          </button>
                        )
                      })}
                    </div>
                  </>
                ) : null}
              </>
            ) : !dmSearching ? (
              <div className="fs-12 text-3" style={{ marginBottom: 12 }}>
                暂未搜到匹配剧目，可缩短关键词重试（或在设置页配置自定义 danmu_api 地址）
              </div>
            ) : null}

            <div className="divider" />

            <div className="hstack" style={{ gap: 8, marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-sm"
                disabled={dmActionBusy}
                onClick={() => void importLocalDm()}
              >
                导入本地 XML / JSON
              </button>
              <input
                className="input grow"
                placeholder="或粘贴 B站 XML / 弹幕接口直链…"
                value={dmUrlInput}
                onChange={(e) => setDmUrlInput(e.target.value)}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={dmActionBusy || !dmUrlInput.trim()}
                onClick={() => void loadDmUrl()}
              >
                加载链接
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {/* 片头/片尾跳过设置弹窗 */}
      {skipModalOpen ? (
        <div className="modal-backdrop" onClick={() => setSkipModalOpen(false)}>
          <div
            className="modal-card"
            style={{ maxWidth: 480, width: '92vw' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <div className="modal-title">片头/片尾跳过设置</div>
              <button type="button" className="btn btn-sm" onClick={() => setSkipModalOpen(false)}>
                <Icon name="close" size={14} />
              </button>
            </div>

            <div className="banner banner-info" style={{ marginBottom: 12 }}>
              配置后，播放到对应时间段将自动跳过。时间格式支持 mm:ss 或纯秒数。
            </div>

            {/* 片头设置 */}
            <div style={{ marginBottom: 16 }}>
              <div className="player-side-label" style={{ marginBottom: 6 }}>
                <span>片头跳过区间</span>
              </div>
              <div className="hstack" style={{ gap: 8 }}>
                <input
                  className="input"
                  style={{ flex: 1 }}
                  placeholder="开始时间 mm:ss"
                  value={introStartInput}
                  onChange={(e) => setIntroStartInput(e.target.value)}
                />
                <span className="text-2" style={{ alignSelf: 'center' }}>→</span>
                <input
                  className="input"
                  style={{ flex: 1 }}
                  placeholder="结束时间 mm:ss"
                  value={introEndInput}
                  onChange={(e) => setIntroEndInput(e.target.value)}
                />
              </div>
            </div>

            {/* 片尾设置 */}
            <div style={{ marginBottom: 16 }}>
              <div className="player-side-label" style={{ marginBottom: 6 }}>
                <span>片尾跳过区间</span>
              </div>
              <div className="hstack" style={{ gap: 8 }}>
                <input
                  className="input"
                  style={{ flex: 1 }}
                  placeholder="开始时间 mm:ss"
                  value={endStartInput}
                  onChange={(e) => setEndStartInput(e.target.value)}
                />
                <span className="text-2" style={{ alignSelf: 'center' }}>→</span>
                <input
                  className="input"
                  style={{ flex: 1 }}
                  placeholder="结束时间 mm:ss"
                  value={endEndInput}
                  onChange={(e) => setEndEndInput(e.target.value)}
                />
              </div>
            </div>

            <div className="divider" />

            <div className="hstack" style={{ gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  const introStart = parseSkipTime(introStartInput)
                  const introEnd = parseSkipTime(introEndInput)
                  const endStart = parseSkipTime(endStartInput)
                  const endEnd = parseSkipTime(endEndInput)

                  const patch: VodSkipConfig = {}
                  if (introStart !== null && introEnd !== null && introEnd > introStart) {
                    patch.intro = { start: introStart, end: introEnd }
                  }
                  if (endStart !== null && endEnd !== null && endEnd > endStart) {
                    patch.end = { start: endStart, end: endEnd }
                  }

                  setSkipConfig(siteKey, vodId, patch)
                  // 重置跳过标记使新配置立即生效
                  skippedRef.current = { intro: false, end: false }
                  setSkipConfigData(getSkipConfig(siteKey, vodId))
                  notify(patch.intro || patch.end ? '跳过配置已保存' : '已清除当前剧集跳过配置', 'info', 2500)
                  setSkipModalOpen(false)
                }}
              >
                保存配置
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  clearSkipConfig(siteKey, vodId)
                  setIntroStartInput('')
                  setIntroEndInput('')
                  setEndStartInput('')
                  setEndEndInput('')
                  setSkipConfigData(null)
                  skippedRef.current = { intro: false, end: false }
                  notify('已清除当前剧集跳过配置', 'info', 2500)
                }}
              >
                清除当前剧集
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => {
                  if (window.confirm('确定要清除所有剧集的跳过配置吗？此操作不可恢复。')) {
                    clearAllSkipConfigs()
                    setIntroStartInput('')
                    setIntroEndInput('')
                    setEndStartInput('')
                    setEndEndInput('')
                    setSkipConfigData(null)
                    skippedRef.current = { intro: false, end: false }
                    notify('已清除全部跳过配置', 'info', 2500)
                  }
                }}
              >
                清除全部
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {playerHost && nextCountdown !== null && nextEpisodeIdx >= 0
        ? createPortal(
            <div className="player-next-toast" role="status">
              <span>
                {nextCountdown}s 后播放下一集：{nextEpInfoRef.current.name}
              </span>
              <button type="button" className="btn btn-sm btn-ghost" onClick={clearNextCountdown}>
                取消
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => {
                  clearNextCountdown()
                  goToNextRef.current()
                }}
              >
                立即播放
              </button>
            </div>,
            playerHost
          )
        : null}
    </div>
  )
}
