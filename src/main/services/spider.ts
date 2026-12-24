import type { Site, SiteClass, TestResult, Vod, VodDetail } from '@shared/types'
import { fetchText, matchHeaderRules } from './http'
import { resolveNetdiskPlay } from './netdisk/manager'
import type { NetdiskPlayResolved } from './netdisk/types'
import { getSettings } from './settings'
import { getParsed, listSources } from './sources'
import { fishcloudSpider } from './spiders/fishcloud'
import { jsSpiderAdapter } from './spiders/jsRunner'
import { t4SpiderAdapter } from './spiders/t4'
import { woggSpider } from './spiders/wogg'

export interface SpiderHomeResult {
  classes: SiteClass[]
  list: Vod[]
}

export interface SpiderCategoryResult {
  page: number
  pageCount: number
  list: Vod[]
}

export interface SpiderFetchContext {
  fetchHtml: (
    site: Site,
    pathOrUrl: string,
    options?: { method?: string; body?: string | URLSearchParams }
  ) => Promise<{ html: string; baseUrl: string; finalUrl: string }>
}

export interface SpiderAdapter {
  id: string
  homeContent(site: Site, ctx: SpiderFetchContext): Promise<SpiderHomeResult>
  categoryContent(
    site: Site,
    typeId: string,
    page: number,
    ctx: SpiderFetchContext
  ): Promise<SpiderCategoryResult>
  searchContent(site: Site, wd: string, limit: number, ctx: SpiderFetchContext): Promise<Vod[]>
  detailContent(site: Site, vodId: string, ctx: SpiderFetchContext): Promise<VodDetail>
  playerContent(site: Site, playUrl: string, flag?: string): Promise<NetdiskPlayResolved>
}

const ADAPTERS = new Map<string, SpiderAdapter>([
  [woggSpider.id, woggSpider],
  [fishcloudSpider.id, fishcloudSpider],
  [jsSpiderAdapter.id, jsSpiderAdapter],
  [t4SpiderAdapter.id, t4SpiderAdapter]
])

export function isSpiderSite(site: Pick<Site, 'type'>): boolean {
  return site.type === 'netdisk_spider' || site.type === 'js_spider' || site.type === 't4'
}

/* ---------- DomainPool：多备用域名健康记忆 + 自动故障切换 ---------- */

const COOLDOWN_MS = 60_000

interface DomainState {
  active?: string
  failedAt: Map<string, number>
}

const domainStates = new Map<string, DomainState>()

function stateOf(siteKey: string): DomainState {
  let st = domainStates.get(siteKey)
  if (!st) {
    st = { failedAt: new Map() }
    domainStates.set(siteKey, st)
  }
  return st
}

export function getActiveSiteDomain(site: Site): string | undefined {
  return domainStates.get(site.key)?.active ?? site.sites?.[0]
}

function orderedDomains(site: Site): string[] {
  const list = site.sites?.length ? site.sites : /^https?:\/\//i.test(site.api) ? [site.api] : []
  if (!list.length) return []
  const st = stateOf(site.key)
  const now = Date.now()
  const healthy = list.filter((d) => {
    const f = st.failedAt.get(d)
    return !f || now - f > COOLDOWN_MS
  })
  const cooling = list.filter((d) => !healthy.includes(d))
  const ordered = [...healthy, ...cooling]
  if (st.active && ordered.includes(st.active)) {
    return [st.active, ...ordered.filter((d) => d !== st.active)]
  }
  return ordered
}

function isWafChallenge(html: string): boolean {
  if (html.length > 24_000) return false
  return /Just a moment\.\.\.|cf-browser-verification|_cf_chl_opt|Checking your browser/i.test(html)
}

