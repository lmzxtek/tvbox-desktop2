/**
 * 详情路由参数构造与解析。
 *
 * 站点 key 可能是数字 id，也可能是完整 API URL（含 `:` `/` `?` `&`），
 * 网页规则站的 vod_id 甚至就是详情页地址。统一在这里编码/解码，
 * 避免个别入口漏编码导致路由不匹配而停留在原页。
 */

/** 统一转成字符串并去空白，兼容个别站点把 vod_id / key 返回成数字 */
function normalizeParam(value: unknown): string {
  return (value == null ? '' : String(value)).trim()
}

/** 构造 `/detail/:siteKey/:vodId`，任一参数缺失时返回空串（禁止生成半截路由） */
export function buildDetailPath(siteKey: unknown, vodId: unknown): string {
  const sk = normalizeParam(siteKey)
  const id = normalizeParam(vodId)
  if (!sk || !id) return ''
  return `/detail/${encodeURIComponent(sk)}/${encodeURIComponent(id)}`
}

/** 站点表条目（只取还原标识所需字段） */
export interface SiteIdentity {
  key: string
  name?: string
  sourceId?: string
}

/**
 * 从列表条目还原详情标识。
 *
 * 不同站点/接口返回的字段大小写和命名并不统一（`vod_id` / `vodId` / `id`、
 * `siteKey` / `site_key`），旧缓存条目也可能缺 `siteKey`；
 * 这时用站点名或 sourceId 到当前站点表里反查真实 key，避免把有效影片误判成「缺少详情标识」。
 */
export function resolveVodIdentity(
  vod: object | undefined,
  sites: readonly SiteIdentity[] = []
): { siteKey: string; vodId: string } {
  const raw = (vod ?? {}) as Record<string, unknown>
  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      const value = normalizeParam(raw[k])
      if (value) return value
    }
    return ''
  }
  let siteKey = pick('siteKey', 'site_key', 'key')
  if (!siteKey && sites.length) {
    const name = pick('siteName', 'site_name')
    const sourceId = pick('sourceId', 'source_id')
    const hit =
      (name && sites.find((s) => s.name === name)) ||
      (sourceId && sites.find((s) => s.sourceId === sourceId))
    if (hit) siteKey = normalizeParam(hit.key)
  }
  return { siteKey, vodId: pick('vod_id', 'vodId', 'id') }
}

/** 基于列表条目构造详情路由，自动补齐可还原的标识 */
export function buildVodDetailPath(
  vod: object | undefined,
  sites: readonly SiteIdentity[] = []
): string {
  const { siteKey, vodId } = resolveVodIdentity(vod, sites)
  return buildDetailPath(siteKey, vodId)
}

/** 从条目或当前站点表还原源站名称，兼容旧缓存/旧结果缺 siteName 的情况 */
export function resolveSiteName(
  vod: object | undefined,
  sites: readonly SiteIdentity[] = []
): string {
  const raw = (vod ?? {}) as Record<string, unknown>
  const direct = normalizeParam(raw.siteName ?? raw.site_name)
  if (direct) return direct
  const { siteKey } = resolveVodIdentity(vod, sites)
  const hit = siteKey ? sites.find((s) => normalizeParam(s.key) === siteKey) : undefined
  return normalizeParam(hit?.name) || normalizeParam(raw.sourceName)
}

/** 构造 `/play/:siteKey/:vodId/:lineIndex/:epIndex` */
export function buildPlayPath(
  siteKey: unknown,
  vodId: unknown,
  lineIndex: number,
  epIndex: number
): string {
  const sk = normalizeParam(siteKey)
  const id = normalizeParam(vodId)
  if (!sk || !id) return ''
  return `/play/${encodeURIComponent(sk)}/${encodeURIComponent(id)}/${Math.max(0, lineIndex)}/${Math.max(0, epIndex)}`
}

/**
 * 精确还原 `/detail/:siteKey/:vodId` 的参数。
 *
 * react-router v7 的 matchPathImpl 会把解码后出现的 `%2F` 一律替换成 `/`，
 * 当 vod_id / siteKey 本身包含字面量 `%2F`（例如带编码参数的详情页地址）时，
 * 这会把参数改错，导致后端 detail:get 找不到影片。
 * HashRouter 的 location.pathname 保留着编码后的原始路径段，直接按 `/` 切分并
 * decodeURIComponent 一次即可得到调用方传入的原值，也不会二次解码 `%20` 等字符。
 */
export function parseDetailParams(pathname: string): { siteKey: string; vodId: string } {
  const parts = pathname.split('/').filter(Boolean)
  const decode = (s: string | undefined): string => {
    if (!s) return ''
    try {
      return decodeURIComponent(s)
    } catch {
      return s
    }
  }
  return { siteKey: decode(parts[1]), vodId: decode(parts[2]) }
}
