import type { Episode, Line } from '@shared/types'

/** 看起来像视频直链的地址；不是直链的大概率得走解析接口 */
export function isDirectMedia(url: string): boolean {
  return /\.(m3u8|mp4|flv|mkv|ts|avi|mov|webm|m4v|rmvb|wmv|mp3|m4a)(\?|#|$)/i.test(url)
}

export function isHls(url: string): boolean {
  return /\.m3u8(\?|#|$)/i.test(url) || /\/hls\//i.test(url)
}

/**
 * 按画质优先级对详情页线路做稳定排序：
 * 含「原画/4K/蓝光」的排最前，含「智/自动/流畅/转码」的排最后，其余居中。
 */
export function sortLinesByQuality(lines: Line[]): Line[] {
  const rank = (name: string): number => {
    const low = /智|自动|流畅|转码/i.test(name)
    const high = /原画|4K|蓝光/i.test(name)
    if (high && !low) return 0
    if (low) return 2
    return 1
  }
  return [...lines].sort((a, b) => rank(a.name) - rank(b.name))
}

/** 挑一条默认线路：优先第一条能直接播的线路。 */
export function pickPlayableLine(lines: Line[]): number {
  if (!lines.length) return 0
  const index = lines.findIndex(
    (l) => l.episodes.length > 0 && isDirectMedia(l.episodes[0].url)
  )
  return index >= 0 ? index : 0
}

function stripEpisodeNoise(name: string): string {
  return (name ?? '')
    .replace(/^\s*\[[^\]]*(?:GB|MB|KB|TB|B)\]\s*/i, '')
    .replace(/\b(?:2160p|1080p|720p|480p|4K|8K|HDR10?\+?|DV|DoVi|HEVC|H\.?26[45]|x26[45]|10bit|60fps|30fps|WEB-?DL|BluRay|DDP?\d\.\d|AAC|FLAC|AC3)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 从剧集显示名提取集号（如 `[1.1 GB] E219` / `[528 MB] 01 4K` / `第219集`） */
export function extractEpisodeNumber(name: string): number | null {
  const cleaned = stripEpisodeNoise(name)
  if (!cleaned) return null
  const m =
    /S\d{1,2}\s*E(\d{1,4})/i.exec(cleaned) ??
    /(?:^|[\s._-])(?:EP?|第)\s*(\d{1,4})(?:\s*[集话話期])?(?=$|[\s._-])/i.exec(cleaned) ??
    /第\s*(\d{1,4})\s*[集话話期]/i.exec(cleaned)
  if (m) {
    const n = Number(m[1])
    if (Number.isFinite(n) && n > 0) return n
  }
  const plain = /(?:^|[\s._-])(\d{1,4})(?=$|[\s._-])/.exec(cleaned)
  if (plain) {
    const n = Number(plain[1])
    if (Number.isFinite(n) && n > 0 && !(n >= 1900 && n <= 2099)) return n
  }
  return null
}

/**
 * 在目标线路剧集列表中按集号/归一化集名查找与当前集对应的下标。
 * 找不到时回退到最接近 fallbackIndex 的合法下标并标记 matched=false。
 */
export function matchEpisodeIndex(
  episodes: Episode[],
  currentName: string,
  fallbackIndex: number
): { index: number; matched: boolean } {
  if (!episodes.length) return { index: 0, matched: false }
  const curNum = extractEpisodeNumber(currentName)
  if (curNum !== null) {
    const hit = episodes.findIndex((e) => extractEpisodeNumber(e.name) === curNum)
    if (hit >= 0) return { index: hit, matched: true }
  }
  const curNorm = stripEpisodeNoise(currentName).toLowerCase()
  if (curNorm) {
    const hit = episodes.findIndex((e) => stripEpisodeNoise(e.name).toLowerCase() === curNorm)
    if (hit >= 0) return { index: hit, matched: true }
  }
  return {
    index: Math.max(0, Math.min(fallbackIndex, episodes.length - 1)),
    matched: false
  }
}

export const EPISODE_GROUP_SIZE = 40

export interface EpisodeGroup<T> {
  label: string
  items: T[]
}

/**
 * 将剧集列表按每组 40 集切分为区间分组（<= 40 集返回单组，不展示分组栏）。
 * 倒序时分组顺序与组内集数同步反转（如 100-81、80-41、40-1），方便追更直达最新集。
 */
export function buildEpisodeGroups<T>(
  episodes: readonly T[],
  reversed: boolean,
  size = EPISODE_GROUP_SIZE
): EpisodeGroup<T>[] {
  if (!episodes.length) return []
  const groups: EpisodeGroup<T>[] = []
  for (let i = 0; i < episodes.length; i += size) {
    const slice = episodes.slice(i, i + size)
    const start = i + 1
    const end = i + slice.length
    if (reversed) {
      groups.push({
        label: start === end ? `${end}` : `${end}-${start}`,
        items: slice.reverse()
      })
    } else {
      groups.push({
        label: start === end ? `${start}` : `${start}-${end}`,
        items: slice
      })
    }
  }
  return reversed ? groups.reverse() : groups
}

/** 查找包含指定原始集索引的分组下标，未命中时返回 0 */
export function findEpisodeGroupIndex<T extends { index: number }>(
  groups: readonly EpisodeGroup<T>[],
  targetEpIndex: number
): number {
  const hit = groups.findIndex((g) => g.items.some((ep) => ep.index === targetEpIndex))
  return hit >= 0 ? hit : 0
}