function resolveTargetUrl(baseUrl: string, pathOrUrl: string): string {
  const cleanBase = baseUrl.replace(/\/+$/, '')
  if (/^https?:\/\//i.test(pathOrUrl)) {
    try {
      const base = new URL(cleanBase)
      const parsed = new URL(pathOrUrl)
      const basePath = base.pathname.replace(/\/+$/, '')
      let relPath = parsed.pathname
      if (basePath && (relPath === basePath || relPath.startsWith(`${basePath}/`))) {
        relPath = relPath.slice(basePath.length) || '/'
      }
      return `${cleanBase}${relPath}${parsed.search}`
    } catch {
      return pathOrUrl
    }
  }
  const rel = pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`
  return `${cleanBase}${rel}`
}

async function resolveSpiderHeader(site: Site, url: string): Promise<Record<string, string>> {
  const sources = await listSources()
  const rules = sources
    .filter((s) => s.enabled)
    .flatMap((s) => getParsed(s.id)?.headers ?? [])
  const settings = await getSettings()
  return {
    'User-Agent': settings.userAgent,
    ...matchHeaderRules(url, rules),
    ...(site.header ?? {})
  }
}

export const spiderContext: SpiderFetchContext = {
  async fetchHtml(site, pathOrUrl, options = {}) {
    const domains = orderedDomains(site)
    if (!domains.length) throw new Error('站点未配置可用域名（ext.site）')

    const timeout = site.timeout ?? (await getSettings()).timeout
    const st = stateOf(site.key)
    let lastError: Error | null = null

    for (const baseUrl of domains) {
      const target = resolveTargetUrl(baseUrl, pathOrUrl)
      try {
        const header = await resolveSpiderHeader(site, target)
        const html = await fetchText(target, {
          header,
          timeout,
          method: options.method,
          body: options.body
        })
        if (!html || html.trim().length < 20) {
          throw new Error('返回页面为空')
        }
        if (isWafChallenge(html)) {
          throw new Error('命中站点安全验证页（WAF）')
        }
        st.active = baseUrl
        st.failedAt.delete(baseUrl)
        return { html, baseUrl, finalUrl: target }
      } catch (err) {
        st.failedAt.set(baseUrl, Date.now())
        lastError = err as Error
      }
    }

    throw lastError ?? new Error('所有备用域名均不可达')
  }
}

function resolveAdapter(site: Site): SpiderAdapter {
  if (site.type === 'js_spider') {
    const js = ADAPTERS.get('__js_spider__')
    if (!js) throw new Error('外置 JS 规则引擎尚未加载')
    return js
  }
  if (site.type === 't4') {
    const t4 = ADAPTERS.get('__t4__')
    if (!t4) throw new Error('T4 协议适配器尚未加载')
    return t4
  }
  const tpl = (site.spiderTemplate || 'wogg').toLowerCase()
  const adapter = ADAPTERS.get(tpl) ?? ADAPTERS.get('wogg')
  if (!adapter) throw new Error(`未找到蜘蛛模板：${tpl}`)
  return adapter
}

export async function spiderHome(site: Site): Promise<SpiderHomeResult> {
  return resolveAdapter(site).homeContent(site, spiderContext)
}

export async function spiderCategory(
  site: Site,
  typeId: string,
  page: number
): Promise<SpiderCategoryResult> {
  return resolveAdapter(site).categoryContent(site, typeId, page, spiderContext)
}

export async function spiderSearch(site: Site, wd: string, limit = 30): Promise<Vod[]> {
  return resolveAdapter(site).searchContent(site, wd, limit, spiderContext)
}

export async function spiderDetail(site: Site, vodId: string): Promise<VodDetail> {
  return resolveAdapter(site).detailContent(site, vodId, spiderContext)
}

export async function spiderPlay(
  site: Site | undefined,
  playUrl: string,
  flag?: string
): Promise<NetdiskPlayResolved> {
  if (site && isSpiderSite(site)) {
    return resolveAdapter(site).playerContent(site, playUrl, flag)
  }
  if (playUrl.startsWith('netdisk://')) {
    return resolveNetdiskPlay(playUrl)
  }
  throw new Error('缺少网盘蜘蛛站点上下文')
}

export async function spiderTest(site: Site): Promise<TestResult> {
  const start = Date.now()
  try {
    const home = await spiderHome(site)
    const active = getActiveSiteDomain(site)
    const host = active ? new URL(active).host : ''
    const ms = Date.now() - start
    if (!home.list.length && !home.classes.length) {
      return { ok: false, ms, message: `页面可访问(${host})，但未解析出片单或分类` }
    }
    return {
      ok: true,
      ms,
      message: `正常(${host}) · ${home.list.length} 条片单 / ${home.classes.length} 个分类`,
      sample: home.list[0]?.vod_name
    }
  } catch (err) {
    return { ok: false, ms: Date.now() - start, message: (err as Error).message }
  }
}
