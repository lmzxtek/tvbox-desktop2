import Artplayer from 'artplayer'
import artplayerPluginDanmuku from 'artplayer-plugin-danmuku'
import type { Option as DanmukuOption, Result as DanmukuPlugin } from 'artplayer-plugin-danmuku'
import Hls from 'hls.js'
import type { DanmakuItem, DanmakuSettings, SubtitleTrack } from '@shared/types'
import { createAdFilteringPlaylistLoader, type HlsTimeCut } from '@/utils/hlsAds'
import { isHls } from '@/utils/media'

const hlsTimeCuts = new WeakMap<Artplayer, readonly HlsTimeCut[]>()

export function getHlsTimeCuts(art: Artplayer | null): readonly HlsTimeCut[] {
  return (art && hlsTimeCuts.get(art)) || []
}

/**
 * Artplayer 的构造被播放页（点播）和直播页共用，所以抽到这里。
 * 最容易踩的坑写在下面 createArt 里。
 */

function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0 KB/s'
  if (bytesPerSec >= 1024 * 1024) return `${(bytesPerSec / (1024 * 1024)).toFixed(2)} MB/s`
  if (bytesPerSec >= 1024) return `${Math.round(bytesPerSec / 1024)} KB/s`
  return `${Math.round(bytesPerSec)} B/s`
}

/** 给 hls.js 的分片请求带上 Referer：不少 CDN 会校验来源 */
function makeM3u8Loader(
  referer?: string,
  onSpeed?: (bytesPerSec: number) => void,
  onNetworkFallback?: () => boolean,
  adFilter?: {
    allowTrim: boolean
    onFiltered?: (count: number, duration: number) => void
    config?: {
      enableDomainRule: boolean
      enableHeuristicRule: boolean
      customAdDomains: string[]
      customSafeDomains: string[]
    }
  }
) {
  return function playM3u8(video: HTMLVideoElement, url: string, art: Artplayer): void {
    const host = art as Artplayer & { hls?: Hls }
    if (host.hls) {
      host.hls.destroy()
      host.hls = undefined
    }
    hlsTimeCuts.delete(art)
    if (Hls.isSupported()) {
      const hls = new Hls({
        ...(adFilter
          ? {
              pLoader: createAdFilteringPlaylistLoader(
              Hls.DefaultConfig.loader,
              adFilter.allowTrim,
              (cuts, count) => {
                hlsTimeCuts.set(art, cuts)
                if (count > 0) {
                  const duration = cuts.reduce((sum, c) => sum + (c.end - c.start), 0)
                  adFilter.onFiltered?.(count, duration)
                }
              },
              adFilter.config
            )
            }
          : {}),
        maxBufferLength: 30,
        maxMaxBufferLength: 60,
        backBufferLength: 30,
        capLevelToPlayerSize: false,
        manifestLoadingTimeOut: 15000,
        // 默认 abrEwmaDefaultEstimate 是 500kbps：多档直播会先从最低档起播，
        // 糊着放好几秒才慢慢往上爬。实测公开 IPTV 的 master 播放列表里
        // 多档的虽然只占少数，但档位差距能到 3 倍（691k–2231k），值得起播就给足。
        abrEwmaDefaultEstimate: 4_000_000,
        // 直播断流大多是短暂丢包，多给几次重试
        manifestLoadingMaxRetry: 3,
        levelLoadingMaxRetry: 4,
        fragLoadingMaxRetry: 4,
        xhrSetup: referer
          ? (xhr): void => {
              try {
                xhr.setRequestHeader('Referer', referer)
              } catch {
                /* 某些环境不允许设置，忽略 */
              }
            }
          : undefined
      })
      hls.loadSource(url)
      hls.attachMedia(video)
      host.hls = hls

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        if (data.levels.length < 2) return
        // 挑分辨率最高的那一档（height 优先，其次码率），而不是简单地取最后一档
        let best = 0
        let bestScore = (data.levels[0].height ?? 0) * 1e6 + (data.levels[0].bitrate ?? 0)
        for (let i = 1; i < data.levels.length; i++) {
          const score = (data.levels[i].height ?? 0) * 1e6 + (data.levels[i].bitrate ?? 0)
          if (score > bestScore) {
            best = i
            bestScore = score
          }
        }
        // 用 nextLevel 而不是 currentLevel：currentLevel 会把 ABR 钉死在这一档，
        // nextLevel 只影响下一片，网速跟不上时 ABR 还能自己降回来。
        if (best > 0) hls.nextLevel = best
      })

      hls.on(Hls.Events.FRAG_LOADED, (_event, data) => {
        if (!onSpeed) return
        const stats = data.frag?.stats
        const bytes = stats?.loaded || stats?.total || 0
        const ms = Math.max(1, (stats?.loading?.end || performance.now()) - (stats?.loading?.start || 0))
        if (bytes > 0) onSpeed((bytes * 1000) / ms)
      })

      let recovered = 0
      let fellBack = false
      hls.on(Hls.Events.ERROR, (_event, data) => {
        const code = (data.response as { code?: number } | undefined)?.code
        if (
          !fellBack &&
          onNetworkFallback &&
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          (code === 403 || code === 0 || data.fatal)
        ) {
          if (onNetworkFallback()) {
            fellBack = true
            return
          }
        }
        if (!data.fatal) return
        // 直播流断线是常态，先自己救两次，救不回来才告诉用户
        if (recovered < 2) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            recovered++
            hls.startLoad()
            return
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            recovered++
            hls.recoverMediaError()
            return
          }
        }
        art.notice.show = `播放出错：${data.details}`
      })
      art.on('destroy', () => hls.destroy())
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
    } else {
      art.notice.show = '当前环境不支持 HLS 播放'
    }
  }
}

