import type {
  HlsConfig,
  LoaderCallbacks,
  LoaderConfiguration,
  LoaderContext,
  PlaylistLoaderContext
} from 'hls.js'

const DISCONTINUITY = '#EXT-X-DISCONTINUITY'
const GAP = '#EXT-X-GAP'
const AD_PATH = /\/(?:ads?|adjump|adverts?|advertisements?)(?:[/_.-]|$)/i
const FFZY_AD_DURATIONS = [4.866667, 3.333333, 5.6, 2.866667, 2.966667]
const FFZY_AD_PREFIX_SHA256 = '69dfdfadca92d581135a1826c66006d4c7a2724ae14029f46f32adfc1bc8deb0'
const AD_PREFIX_BYTES = 64 * 1024
const TIME_SENSITIVE_TAG = /^#EXT-X-(?:KEY|MAP|BYTERANGE|GAP|PART|SKIP|PRELOAD-HINT|PROGRAM-DATE-TIME|DATERANGE|START|DISCONTINUITY-SEQUENCE|SESSION-KEY|I-FRAMES-ONLY)(?::|$)/

interface Segment {
  uri: string
  uriLine: number
  durationLine: number
  duration: number
  gap: boolean
}

interface Group {
  segments: Segment[]
  duration: number
  discontinuityLines: number[]
}

export interface HlsTimeCut {
  start: number
  end: number
}

interface FilteredPlaylist {
  playlist: string
  cuts: HlsTimeCut[]
  adCount: number
}

/** 旧历史和未过滤的线路使用源时间。区间内的续播点对齐到下一段正片。 */
export function toFilteredHlsTime(time: number, cuts: readonly HlsTimeCut[]): number {
  let removed = 0
  for (const { start, end } of cuts) {
    if (time < start) break
    if (time < end) return start - removed
    removed += end - start
  }
  return time - removed
}

export function toOriginalHlsTime(time: number, cuts: readonly HlsTimeCut[]): number {
  for (const { start, end } of cuts) {
    if (time < start) break
    time += end - start
  }
  return time
}

function readGroups(lines: string[]): Group[] | null {
  if (lines[0]?.trim() !== '#EXTM3U' || !lines.some((line) => line.trim() === '#EXT-X-ENDLIST')) {
    return null
  }
  let group: Group = { segments: [], duration: 0, discontinuityLines: [] }
  const groups = [group]
  let duration: number | undefined
  let durationLine = -1
  let gap = false
  for (const [uriLine, raw] of lines.entries()) {
    const line = raw.trim()
    if (line === DISCONTINUITY) {
      if (duration !== undefined || gap) return null
      if (group.segments.length === 0) {
        group.discontinuityLines.push(uriLine)
      } else {
        group = { segments: [], duration: 0, discontinuityLines: [uriLine] }
        groups.push(group)
      }
    } else if (line.startsWith('#EXTINF:')) {
      if (duration !== undefined) return null
      duration = Number(line.slice(8).split(',', 1)[0])
      if (!Number.isFinite(duration) || duration <= 0) return null
      durationLine = uriLine
    } else if (line === GAP) {
      gap = true
    } else if (line && !line.startsWith('#')) {
      if (duration === undefined) return null
      group.segments.push({ uri: line, uriLine, durationLine, duration, gap })
      group.duration += duration
      duration = undefined
      gap = false
    }
  }
  return duration === undefined && !gap ? groups : null
}

function resolveSegment(uri: string, baseUrl: string): URL | undefined {
  try {
    const url = new URL(uri, baseUrl)
    if (url.protocol === 'http:' || url.protocol === 'https:') return url
  } catch {
    return undefined
  }
}

function upstreamUrl(url: URL): URL {
  if (url.hostname === '127.0.0.1' && /^\/hls\/[0-9a-f]{40}\/item$/.test(url.pathname)) {
    const upstream = url.searchParams.get('u')
    if (upstream) return resolveSegment(upstream, url.href) ?? url
  }
  return url
}

async function hasKnownAdPrefix(url: URL, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(url, {
      headers: { Range: 'bytes=0-65535' },
      signal
    })
    const reader = response.body?.getReader()
    if (!reader) return false
    try {
      if (!response.ok) return false
      const prefix = new Uint8Array(AD_PREFIX_BYTES)
      let length = 0
      while (length < prefix.length) {
        const { done, value } = await reader.read()
        if (done) return false
        const chunk = value.subarray(0, prefix.length - length)
        prefix.set(chunk, length)
        length += chunk.length
      }
      const digest = await crypto.subtle.digest('SHA-256', prefix)
      const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
      return hex === FFZY_AD_PREFIX_SHA256
    } finally {
      void reader.cancel().catch(() => undefined)
    }
  } catch {
    return false
  }
}

/** 若整片几乎全部使用同一固定切片时长（>=95%），返回该时长（秒），否则返回 0 */
function detectFixedDuration(groups: Group[]): number {
  const counts = new Map<number, number>()
  let total = 0
  const lastGroup = groups[groups.length - 1]
  const lastSeg = lastGroup?.segments[lastGroup.segments.length - 1]
  for (const group of groups) {
    for (const seg of group.segments) {
      if (seg === lastSeg || seg.gap) continue
      const bucket = Math.round(seg.duration * 1000)
      counts.set(bucket, (counts.get(bucket) ?? 0) + 1)
      total++
    }
  }
  if (total < 20) return 0
  let bestBucket = 0
  let bestCount = 0
  for (const [bucket, count] of counts) {
    if (count > bestCount) {
      bestBucket = bucket
      bestCount = count
    }
  }
  return bestCount / total >= 0.95 ? bestBucket / 1000 : 0
}

function sameDur(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.001
}

function segmentDir(uri: string, baseUrl: string): string | undefined {
  const url = resolveSegment(uri, baseUrl)
  if (!url) return undefined
  const pathname = upstreamUrl(url).pathname
  const slash = pathname.lastIndexOf('/')
  return slash >= 0 ? pathname.slice(0, slash + 1) : '/'
}

/** 若全片存在占绝对主导的正片目录（>=75% 时长且 >=120s 且 >=10 片），返回该目录路径 */
function detectMainDirectory(groups: Group[], baseUrl: string): string | undefined {
  const stats = new Map<string, { duration: number; count: number }>()
  let totalDuration = 0
  for (const group of groups) {
    for (const seg of group.segments) {
      if (seg.gap) continue
      const dir = segmentDir(seg.uri, baseUrl)
      if (!dir) continue
      const cur = stats.get(dir) ?? { duration: 0, count: 0 }
      cur.duration += seg.duration
      cur.count++
      stats.set(dir, cur)
      totalDuration += seg.duration
    }
  }
  if (totalDuration < 120) return undefined
  let bestDir: string | undefined
  let bestDur = 0
  let bestCount = 0
  for (const [dir, s] of stats) {
    if (s.duration > bestDur) {
      bestDir = dir
      bestDur = s.duration
      bestCount = s.count
    }
  }
  return bestDir && bestCount >= 10 && bestDur >= 120 && bestDur / totalDuration >= 0.75 ? bestDir : undefined
}