export interface ArtOptions {
  url: string
  referer?: string
  accent?: string
  poster?: string
  /** 直播源通常没有时长/倍速的意义 */
  live?: boolean
  /** 外挂字幕列表（由主进程本地代理提供，避免 Cookie/CORS 问题） */
  subtitles?: SubtitleTrack[]
  /** 探测到 MKV/HEVC 有声黑屏（videoWidth === 0）时回调 */
  onVideoNoFrame?: () => void
  /** HLS 遭 Chromium TLS/HTTP2/403 拦截时触发，返回 true 表示已接管回退 */
  onHlsNetworkFallback?: () => boolean
  /** 是否开启点播 HLS 广告切片过滤，默认 true */
  filterAds?: boolean
  /** 广告过滤高级配置（从设置页传入） */
  adFilterConfig?: {
    enableDomainRule: boolean
    enableHeuristicRule: boolean
    customAdDomains: string[]
    customSafeDomains: string[]
  }
  onHlsAdsFiltered?: (count: number, duration: number) => void
  /** 点播弹幕展示配置（直播不传） */
  danmaku?: {
    items?: DanmakuItem[]
    settings: DanmakuSettings
    onLoaded?: (count: number) => void
    onSettingsChange?: (patch: Partial<DanmakuSettings>) => void
  }
  /** 片头/片尾跳过配置（直播不传） */
  skipConfig?: {
    /** 获取当前片头跳过区间 [start, end]（秒），未设置返回 null */
    getIntroRange: () => [number, number] | null
    /** 获取当前片尾跳过区间 [start, end]（秒），未设置返回 null */
    getEndRange: () => [number, number] | null
    /** 点击「跳过片头」：将当前播放时间设为片头结束位置，保存配置后跳转 */
    onSkipIntro: () => void
    /** 点击「跳过片尾」：将当前播放时间设为片尾开始位置，保存配置后跳转 */
    onSkipEnd: () => void
    /** 点击「清除跳过设置」 */
    onClearSkip: () => void
  }
}

function areaToMargin(area: DanmakuSettings['area']): [number, `${number}%`] {
  if (area === 25) return [10, '75%']
  if (area === 75) return [10, '25%']
  if (area === 100) return [10, '5%']
  return [10, '50%']
}

function marginToArea(margin?: DanmukuOption['margin']): DanmakuSettings['area'] | undefined {
  const bottom = margin?.[1]
  if (typeof bottom === 'string' && bottom.endsWith('%')) {
    const pct = Number.parseFloat(bottom)
    if (pct >= 65) return 25
    if (pct >= 38) return 50
    if (pct >= 15) return 75
    return 100
  }
  return undefined
}

const DANMAKU_WINDOW_SPAN = 90
const DANMAKU_WINDOW_PREFETCH = 15
const DANMAKU_SMALL_THRESHOLD = 800
const DANMAKU_WINDOW_MAX_ITEMS = 1200

function lowerBoundDanmaku(items: readonly DanmakuItem[], targetTime: number): number {
  let lo = 0
  let hi = items.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (items[mid].time < targetTime) lo = mid + 1
    else hi = mid
  }
  return lo
}

function sliceDanmakuWindow(
  items: readonly DanmakuItem[],
  startSec: number,
  endSec: number,
  maxItems = DANMAKU_WINDOW_MAX_ITEMS
): DanmakuItem[] {
  const lo = lowerBoundDanmaku(items, startSec)
  const hi = lowerBoundDanmaku(items, endSec)
  const count = hi - lo
  if (count <= 0) return []
  if (count <= maxItems) return items.slice(lo, hi)
  const step = count / maxItems
  const out: DanmakuItem[] = []
  for (let i = 0; i < maxItems; i++) {
    out.push(items[lo + Math.floor(i * step)])
  }
  return out
}

function ensureSortedDanmaku(items: DanmakuItem[]): DanmakuItem[] {
  for (let i = 1; i < items.length; i++) {
    if (items[i].time < items[i - 1].time) {
      return [...items].sort((a, b) => a.time - b.time)
    }
  }
  return items
}

interface DanmakuWindowManager {
  replace: (items: DanmakuItem[]) => void
  syncTime: (t: number, isSeek: boolean) => void
  destroy: () => void
}

const danmakuManagers = new WeakMap<Artplayer, DanmakuWindowManager>()

function attachDanmakuWindowManager(
  art: Artplayer,
  onLoaded?: (count: number) => void
): DanmakuWindowManager {
  let allItems: DanmakuItem[] = []
  let windowStart = 0
  let windowEnd = 0
  let gen = 0
  let loading = false
  let destroyed = false

  const getPlugin = (): DanmukuPlugin | undefined =>
    (art.plugins as Record<string, unknown>)['artplayerPluginDanmuku'] as DanmukuPlugin | undefined

  const resetToWindow = (t: number, notifyTotal: boolean): void => {
    const plugin = getPlugin()
    if (!plugin?.load || destroyed) return
    const curGen = ++gen
    if (allItems.length <= DANMAKU_SMALL_THRESHOLD) {
      windowStart = 0
      windowEnd = Infinity
      loading = true
      plugin.config({ danmuku: allItems })
      void Promise.resolve(plugin.load())
        .then(() => {
          if (!destroyed && curGen === gen && notifyTotal) onLoaded?.(allItems.length)
        })
        .catch(() => undefined)
        .finally(() => {
          if (curGen === gen) loading = false
        })
      return
    }
    const start = Math.max(0, t - 1)
    const end = start + DANMAKU_WINDOW_SPAN
    windowStart = start
    windowEnd = end
    const chunk = sliceDanmakuWindow(allItems, start, end)
    loading = true
    plugin.config({ danmuku: chunk })
    void Promise.resolve(plugin.load())
      .then(() => {
        if (!destroyed && curGen === gen && notifyTotal) onLoaded?.(allItems.length)
      })
      .catch(() => undefined)
      .finally(() => {
        if (curGen === gen) loading = false
      })
  }

  const appendNextWindow = (): void => {
    const plugin = getPlugin() as (DanmukuPlugin & { load?: (items?: DanmakuItem[]) => Promise<unknown> | void }) | undefined
    if (!plugin?.load || destroyed || loading || !Number.isFinite(windowEnd)) return
    const curGen = gen
    const start = windowEnd
    const end = start + DANMAKU_WINDOW_SPAN
    windowEnd = end
    const chunk = sliceDanmakuWindow(allItems, start, end)
    if (!chunk.length) return
    loading = true
    void Promise.resolve(plugin.load(chunk))
      .catch(() => undefined)
      .finally(() => {
        if (curGen === gen) loading = false
      })
  }

  const mgr: DanmakuWindowManager = {
    replace(items: DanmakuItem[]) {
      allItems = ensureSortedDanmaku(items)
      resetToWindow(art.currentTime || 0, true)
    },
    syncTime(t: number, isSeek: boolean) {
      if (destroyed || loading || allItems.length <= DANMAKU_SMALL_THRESHOLD) return
      if (!Number.isFinite(t) || t < 0) return
      if (t < windowStart || t > windowEnd + 5) {
        resetToWindow(t, false)
        return
      }
      if (isSeek && t > windowEnd - DANMAKU_WINDOW_PREFETCH) {
        resetToWindow(t, false)
        return
      }
      if (t >= windowEnd - DANMAKU_WINDOW_PREFETCH) {
        appendNextWindow()
      }
    },
    destroy() {
      destroyed = true
      gen++
      allItems = []
    }
  }

  danmakuManagers.set(art, mgr)
  return mgr
}