function isTimeSensitiveLine(trimmed: string): boolean {
  // #EXT-X-KEY:METHOD=NONE 表示未加密，不依赖密钥序号或原时间轴
  if (/^#EXT-X-KEY:METHOD=NONE(?:\s*,|\s*$)/i.test(trimmed)) return false
  return TIME_SENSITIVE_TAG.test(trimmed)
}

/** 广告过滤运行时配置（从设置页传入） */
export interface AdFilterRuntimeConfig {
  /** 域名规则开关 */
  enableDomainRule: boolean
  /** 启发式分组规则开关 */
  enableHeuristicRule: boolean
  /** 用户自定义广告域名 */
  customAdDomains: string[]
  /** 白名单域名 */
  customSafeDomains: string[]
}

export async function filterHlsPlaylist(
  playlist: string,
  baseUrl: string,
  allowTrim: boolean,
  signal?: AbortSignal,
  config?: AdFilterRuntimeConfig
): Promise<FilteredPlaylist> {
  const lines = playlist.split(/\r?\n/)
  const groups = readGroups(lines)
  if (!groups || groups.length < 2) return { playlist, cuts: [], adCount: 0 }

  // 白名单域名检查：命中白名单的段直接放行
  const isSafeUri = (uri: string): boolean => {
    if (!config?.customSafeDomains?.length) return false
    const url = resolveSegment(uri, baseUrl)
    if (!url) return false
    return config.customSafeDomains.some((d) => url.href.includes(d))
  }
  // 自定义广告域名检查
  const hasCustomAdUri = (uri: string): boolean => {
    if (!config?.enableDomainRule || !config?.customAdDomains?.length) return false
    const url = resolveSegment(uri, baseUrl)
    if (!url) return false
    return config.customAdDomains.some((d) => url.href.includes(d))
  }

  const hasAdPath = ({ uri }: Segment): boolean => {
    // 白名单优先
    if (isSafeUri(uri)) return false
    // 自定义域名规则
    if (hasCustomAdUri(uri)) return true
    // 内置域名规则（仅在 enableDomainRule 开启时）
    if (!config?.enableDomainRule) return false
    const url = resolveSegment(uri, baseUrl)
    return url !== undefined && AD_PATH.test(upstreamUrl(url).pathname)
  }
  const fixedDur = detectFixedDuration(groups)
  const mainDir = detectMainDirectory(groups, baseUrl)
  const isMainDirGroup = (g: Group): boolean =>
    mainDir !== undefined && g.segments.some((s) => !s.gap && segmentDir(s.uri, baseUrl) === mainDir)
  const ads = new Set<Group>()
  let probeSignal: AbortSignal | undefined
  for (let i = 0; i < groups.length - 1; i++) {
    const { segments, duration } = groups[i]
    const next = groups[i + 1]
    if (!segments.some((segment) => !segment.gap) || !next.segments.some((segment) => !segment.gap)) continue
    // 同一个目录名贯穿正片时，它不是区分广告段的依据。
    let ad = segments.every(hasAdPath) && next.segments.some((segment) => !hasAdPath(segment))
    if (!ad && i > 0 && duration <= 30 && groups[i - 1].duration >= 120 && next.duration >= 120 &&
        segments.length === FFZY_AD_DURATIONS.length &&
        segments.every((segment, index) => sameDur(segment.duration, FFZY_AD_DURATIONS[index]))) {
      // 切片站的广告分片和正片共用命名规则；5 段微秒级时长与 64KB SHA-256 双重指纹足够精确，不再写死 CDN 域名。
      const first = resolveSegment(segments[0].uri, baseUrl)
      if (first) {
        probeSignal ??= signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000)
        ad = await hasKnownAdPrefix(first, probeSignal)
      }
    }
    // 固定时长切片流中（如全片统一 2s），若正片中间出现独立编码并截断收尾的短分组（前 N-1 片=fixedDur，末片<fixedDur-0.1），判定为插播广告。
    if (!ad && fixedDur > 0 && i > 0 && duration <= 60 && segments.length >= 2) {
      const prevLast = groups[i - 1].segments[groups[i - 1].segments.length - 1]
      const nextFirst = next.segments[0]
      const tail = segments[segments.length - 1]
      if (prevLast && nextFirst && sameDur(prevLast.duration, fixedDur) && sameDur(nextFirst.duration, fixedDur) &&
          tail.duration < fixedDur - 0.1 &&
          segments.slice(0, -1).every((segment) => sameDur(segment.duration, fixedDur))) {
        ad = true
      }
    }
    // 异目录拼片广告（如片头/片中混入另一个独立视频 ID 的短分组）：全片存在绝对主导目录时，异目录短分组直接判定为广告。
    if (!ad && mainDir && duration <= 60 && (i === 0 ? isMainDirGroup(next) : isMainDirGroup(groups[i - 1]) || isMainDirGroup(next))) {
      ad = segments.every((segment) => {
        if (segment.gap) return true
        const dir = segmentDir(segment.uri, baseUrl)
        return dir !== undefined && dir !== mainDir
      })
    }
    if (ad) ads.add(groups[i])
  }
  if (!ads.size || signal?.aborted) return { playlist, cuts: [], adCount: 0 }
  const newline = playlist.includes('\r\n') ? '\r\n' : '\n'

  // 加密、字节范围和外部音轨等依赖原分片序号或时间。此时继续用 GAP 保持原时间轴。
  if (!allowTrim || lines.some((line) => isTimeSensitiveLine(line.trim()))) {
    const gaps = new Set<number>()
    for (const group of ads) {
      for (const segment of group.segments) if (!segment.gap) gaps.add(segment.uriLine)
    }
    return {
      playlist: lines.map((line, index) => gaps.has(index) ? GAP + newline + line : line).join(newline),
      cuts: [],
      adCount: ads.size
    }
  }

  const removed = new Set<number>()
  const cuts: HlsTimeCut[] = []
  let time = 0
  let firstKeptLine = lines.length
  for (const group of groups) {
    if (ads.has(group)) {
      cuts.push({ start: time, end: time + group.duration })
      for (const dl of group.discontinuityLines) removed.add(dl)
      for (const segment of group.segments) {
        removed.add(segment.durationLine)
        removed.add(segment.uriLine)
      }
    } else {
      firstKeptLine = Math.min(firstKeptLine, group.segments[0]?.uriLine ?? lines.length)
    }
    time += group.duration
  }
  // 保留接回正片处的 DISCONTINUITY，首个保留分片以前的空边界可以清掉。
  const kept = lines.filter((line, index) =>
    !removed.has(index) && (index >= firstKeptLine || line.trim() !== DISCONTINUITY)
  )
  return { playlist: kept.join(newline), cuts, adCount: ads.size }
}