/** 运行时向已挂载的 Artplayer 实例注入或切换弹幕列表（按时间窗口分片，不阻塞主线程） */
export function loadArtDanmaku(art: Artplayer | null, items: DanmakuItem[]): void {
  if (!art) return
  const mgr = danmakuManagers.get(art)
  if (mgr) {
    mgr.replace(items)
    return
  }
  const plugin = (art.plugins as Record<string, unknown>)['artplayerPluginDanmuku'] as
    | DanmukuPlugin
    | undefined
  if (!plugin?.load) return
  plugin.config({ danmuku: items })
  void plugin.load()
}

/** 同步弹幕层显示状态（仅在状态确实变化时调用 show/hide，避免重复触发设置回写） */
export function setDanmakuVisible(art: Artplayer | null, visible: boolean): void {
  if (!art) return
  const plugin = (art.plugins as Record<string, unknown>)['artplayerPluginDanmuku'] as
    | DanmukuPlugin
    | undefined
  if (!plugin || plugin.isHide === !visible) return
  if (visible) plugin.show()
  else plugin.hide()
}

export function createArt(el: HTMLDivElement, opts: ArtOptions): Artplayer {
  const hls = isHls(opts.url)
  const proxyMatch = /^(http:\/\/127\.0\.0\.1:\d+)\/stream\/([a-f0-9]{16,64})(?:\/|$)/i.exec(opts.url)
  const canBoostAudio = Boolean(proxyMatch || hls)
  const BOOST_STORAGE_KEY = 'tvbox_audio_boost'
  type BoostMode = 'auto' | 1 | 2 | 4 | 6 | 8
  const readSavedBoost = (): BoostMode => {
    try {
      const raw = localStorage.getItem(BOOST_STORAGE_KEY)
      if (!raw || raw === 'auto') return 'auto'
      const n = Number(raw)
      return n === 1 || n === 2 || n === 4 || n === 6 || n === 8 ? n : 'auto'
    } catch {
      return 'auto'
    }
  }
  const initialBoost = readSavedBoost()
  const boostLabel = (v: BoostMode): string =>
    v === 'auto' ? '自动' : v === 1 ? '关闭' : v === 4 ? '电影 (4×)' : `${v}×`
  const firstSub = opts.subtitles?.[0]
  let lastHlsSpeedAt = 0
  let setSpeedText: ((bps: number) => void) | null = null

  const hudBaseStyle: Partial<CSSStyleDeclaration> = {
    position: 'absolute',
    top: '12px',
    padding: '3px 8px',
    borderRadius: '4px',
    background: 'rgba(0, 0, 0, 0.55)',
    color: '#fff',
    fontSize: '12px',
    lineHeight: '1.4',
    fontVariantNumeric: 'tabular-nums',
    pointerEvents: 'none',
    userSelect: 'none',
    zIndex: '40',
    transition: 'opacity 0.2s ease'
  }

  const art = new Artplayer({
    container: el,
    url: opts.url,
    // type / customType / poster / subtitle 都只在有值时才传，避免 Artplayer 校验抛错。
    ...(opts.poster ? { poster: opts.poster } : {}),
    ...(hls
      ? {
          type: 'm3u8' as const,
          customType: {
            m3u8: makeM3u8Loader(
              opts.referer,
              (bps) => {
                lastHlsSpeedAt = Date.now()
                setSpeedText?.(bps)
              },
              opts.onHlsNetworkFallback,
              opts.live || opts.filterAds === false
                ? undefined
                : {
                    allowTrim: !firstSub,
                    onFiltered: opts.onHlsAdsFiltered,
                    config: opts.adFilterConfig
                  }
            )
          }
        }
      : {}),
    ...(firstSub
      ? {
          subtitle: {
            url: firstSub.url,
            type: firstSub.format || 'srt',
            encoding: 'utf-8',
            escape: false
          }
        }
      : {}),
    ...(!opts.live && opts.danmaku
      ? {
          plugins: [
            artplayerPluginDanmuku({
              danmuku: [],
              emitter: false,
              visible: opts.danmaku.settings.enabled,
              opacity: opts.danmaku.settings.opacity,
              fontSize: opts.danmaku.settings.fontSize,
              speed: opts.danmaku.settings.speed,
              margin: areaToMargin(opts.danmaku.settings.area),
              antiOverlap: opts.danmaku.settings.antiOverlap,
              modes: opts.danmaku.settings.modes,
              synchronousPlayback: true
            })
          ]
        }
      : {}),
    layers: [
      {
        name: 'hud-resolution',
        html: '',
        style: { ...hudBaseStyle, left: '12px', display: 'none' }
      },
      {
        name: 'hud-speed',
        html: '0 KB/s',
        style: { ...hudBaseStyle, right: '12px' }
      },
      {
        name: 'hud-gesture',
        html: '',
        style: {
          ...hudBaseStyle,
          left: '50%',
          top: '16px',
          transform: 'translateX(-50%)',
          padding: '5px 12px',
          borderRadius: '999px',
          fontSize: '13px',
          fontWeight: '500',
          display: 'none'
        }
      }
    ],
    autoplay: true,
    volume: 1,
    pip: true,
    fullscreen: true,
    fullscreenWeb: true,
    setting: true,
    hotkey: true,
    playbackRate: !opts.live,
    aspectRatio: true,
    miniProgressBar: true,
    airplay: true,
    theme: opts.accent ?? '#2563EB',
    lang: 'zh-CN',
    moreVideoAttr: opts.referer || proxyMatch ? { crossOrigin: 'anonymous' } : {}
  })

  const resEl = art.layers['hud-resolution'] as HTMLElement | undefined
  const speedEl = art.layers['hud-speed'] as HTMLElement | undefined
  const gestureEl = art.layers['hud-gesture'] as HTMLElement | undefined

  setSpeedText = (bps: number): void => {
    if (speedEl) speedEl.textContent = formatSpeed(bps)
  }

  const syncControlVisible = (show: boolean): void => {
    const opacity = show ? '1' : '0'
    if (resEl) resEl.style.opacity = opacity
    if (speedEl) speedEl.style.opacity = opacity
  }
  art.on('control', syncControlVisible)
  syncControlVisible(art.controls.show)

  const updateResolution = (): void => {
    if (!resEl || !art.video) return
    const w = art.video.videoWidth
    const h = art.video.videoHeight
    if (w > 0 && h > 0) {
      resEl.textContent = `${w}×${h}`
      resEl.style.display = 'block'
    }
  }
  art.on('video:loadedmetadata', updateResolution)
  art.on('video:resize', updateResolution)
  art.on('video:canplay', updateResolution)

  // 下载速率采样：本地代理走 /stats/<token> 实时字节差；HLS 由 FRAG_LOADED 推送并在空闲后归零
  let speedTimer: ReturnType<typeof setInterval> | null = null
  if (proxyMatch) {
    const statsUrl = `${proxyMatch[1]}/stats/${proxyMatch[2]}`
    let prevBytes = 0
    let prevAt = Date.now()
    speedTimer = setInterval(() => {
      void fetch(statsUrl, { cache: 'no-store' })
        .then((r) => (r.ok ? r.json() : null))
        .then((data: { bytes?: number } | null) => {
          if (!data || typeof data.bytes !== 'number') return
          const now = Date.now()
          const dt = Math.max(0.2, (now - prevAt) / 1000)
          const delta = Math.max(0, data.bytes - prevBytes)
          prevBytes = data.bytes
          prevAt = now
          setSpeedText?.(delta / dt)
        })
        .catch(() => undefined)
    }, 1000)
  } else if (hls) {
    speedTimer = setInterval(() => {
      if (lastHlsSpeedAt > 0 && Date.now() - lastHlsSpeedAt > 3500) {
        setSpeedText?.(0)
      }
    }, 1000)
  }

  art.on('destroy', () => {
    if (speedTimer) {
      clearInterval(speedTimer)
      speedTimer = null
    }
  })

  // 长按快进与滚轮手势增强（长按 → / 长按画面 3× 临时倍速，滚轮调音量）
  {
    const videoEl = art.template?.$video
    const playerEl = art.template?.$player ?? el
    let gestureTimer: ReturnType<typeof setTimeout> | null = null
    let holdTimer: ReturnType<typeof setTimeout> | null = null
    let holdSource: 'key' | 'mouse' | null = null
    let savedRate = 1
    let suppressNextClick = false
    let downX = 0
    let downY = 0

    const showGestureHud = (text: string, autoHideMs = 0): void => {
      if (!gestureEl) return
      if (gestureTimer) {
        clearTimeout(gestureTimer)
        gestureTimer = null
      }
      gestureEl.textContent = text
      gestureEl.style.display = 'block'
      if (autoHideMs > 0) {
        gestureTimer = setTimeout(() => {
          gestureEl.style.display = 'none'
        }, autoHideMs)
      }
    }

    const hideGestureHud = (): void => {
      if (gestureTimer) {
        clearTimeout(gestureTimer)
        gestureTimer = null
      }
      if (gestureEl) gestureEl.style.display = 'none'
    }

    const startFastHold = (source: 'key' | 'mouse'): void => {
      if (opts.live || holdSource) return
      holdSource = source
      savedRate = art.playbackRate || 1
      art.playbackRate = 3
      if (source === 'mouse') suppressNextClick = true
      showGestureHud('⏩ 3× 倍速快进中')
    }

    const stopFastHold = (): void => {
      if (holdTimer) {
        clearTimeout(holdTimer)
        holdTimer = null
      }
      if (!holdSource) return
      holdSource = null
      art.playbackRate = savedRate
      hideGestureHud()
    }

    const isTypingTarget = (target: EventTarget | null): boolean => {
      const node = target as HTMLElement | null
      if (!node) return false
      const tag = node.tagName
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || node.isContentEditable
    }

    const onKeyDown = (e: KeyboardEvent): void => {
      if (opts.live || e.key !== 'ArrowRight' || isTypingTarget(e.target)) return
      if (e.ctrlKey || e.metaKey || e.altKey) return
      if (holdSource === 'key') {
        e.preventDefault()
        e.stopPropagation()
        return
      }
      if (e.repeat) {
        // 长按已进入 repeat 阶段时立刻切 3× 并拦截 ArtPlayer 原生连跳
        e.preventDefault()
        e.stopPropagation()
        if (holdTimer) {
          clearTimeout(holdTimer)
          holdTimer = null
        }
        startFastHold('key')
        return
      }
      if (!holdTimer) {
        holdTimer = setTimeout(() => {
          holdTimer = null
          startFastHold('key')
        }, 220)
      }
    }

    const onKeyUp = (e: KeyboardEvent): void => {
      if (e.key === 'ArrowRight') stopFastHold()
    }

    const onMouseDown = (e: MouseEvent): void => {
      if (opts.live || e.button !== 0 || !videoEl) return
      const target = e.target as HTMLElement | null
      if (!target || target.closest('.art-bottom, .art-controls, .art-setting, .art-contextmenu')) return
      downX = e.clientX
      downY = e.clientY
      if (holdTimer) clearTimeout(holdTimer)
      holdTimer = setTimeout(() => {
        holdTimer = null
        startFastHold('mouse')
      }, 260)
    }

    const onMouseMove = (e: MouseEvent): void => {
      if (!holdTimer || holdSource) return
      if (Math.hypot(e.clientX - downX, e.clientY - downY) > 8) {
        clearTimeout(holdTimer)
        holdTimer = null
      }
    }

    const onClickCapture = (e: MouseEvent): void => {
      if (!suppressNextClick) return
      suppressNextClick = false
      e.preventDefault()
      e.stopPropagation()
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('blur', stopFastHold)
    window.addEventListener('mouseup', stopFastHold)
    playerEl.addEventListener('mousedown', onMouseDown)
    playerEl.addEventListener('mousemove', onMouseMove)
    playerEl.addEventListener('click', onClickCapture, true)

    art.on('destroy', () => {
      stopFastHold()
      if (gestureTimer) clearTimeout(gestureTimer)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('blur', stopFastHold)
      window.removeEventListener('mouseup', stopFastHold)
      playerEl.removeEventListener('mousedown', onMouseDown)
      playerEl.removeEventListener('mousemove', onMouseMove)
      playerEl.removeEventListener('click', onClickCapture, true)
    })
  }

  // 针对 5.1/7.1 电影及低电平 AAC 混音偏小声的问题：在 CORS 安全流（本地代理 / MSE HLS）上
  // 挂载「前级响度监测 + 增益节点 + 后置防爆音限幅器」链路。默认「自动」模式按前级 RMS 平滑自适应增益（1×–4.5×）。
  if (canBoostAudio && typeof AudioContext !== 'undefined' && art.video) {
    let audioCtx: AudioContext | null = null
    let analyserNode: AnalyserNode | null = null
    let gainNode: GainNode | null = null
    let limiterNode: DynamicsCompressorNode | null = null
    let boostTimer: ReturnType<typeof setInterval> | null = null
    let currentMode: BoostMode = initialBoost
    let autoGain = 1
    let sampleBuf: Float32Array<ArrayBuffer> | null = null

    const updateAutoGain = (): void => {
      if (currentMode !== 'auto' || !audioCtx || !analyserNode || !gainNode || !art.video || art.video.paused) {
        return
      }
      if (!sampleBuf || sampleBuf.length !== analyserNode.fftSize) {
        sampleBuf = new Float32Array(new ArrayBuffer(analyserNode.fftSize * 4))
      }
      analyserNode.getFloatTimeDomainData(sampleBuf)
      let sumSq = 0
      let peak = 0
      for (let i = 0; i < sampleBuf.length; i++) {
        const v = sampleBuf[i]
        sumSq += v * v
        const av = v < 0 ? -v : v
        if (av > peak) peak = av
      }
      const rms = Math.sqrt(sumSq / sampleBuf.length)
      // 低于 -48 dBFS 视为静音/底噪，保持当前增益不抬升底噪
      if (rms < 0.004) return

      const targetRms = 0.085
      let desired = Math.max(1, Math.min(4.5, targetRms / rms))
      if (peak * desired > 0.95) {
        desired = Math.max(1, Math.min(desired, 0.95 / Math.max(peak, 0.01)))
      }
      // 快降慢升平滑包络，防止瞬间大声破音或频繁抽搐
      const alpha = desired < autoGain ? 0.35 : 0.08
      autoGain = autoGain + (desired - autoGain) * alpha
      gainNode.gain.setTargetAtTime(autoGain, audioCtx.currentTime, 0.08)
      limiterNode?.ratio.setTargetAtTime(autoGain > 1.05 ? 20 : 1, audioCtx.currentTime, 0.04)
    }

    const applyBoost = (val: BoostMode): void => {
      currentMode = val
      try {
        localStorage.setItem(BOOST_STORAGE_KEY, String(val))
      } catch {
        /* 忽略存储受限 */
      }
      if (!audioCtx || !gainNode || !limiterNode) return
      const t = audioCtx.currentTime
      if (val === 'auto') {
        gainNode.gain.setTargetAtTime(autoGain, t, 0.05)
        limiterNode.ratio.setValueAtTime(20, t)
      } else {
        gainNode.gain.setValueAtTime(val, t)
        limiterNode.ratio.setValueAtTime(val > 1 ? 20 : 1, t)
      }
    }

    const ensureAudioGraph = (): void => {
      if (!audioCtx && art.video) {
        try {
          audioCtx = new AudioContext()
          const src = audioCtx.createMediaElementSource(art.video)
          analyserNode = audioCtx.createAnalyser()
          analyserNode.fftSize = 1024
          gainNode = audioCtx.createGain()
          limiterNode = audioCtx.createDynamicsCompressor()
          limiterNode.threshold.setValueAtTime(-1.5, audioCtx.currentTime)
          limiterNode.knee.setValueAtTime(2, audioCtx.currentTime)
          limiterNode.attack.setValueAtTime(0.002, audioCtx.currentTime)
          limiterNode.release.setValueAtTime(0.15, audioCtx.currentTime)
          src.connect(analyserNode)
          analyserNode.connect(gainNode)
          gainNode.connect(limiterNode)
          limiterNode.connect(audioCtx.destination)
          applyBoost(currentMode)
          boostTimer = setInterval(updateAutoGain, 120)
        } catch {
          audioCtx = null
        }
      }
      if (audioCtx && audioCtx.state === 'suspended') {
        void audioCtx.resume().catch(() => undefined)
      }
    }

    art.on('play', ensureAudioGraph)
    art.on('video:play', ensureAudioGraph)
    art.on('destroy', () => {
      if (boostTimer) {
        clearInterval(boostTimer)
        boostTimer = null
      }
      if (audioCtx) {
        void audioCtx.close().catch(() => undefined)
        audioCtx = null
      }
    })

    art.setting.add({
      name: 'audio-boost',
      html: '音量增强',
      tooltip: boostLabel(initialBoost),
      selector: [
        { html: '自动 (推荐)', value: 'auto', default: initialBoost === 'auto' },
        { html: '关闭', value: 1, default: initialBoost === 1 },
        { html: '标准 (2×)', value: 2, default: initialBoost === 2 },
        { html: '电影增强 (4×)', value: 4, default: initialBoost === 4 },
        { html: '强力 (6×)', value: 6, default: initialBoost === 6 },
        { html: '极限 (8×)', value: 8, default: initialBoost === 8 }
      ],
      onSelect(item) {
        const raw = (item as { value?: BoostMode | string }).value
        const val: BoostMode =
          raw === 'auto' || raw === 1 || raw === 2 || raw === 4 || raw === 6 || raw === 8 ? raw : 'auto'
        ensureAudioGraph()
        applyBoost(val)
        return boostLabel(val)
      }
    })
  }

  // 片头/片尾跳过设置菜单
  if (opts.skipConfig) {
    const skip = opts.skipConfig
    // 简洁的 mm:ss 格式化（在 artplayer.ts 内联，避免额外 import）
    const fmt = (sec: number): string => {
      if (!Number.isFinite(sec) || sec < 0) return '0:00'
      const m = Math.floor(sec / 60)
      const s = Math.floor(sec % 60)
      return `${m}:${String(s).padStart(2, '0')}`
    }
    const introLabel = (): string => {
      const range = skip.getIntroRange()
      return range ? `${fmt(range[0])} → ${fmt(range[1])}` : '未设置'
    }
    const endLabel = (): string => {
      const range = skip.getEndRange()
      return range ? `${fmt(range[0])} → ${fmt(range[1])}` : '未设置'
    }

    // 内联 SVG 图标（与 ArtPlayer 原生设置菜单项风格一致）
    const introIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px"><polygon points="5 4 15 12 5 20 5 4"/><line x1="19" y1="5" x2="19" y2="19"/></svg>'
    const endIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px"><polygon points="19 20 9 12 19 4 19 20"/><line x1="5" y1="19" x2="5" y2="5"/></svg>'
    const clearIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>'

    art.setting.add({
      name: 'skip-intro',
      html: `${introIcon}跳过片头`,
      tooltip: introLabel(),
      onSelect() {
        skip.onSkipIntro()
        return introLabel()
      }
    })

    art.setting.add({
      name: 'skip-end',
      html: `${endIcon}跳过片尾`,
      tooltip: endLabel(),
      onSelect() {
        skip.onSkipEnd()
        return endLabel()
      }
    })

    art.setting.add({
      name: 'skip-clear',
      html: `${clearIcon}清除跳过设置`,
      tooltip: '',
      onSelect() {
        skip.onClearSkip()
        return '已清除'
      }
    })
  }

  if (opts.onVideoNoFrame) {
    art.on('video:loadedmetadata', () => {
      if (art.video && art.video.videoWidth === 0) {
        opts.onVideoNoFrame?.()
      }
    })
  }

  if (!opts.live && opts.danmaku) {
    const { onLoaded, onSettingsChange: onChange } = opts.danmaku
    const bus = art as unknown as { on: (event: string, cb: (arg?: unknown) => void) => void }
    const dmMgr = attachDanmakuWindowManager(art, onLoaded)
    if (opts.danmaku.items?.length) {
      dmMgr.replace(opts.danmaku.items)
    }
    art.on('video:timeupdate', () => dmMgr.syncTime(art.currentTime || 0, false))
    art.on('video:seeked', () => dmMgr.syncTime(art.currentTime || 0, true))
    art.on('destroy', () => dmMgr.destroy())
    // 同步用户在播放器内调整的弹幕开关与样式偏好到持久化设置
    if (onChange) {
      bus.on('artplayerPluginDanmuku:hide', () => onChange({ enabled: false }))
      bus.on('artplayerPluginDanmuku:show', () => onChange({ enabled: true }))
      bus.on('artplayerPluginDanmuku:config', (raw) => {
        const cfg = raw as DanmukuOption | undefined
        if (!cfg) return
        const patch: Partial<DanmakuSettings> = {}
        if (typeof cfg.opacity === 'number') patch.opacity = Math.round(cfg.opacity * 100) / 100
        if (typeof cfg.fontSize === 'number') patch.fontSize = Math.round(cfg.fontSize)
        if (typeof cfg.speed === 'number') patch.speed = Math.round(cfg.speed)
        if (typeof cfg.antiOverlap === 'boolean') patch.antiOverlap = cfg.antiOverlap
        if (Array.isArray(cfg.modes)) patch.modes = cfg.modes
        const area = marginToArea(cfg.margin)
        if (area) patch.area = area
        if (Object.keys(patch).length) onChange(patch)
      })
    }
  }
  return art
}