export function createAdFilteringPlaylistLoader(
  BaseLoader: HlsConfig['loader'],
  allowTrim: boolean,
  onResult: (cuts: readonly HlsTimeCut[], adCount: number) => void,
  runtimeConfig?: AdFilterRuntimeConfig
): HlsConfig['pLoader'] {
  let canTrim = allowTrim
  return class AdFilteringPlaylistLoader extends BaseLoader {
    declare context: PlaylistLoaderContext | null
    private filter?: AbortController

    override load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>): void {
      this.filter?.abort()
      const { type } = context as PlaylistLoaderContext
      if (type !== 'manifest' && type !== 'level') {
        super.load(context, config, callbacks)
        return
      }
      const filter = new AbortController()
      this.filter = filter
      super.load(context, config, {
        ...callbacks,
        onSuccess(response, stats, loadedContext, networkDetails) {
          const finish = (data: typeof response.data, cuts: readonly HlsTimeCut[] = [], adCount = 0): void => {
            if (filter.signal.aborted) return
            onResult(cuts, adCount)
            callbacks.onSuccess({ ...response, data }, stats, loadedContext, networkDetails)
          }
          if (typeof response.data !== 'string') {
            finish(response.data)
            return
          }
          if (type === 'manifest') {
            const variants = response.data.match(/^[ \t]*#EXT-X-STREAM-INF:/gm)?.length ?? 0
            const hasAlternateTrack = /^[ \t]*#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|IMAGE-STREAM-INF|SESSION-KEY):/m.test(response.data)
            canTrim = allowTrim && variants <= 1 && !hasAlternateTrack
          }
          void filterHlsPlaylist(response.data, response.url || context.url, canTrim, filter.signal, runtimeConfig).then(
            ({ playlist, cuts, adCount }) => finish(playlist, cuts, adCount),
            () => finish(response.data)
          )
        }
      })
    }

    override abort(): void {
      this.filter?.abort()
      super.abort()
    }

    override destroy(): void {
      this.filter?.abort()
      super.destroy()
    }
  }
}
