import { flushSync } from 'react-dom'
import { create } from 'zustand'
import { sortLinesByQuality } from '@/utils/media'
import type {
  AppInfo,
  AppSettings,
  CategoryBucket,
  CategoryPage,
  ConfigSource,
  FavoriteItem,
  HistoryGroup,
  HistoryItem,
  HomeSection,
  ThemeMode,
  LiveResult,
  Site,
  SiteSearchResult,
  Vod,
  VodDetail
} from '@shared/types'
import { normalizeName, scoreCandidate } from '@/utils/normalize'

export interface Toast {
  id: number
  kind: 'info' | 'success' | 'warn' | 'danger'
  text: string
}

/** 收藏与历史都以 `${siteKey}::${vodId}` 为主键：同一部片换源后剧集地址不同，进度不能通用 */
export const libraryKey = (siteKey: string, vodId: string): string => `${siteKey}::${vodId}`

/** 上一次已经提示过的直播源失败签名，用来避免每次进直播页都重复弹同一条警告 */
let lastLiveWarn = ''

export type FavoriteInput = Omit<FavoriteItem, 'addedAt'>
export type HistoryInput = Omit<HistoryItem, 'updatedAt'>

/** 把一条影片记录转成收藏项，省得每个页面各写一遍字段映射 */
export function toFavoriteInput(
  vod: Pick<Vod, 'siteKey' | 'siteName' | 'vod_id' | 'vod_name' | 'vod_pic' | 'vod_remarks' | 'vod_score'>
): FavoriteInput {
  return {
    siteKey: vod.siteKey,
    siteName: vod.siteName,
    vodId: String(vod.vod_id),
    name: vod.vod_name,
    pic: vod.vod_pic,
    remarks: vod.vod_remarks,
    score: vod.vod_score
  }
}

/** 一次聚合搜索的完整状态；离开页面再回来时结果还在 */
export interface SearchSession {
  wd: string
  running: boolean
  total: number
  done: number
  results: SiteSearchResult[]
  /** 参与搜索的站点 key，用于筛选 chips */
  scope: string[]
  error?: string
}

/** 聚合视图里的一条：同名影片可能来自多个站点 */
export interface MergedVod extends Vod {
  /** 拥有这部影片的全部站点 key（第一个是代表） */
  allSiteKeys: string[]
  /** 除了代表之外，其它可切换的站点 */
  alternatives: Vod[]
}

/**
 * 搜索的批次号。React 的 StrictMode 会把副作用跑两遍，界面上的「清空再搜」
 * 也可能连发两次；旧的一批必须彻底闭嘴，否则它晚一步返回的空结果会把新一批
 * 的真实结果盖掉。
 */
let searchRunId = 0

const emptySearch = (): SearchSession => ({
  wd: '',
  running: false,
  total: 0,
  done: 0,
  results: [],
  scope: []
})

/** 分类浏览的一次会话（大类 + 子分类 + 已经翻到第几页 + 累积的结果） */
export interface BrowseSession {
  bucket: string
  /** 选中的子分类名，空串表示「全部」 */
  sub: string
  page: number
  pageCount: number
  /** 正在加载第一页 */
  running: boolean
  /** 正在追加下一页 */
  loadingMore: boolean
  results: SiteSearchResult[]
  error?: string
}

const emptyBrowse = (): BrowseSession => ({
  bucket: '',
  sub: '',
  page: 0,
  pageCount: 0,
  running: false,
  loadingMore: false,
  results: []
})

/**
 * 站点集合一变（同步订阅 / 启停站点），分类目录和当前浏览结果就作废。
 * 主进程那份 classCache 是按站点 key 存的，换源后 key 不同会自然失效；
 * 但渲染进程这份 categories 是个数组，不清掉的话 Search.tsx 里
 * `if (categories.length || categoriesLoading) return` 那道守卫
 * 会让目录一直停在上一套分类上 —— 表现就是「子分类只剩几个」。
 */
const SEARCH_HISTORY_KEY = 'tvbox_search_history'
const MAX_SEARCH_HISTORY = 15

function readSearchHistory(): string[] {
  try {
    const raw = localStorage.getItem(SEARCH_HISTORY_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_SEARCH_HISTORY) : []
  } catch {
    return []
  }
}

function writeSearchHistory(list: string[]): void {
  try {
    localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(list))
  } catch {
    /* 忽略存储受限 */
  }
}

/**
 * 启动期逐项降级的安全包装：调用失败时返回兜底值，并把错误收集到 errors 列表，
 * 不让单个通道（配置损坏/网络异常）的失败拖垮整个启动门控。
 */
async function safe<T>(
  fn: () => Promise<T>,
  fallbackValue: T,
  sink: { errors: string[] }
): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err)
    sink.errors.push(msg)
    console.error('[boot] 配置加载失败：', msg)
    return fallbackValue
  }
}

const staleCatalog = () => ({
  categories: [],
  categoriesLoading: false,
  categoriesLoaded: false,
  browse: emptyBrowse(),
  /** 换了配置源 / 改了启用开关，首页内容位也得重拉（主进程那边缓存也清了） */
  home: [] as HomeSection[],
  homeLoaded: false
})

/** 同 searchRunId：连点两个分类时，先发起的那一批要闭嘴 */
let browseRunId = 0

/**
 * 后台预取的下一页。
 *
 * 实测首屏 5 个站点并发拉一页要 3~4 秒；等用户滚到底才发请求就是干等 3 秒。
 * 所以首屏一画完就把下一页悄悄拉好，滚到那里直接用现成的。
 * key 里带上 bucket/sub/page，换分类或换子分类就对不上，自然作废。
 */
let browsePrefetch: { key: string; promise: Promise<CategoryPage> } | null = null

function prefetchKey(bucket: string, sub: string, page: number): string {
  return `${bucket}::${sub}::${page}`
}

/** 悄悄拉下一页。已经到底、或者同一页已经在飞，就什么都不做 */
function startBrowsePrefetch(bucket: string, sub: string, page: number, pageCount: number): void {
  if (!bucket || page < 1 || page > pageCount) return
  const key = prefetchKey(bucket, sub, page)
  if (browsePrefetch?.key === key) return
  const promise = window.api.category.browse(bucket, sub, page)
  // 预取失败不弹提示：用户还没滚到那儿，真翻页时会再走一次正常流程并如实报错
  promise.catch(() => undefined)
  browsePrefetch = { key, promise }
}

/** 取走预取好的那一页；没有或对不上就返回 null，调用方自己发请求 */
function takeBrowsePrefetch(
  bucket: string,
  sub: string,
  page: number
): Promise<CategoryPage> | null {
  if (browsePrefetch?.key !== prefetchKey(bucket, sub, page)) return null
  const promise = browsePrefetch.promise
  browsePrefetch = null
  return promise
}

export function detailKey(siteKey: string, vodId: string): string {
  return `${siteKey}::${vodId}`
}

/**
 * 片名与关键词的贴合度，越小越靠前。
 * 只按「有几个源」排会把《庆余年之帝王业》排到《庆余年第一季》前面，
 * 所以要先用关键词贴合度兜住相关性，再让源多的胜出。
 */
function matchRank(name: string, keyword: string): number {
  const n = normalizeName(name)
  const k = normalizeName(keyword)
  if (!k) return 3
  if (n === k) return 0
  if (n.startsWith(k)) return 1
  if (n.includes(k)) return 2
  return 3
}

/**
 * 同一个站点可能对同一部影片返回好几条（国语版 / 粤语版 / 重复收录），
 * 这里每个站点只留一条：先看信息全不全，再优先用最干净的那个片名，
 * 免得卡片上顶着「庆余年第二季粤语」这种带了后缀的标题。
 */
function collapseBySite(list: Vod[]): Vod[] {
  const sorted = [...list].sort((a, b) => {
    const sa = scoreCandidate(a)
    const sb = scoreCandidate(b)
    if (sa !== sb) return sb - sa
    return (a.vod_name ?? '').length - (b.vod_name ?? '').length
  })
  const seen = new Set<string>()
  const out: Vod[] = []
  for (const vod of sorted) {
    if (seen.has(vod.siteKey)) continue
    seen.add(vod.siteKey)
    out.push(vod)
  }
  return out
}

/**
 * 把各站点的结果按归一化片名合并成「一部影片一条」。
 *
 * 代表条目取信息最全的那条（有海报 > 有备注 > 有评分），所以合并后的卡片
 * 不会因为先到的站点没给海报就变成灰块。
 */
export function mergeResults(
  results: SiteSearchResult[],
  options: {
    keyword?: string
    /**
     * 上一轮已经上屏的顺序（归一化片名 → 名次），只有分类浏览翻页时会传。
     * 传了就把老卡片原样排在前面、新一页的追在后面。
     */
    previousOrder?: Map<string, number>
  } = {}
): { merged: MergedVod[]; hidden: number } {
  const { keyword = '' } = options
  const groups = new Map<string, Vod[]>()
  const hidden = 0

  for (const result of results) {
    for (const vod of result.list) {
      const name = (vod.vod_name ?? '').trim()
      if (!name) continue
      const key = normalizeName(name)
      if (!key) continue
      const bucket = groups.get(key)
      if (!bucket) groups.set(key, [vod])
      else bucket.push(vod)
    }
  }

  const merged: MergedVod[] = []
  for (const bucket of groups.values()) {
    const bySite = collapseBySite(bucket)
    const [best, ...rest] = bySite
    merged.push({ ...best, allSiteKeys: bySite.map((v) => v.siteKey), alternatives: rest })
  }

  merged.sort((a, b) => {
    const ra = matchRank(a.vod_name, keyword)
    const rb = matchRank(b.vod_name, keyword)
    if (ra !== rb) return ra - rb
    if (a.allSiteKeys.length !== b.allSiteKeys.length) {
      return b.allSiteKeys.length - a.allSiteKeys.length
    }
    const sa = scoreCandidate(a)
    const sb = scoreCandidate(b)
    if (sa !== sb) return sb - sa
    return a.vod_name.localeCompare(b.vod_name, 'zh-CN')
  })

  // 翻页时保住已经上屏的顺序。
  //
  // 上面那个排序的第一关键字是「有几个源」，而新一页里和第一页同名的条目会并进
  // 已有的组、把它的源数抬高，于是那一组整块跳到最前面 —— 实测加载第 2 页时
  // 开头从「法医秦明之龙番往事 / 黑岛监狱 / 兰香如故」变成「惩罚者2026 /
  // 蜂鸟行动 / 热血部落」，看起来就是「一加载下一页全部刷新」。
  //
  // 所以翻页时分成两拨：上一轮已经在屏幕上的按原名次排前面，新出来的按自己
  // 的名次追在后面。搜索不传 previousOrder（那边本来就希望好结果往上浮）。
  const previous = options.previousOrder
  if (previous?.size) {
    const known: MergedVod[] = []
    const fresh: MergedVod[] = []
    for (const v of merged) {
      const k = normalizeName(v.vod_name)
      if (previous.has(k)) known.push(v)
      else fresh.push(v)
    }
    known.sort(
      (a, b) =>
        (previous.get(normalizeName(a.vod_name)) ?? 0) -
        (previous.get(normalizeName(b.vod_name)) ?? 0)
    )
    merged.length = 0
    merged.push(...known, ...fresh)
  }

  return { merged, hidden }
}

interface AppState {
  ready: boolean
  info: AppInfo | null
  settings: AppSettings | null
  sources: ConfigSource[]
  sites: Site[]
  /** 正在同步中的配置源 id */
  syncing: Record<string, boolean>
  toasts: Toast[]

  search: SearchSession
  /** 最近搜索关键词（持久化到 localStorage） */
  searchHistory: string[]
  /** 详情缓存，key 由 detailKey() 生成 */
  details: Record<string, VodDetail>

  /** 分类目录（各站点分类归并后的大类） */
  categories: CategoryBucket[]
  categoriesLoading: boolean
  /** 本轮配置下是否已经尝试过加载分类目录（空目录/失败时防止无限重试） */
  categoriesLoaded: boolean
  browse: BrowseSession

  /** 电视直播：所有配置源里的频道合并后的结果 */
  live: LiveResult | null
  liveLoading: boolean

  /** 收藏与观看历史（历史已按片名合并成「一部剧一条」） */
  favorites: FavoriteItem[]
  history: HistoryGroup[]

  /** 首页内容位（一行一个源 / 一个分类） */
  home: HomeSection[]
  homeLoading: boolean
  /** 这一轮启动有没有拉过首页内容位（Home.tsx 用它决定要不要自动触发） */
  homeLoaded: boolean

  init: () => Promise<void>
  refreshSources: () => Promise<void>
  refreshSites: () => Promise<void>
  refreshAll: () => Promise<void>
  syncSource: (id: string) => Promise<void>
  syncAll: () => Promise<void>
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>
  setSiteEnabled: (key: string, enabled: boolean) => Promise<void>
  setSitesEnabled: (keys: string[], enabled: boolean) => Promise<void>
  runSearch: (wd: string, sites?: string[]) => Promise<void>
  clearSearch: () => void
  removeSearchHistory: (wd: string) => void
  clearSearchHistory: () => void
  loadDetail: (siteKey: string, vodId: string) => Promise<VodDetail>
  loadCategories: () => Promise<void>
  browseCategory: (bucket: string, sub?: string) => Promise<void>
  browseMore: () => Promise<void>
  clearBrowse: () => void
  loadLive: (force?: boolean) => Promise<void>
  loadLibrary: () => Promise<void>
  toggleFavorite: (vod: FavoriteInput) => Promise<void>
  removeFavorite: (key: string) => Promise<void>
  clearFavorites: () => Promise<void>
  recordHistory: (entry: HistoryInput) => Promise<void>
  /** key 是 HistoryGroup.key（归一化片名），删掉这部片在所有源上的记录 */
  removeHistory: (key: string) => Promise<void>
  clearHistory: () => Promise<void>
  /** 拉首页内容位；force=true 时连主进程的 10 分钟缓存一起绕过 */
  loadHome: (force?: boolean) => Promise<void>
  notify: (text: string, kind?: Toast['kind'], duration?: number) => number
  dismiss: (id: number) => void
}

const MAX_DETAIL_CACHE = 80

let toastSeq = 0
let sourceRefreshSeq = 0
let siteRefreshSeq = 0

export const useApp = create<AppState>((set, get) => ({
  ready: false,
  info: null,
  settings: null,
  sources: [],
  sites: [],
  syncing: {},
  toasts: [],

  search: emptySearch(),
  searchHistory: typeof window !== 'undefined' ? readSearchHistory() : [],
  details: {},

  categories: [],
  categoriesLoading: false,
  categoriesLoaded: false,
  browse: emptyBrowse(),

  live: null,
  liveLoading: false,

  favorites: [],
  history: [],

  home: [],
  homeLoading: false,
  homeLoaded: false,

  async init() {
    // 并发逐项降级：单项失败只影响它自己，其余照常进，整体仍标记 ready
    const fallback = { errors: [] as string[] }
    const [info, settings, sources, sites, library] = await Promise.all([
      safe(() => window.api.info(), null, fallback),
      safe(() => window.api.settings.get(), null, fallback),
      safe(() => window.api.sources.list(), [], fallback),
      safe(() => window.api.sites.list(), [], fallback),
      safe(() => window.api.library.get(), { favorites: [], history: [] }, fallback)
    ])

    set({
      info,
      settings,
      sources,
      sites,
      favorites: library.favorites,
      history: library.history,
      ready: true
    })

    // 有真实配置设置才应用主题；缺省用系统主题
    if (settings) applyTheme(settings)

    // 启动阶段收集到的错误，弹一条汇总提示（不阻断进入主界面）
    if (fallback.errors.length) {
      const raw = fallback.errors[0] ?? ''
      get().notify(`部分配置加载失败：${raw}`, 'warn', 8000)
    }
  },

  async refreshSources() {
    const seq = ++sourceRefreshSeq
    const sources = await window.api.sources.list()
    if (seq === sourceRefreshSeq) set({ sources })
  },

  async refreshSites() {
    const seq = ++siteRefreshSeq
    const sites = await window.api.sites.list()
    if (seq === siteRefreshSeq) set({ sites, ...staleCatalog() })
  },

  async refreshAll() {
    await Promise.all([get().refreshSources(), get().refreshSites()])
  },

  async syncSource(id) {
    if (get().syncing[id]) return
    set((s) => ({ syncing: { ...s.syncing, [id]: true } }))
    try {
      const updated = await window.api.sources.sync(id)
      if (!updated) return
      await get().refreshAll()
      if (updated.error) get().notify(`「${updated.name}」同步失败：${updated.error}`, 'danger')
      else get().notify(`「${updated.name}」同步完成，${updated.siteCount} 个站点`, 'success')
    } catch (err) {
      get().notify((err as Error).message, 'danger')
    } finally {
      set((s) => {
        const next = { ...s.syncing }
        delete next[id]
        return { syncing: next }
      })
    }
  },

  async syncAll() {
    if (Object.keys(get().syncing).length) return
    const ids = get().sources.filter((s) => s.enabled).map((s) => s.id)
    if (!ids.length) {
      get().notify('没有已启用的配置源', 'warn')
      return
    }
    set({ syncing: Object.fromEntries(ids.map((id) => [id, true])) })
    try {
      const results = await window.api.sources.syncAll()
      if (!results.length) return
      await get().refreshAll()
      const failed = results.filter((r) => r.error)
      if (failed.length) get().notify(`${results.length - failed.length} 个成功，${failed.length} 个失败`, 'warn')
      else get().notify(`已同步 ${results.length} 个配置源`, 'success')
    } catch (err) {
      get().notify((err as Error).message, 'danger')
    } finally {
      set((s) => {
        const next = { ...s.syncing }
        for (const id of ids) delete next[id]
        return { syncing: next }
      })
    }
  },

  async updateSettings(patch) {
    // 本地乐观更新：先把 patch 合进内存并立即应用主题，避免后端写盘慢/失败时界面无反应。
    const prev = get().settings
    const optimistic = { ...(prev ?? ({} as AppSettings)), ...patch } as AppSettings
    set({ settings: optimistic })
    applyTheme(optimistic)
    try {
      const settings = await window.api.settings.set(patch)
      set({ settings })
      applyTheme(settings)
    } catch (err) {
      // 持久化失败也要让用户知道，而不是静默无响应
      console.error('[updateSettings] 保存设置失败：', err)
      get().notify(`设置保存失败：${(err as Error).message}`, 'danger')
    }
  },

  async setSiteEnabled(key, enabled) {
    await window.api.sites.setEnabled(key, enabled)
    set((s) => ({
      sites: s.sites.map((x) => (x.key === key ? { ...x, enabled } : x)),
      ...staleCatalog()
    }))
  },

  async setSitesEnabled(keys, enabled) {
    await window.api.sites.setAllEnabled(keys, enabled)
    const set0 = new Set(keys)
    set((s) => ({
      sites: s.sites.map((x) => (set0.has(x.key) ? { ...x, enabled } : x)),
      ...staleCatalog()
    }))
  },

  async runSearch(wd, sites) {
    const keyword = (wd ?? '').trim()
    if (!keyword) return

    const nextHistory = [keyword, ...get().searchHistory.filter((x) => x !== keyword)].slice(0, MAX_SEARCH_HISTORY)
    writeSearchHistory(nextHistory)
    set({ searchHistory: nextHistory })

    const runId = ++searchRunId
    // 先把上一次搜索停掉，否则它还会继续往结果里塞数据
    await window.api.search.cancel()
    // cancel() 是异步的，这期间可能又发起了新的一批，那这一批就该直接放弃
    if (runId !== searchRunId) return
    set({
      search: { wd: keyword, running: true, total: 0, done: 0, results: [], scope: sites ?? [] }
    })

    const off = window.api.search.onProgress((p) => {
      if (runId !== searchRunId) return
      set((s) => {
        if (s.search.wd !== p.wd) return {}
        const results = s.search.results.filter((r) => r.siteKey !== p.result.siteKey)
        results.push(p.result)
        return { search: { ...s.search, done: p.done, total: p.total, results } }
      })
    })

    try {
      const res = await window.api.search.run(keyword, sites?.length ? { sites } : undefined)
      if (runId !== searchRunId) return
      set((s) =>
        s.search.wd === keyword
          ? {
              search: {
                ...s.search,
                running: false,
                total: res.total,
                done: res.results.length,
                results: res.results
              }
            }
          : {}
      )
    } catch (err) {
      if (runId !== searchRunId) return
      set((s) => ({ search: { ...s.search, running: false, error: (err as Error).message } }))
      get().notify(`搜索失败：${(err as Error).message}`, 'danger')
    } finally {
      off()
    }
  },

  clearSearch() {
    // 让还在路上的那一批结果作废
    searchRunId++
    set({ search: emptySearch() })
  },

  removeSearchHistory(wd) {
    const next = get().searchHistory.filter((x) => x !== wd)
    writeSearchHistory(next)
    set({ searchHistory: next })
  },

  clearSearchHistory() {
    writeSearchHistory([])
    set({ searchHistory: [] })
  },

  async loadDetail(siteKey, vodId) {
    const key = detailKey(siteKey, vodId)
    const cached = get().details[key]
    if (cached) return cached
    const raw = await window.api.detail.get(siteKey, vodId)
    const detail = { ...raw, lines: sortLinesByQuality(raw.lines) }
    set((s) => {
      const next = { ...s.details, [key]: detail }
      // 限制详情缓存条目，避免长时间浏览导致内存持续增长（FIFO 淘汰最旧条目）
      const keys = Object.keys(next)
      if (keys.length > MAX_DETAIL_CACHE) {
        for (const old of keys.slice(0, keys.length - MAX_DETAIL_CACHE)) delete next[old]
      }
      return { details: next }
    })
    return detail
  },

  async loadCategories() {
    if (get().categoriesLoading) return
    set({ categoriesLoading: true })
    try {
      const categories = await window.api.category.list()
      set({ categories, categoriesLoading: false, categoriesLoaded: true })
    } catch (err) {
      set({ categoriesLoading: false, categoriesLoaded: true })
      get().notify(`读取分类目录失败：${(err as Error).message}`, 'danger')
    }
  },

  async browseCategory(bucket, sub = '') {
    const runId = ++browseRunId
    // 换分类就把手上那份预取作废
    browsePrefetch = null
    set({ browse: { ...emptyBrowse(), bucket, sub, running: true } })
    try {
      const page = await window.api.category.browse(bucket, sub, 1)
      if (runId !== browseRunId) return
      set((s) => ({
        browse: {
          ...s.browse,
          running: false,
          sub,
          page: page.page,
          pageCount: page.pageCount,
          results: page.results
        }
      }))
      // 首屏已经上屏了，趁用户看第一页的时候把下一页拉好
      startBrowsePrefetch(bucket, sub, page.page + 1, page.pageCount)
    } catch (err) {
      if (runId !== browseRunId) return
      set((s) => ({ browse: { ...s.browse, running: false, error: (err as Error).message } }))
      get().notify(`加载「${bucket}」失败：${(err as Error).message}`, 'danger')
    }
  },

  async browseMore() {
    const current = get().browse
    if (!current.bucket || current.running || current.loadingMore) return
    if (current.page >= current.pageCount) return
    const runId = browseRunId
    const next = current.page + 1
    // 进入新一页前先清掉上一次的失败标记，否则界面上的「重试」会一直是错误态
    set((s) => ({ browse: { ...s.browse, loadingMore: true, error: undefined } }))
    try {
      // 首屏之后我们已经在后台把这一页拉好了，直接取现成的；没取到才自己发请求
      const page =
        takeBrowsePrefetch(current.bucket, current.sub, next) ??
        window.api.category.browse(current.bucket, current.sub, next)
      const resolved = await page
      if (runId !== browseRunId) return
      set((s) => {
        // 同一个站点在新的页码上返回整批重复内容时（有些站点翻页是假的），
        // 用 siteKey + vod_id 去重，免得界面上出现两遍同样的卡片。
        // 注意是「把新一页接到旧列表后面」，不是用新一页整个替换掉——
        // 替换的话页面上永远只有最后一页那几条。
        const seen = new Set(
          s.browse.results.flatMap((r) => r.list.map((v) => `${r.siteKey}::${v.vod_id}`))
        )
        const byKey = new Map(s.browse.results.map((r) => [r.siteKey, r]))
        for (const r of resolved.results) {
          const fresh = r.list.filter((v) => !seen.has(`${r.siteKey}::${v.vod_id}`))
          const prev = byKey.get(r.siteKey)
          byKey.set(r.siteKey, { ...r, list: prev ? [...prev.list, ...fresh] : fresh })
        }
        return {
          browse: {
            ...s.browse,
            loadingMore: false,
            page: resolved.page,
            pageCount: Math.max(s.browse.pageCount, resolved.pageCount),
            results: [...byKey.values()]
          }
        }
      })
      // 接着把下下页也拉好，这样一路往下滚都是一次到位
      startBrowsePrefetch(
        current.bucket,
        current.sub,
        resolved.page + 1,
        Math.max(current.pageCount, resolved.pageCount)
      )
    } catch (err) {
      if (runId !== browseRunId) return
      const message = (err as Error).message
      // 页码不前进，所以自动加载必须靠 error 停下来：否则哨兵一直在视口里就会
      // 无限重试同一页，把站点打爆、界面也一直转圈。
      set((s) => ({ browse: { ...s.browse, loadingMore: false, error: message } }))
      get().notify(`加载下一页失败：${message}`, 'danger')
    }
  },

  clearBrowse() {
    browseRunId++
    browsePrefetch = null
    set({ browse: emptyBrowse() })
  },

  async loadLive(force = false) {
    if (get().liveLoading) return
    // 这里刻意不拿内存里的 live 当缓存直接返回：主进程那份缓存会在配置源变动时
    // 作废，渲染进程这份不会。之前写成 `if (!force && get().live) return`，
    // 结果同步完新订阅再进电视直播，看到的还是上一个源的分组，只有重启才好。
    // 现在每次进页面都问一次主进程，它缓存还新鲜时就是一个来回的 IPC，很便宜。
    set({ liveLoading: true })
    try {
      const live = await window.api.live.load(force)
      set({ live, liveLoading: false })
      const bad = live.sources.filter((s) => s.error)
      const sig = bad.map((s) => `${s.name}:${s.error}`).join('|')
      if (bad.length) {
        // 同一个错误只说一次，否则每次进直播页都弹一遍
        if (sig !== lastLiveWarn) {
          lastLiveWarn = sig
          get().notify(`${bad.length} 个直播源没拉到频道：${bad[0].error}`, 'warn')
        }
      } else {
        lastLiveWarn = ''
      }
    } catch (err) {
      set({ liveLoading: false })
      get().notify(`读取直播源失败：${(err as Error).message}`, 'danger')
    }
  },

  async loadLibrary() {
    const { favorites, history } = await window.api.library.get()
    set({ favorites, history })
  },

  async toggleFavorite(vod) {
    const { favorited } = await window.api.library.toggleFavorite(vod)
    await get().loadLibrary()
    get().notify(favorited ? `已收藏「${vod.name}」` : `已取消收藏「${vod.name}」`, 'success')
  },

  async removeFavorite(key) {
    await window.api.library.removeFavorite(key)
    await get().loadLibrary()
  },

  async clearFavorites() {
    await window.api.library.clearFavorites()
    await get().loadLibrary()
    get().notify('收藏已清空', 'success')
  },

  async recordHistory(entry) {
    await window.api.library.record(entry)
    await get().loadLibrary()
  },

  async removeHistory(key) {
    await window.api.library.removeHistory(key)
    await get().loadLibrary()
  },

  async clearHistory() {
    await window.api.library.clearHistory()
    await get().loadLibrary()
    get().notify('观看历史已清空', 'success')
  },

  async loadHome(force = false) {
    if (get().homeLoading) return
    set({ homeLoading: true })
    try {
      const home = await window.api.home.sections(force)
      set({ home, homeLoading: false, homeLoaded: true })
      if (force && home.length) get().notify(`内容位已刷新（${home.length} 行）`, 'success')
    } catch (err) {
      set({ homeLoading: false, homeLoaded: true })
      get().notify(`首页内容位拉取失败：${(err as Error).message}`, 'danger')
    }
  },

  notify(text, kind = 'info', duration = kind === 'danger' ? 6000 : 3000) {
    const id = ++toastSeq
    set((s) => ({ toasts: [...s.toasts, { id, kind, text }] }))
    setTimeout(() => get().dismiss(id), duration)
    return id
  },

  dismiss(id) {
    set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))
  }
}))

const darkQuery = typeof window !== 'undefined' ? window.matchMedia('(prefers-color-scheme: dark)') : null

if (darkQuery) {
  darkQuery.addEventListener('change', () => {
    const cur = useApp.getState().settings
    if (cur && (cur.theme ?? 'system') === 'system') applyTheme(cur)
  })
}

function resolveThemeMode(mode: ThemeMode = 'system'): 'light' | 'dark' {
  return mode === 'system' ? (darkQuery?.matches ? 'dark' : 'light') : mode
}

/** 切换外观主题并在点击位置播放圆形水波扩散过渡 */
export function switchThemeWithRipple(
  mode: ThemeMode,
  event?: { clientX: number; clientY: number; currentTarget?: HTMLElement | null }
): void {
  const { settings, updateSettings } = useApp.getState()
  const prevResolved = resolveThemeMode(settings?.theme)
  const nextResolved = resolveThemeMode(mode)
  const reduceMotion =
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => { ready: Promise<void>; finished: Promise<void> }
  }
  if (!doc.startViewTransition || reduceMotion || prevResolved === nextResolved) {
    void updateSettings({ theme: mode })
    return
  }

  let x = window.innerWidth / 2
  let y = window.innerHeight / 2
  if (event && (event.clientX > 0 || event.clientY > 0)) {
    x = event.clientX
    y = event.clientY
  } else if (event?.currentTarget) {
    const rect = event.currentTarget.getBoundingClientRect()
    x = rect.left + rect.width / 2
    y = rect.top + rect.height / 2
  }
  const endRadius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y))

  const root = document.documentElement
  // 截帧与扩散期间禁用子元素自带的 160ms CSS 渐变，避免截到半过渡灰帧或扩完再二次闪烁
  root.classList.add('theme-transitioning')

  const transition = doc.startViewTransition(() => {
    flushSync(() => {
      if (settings) {
        const optimistic = { ...settings, theme: mode }
        useApp.setState({ settings: optimistic })
        applyTheme(optimistic)
      }
    })
  })

  void transition.ready.then(() => {
    root.animate(
      {
        clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${endRadius}px at ${x}px ${y}px)`]
      },
      {
        duration: 460,
        easing: 'cubic-bezier(0.25, 1, 0.5, 1)',
        pseudoElement: '::view-transition-new(root)'
      }
    )
  })

  // 动画彻底结束后再恢复 CSS 渐变并发起主进程 IPC 持久化（同步原生标题栏/落盘）
  void transition.finished.finally(() => {
    root.classList.remove('theme-transitioning')
    void useApp.getState().updateSettings({ theme: mode })
  })
}

/** 把设置里的主题、强调色与密度写到根节点，CSS 变量驱动全局 */
function applyTheme(settings: AppSettings): void {
  const root = document.documentElement
  const resolved = resolveThemeMode(settings.theme)
  root.dataset.theme = resolved
  window.api.window.syncTheme(resolved)
  if (settings.accent) {
    root.style.setProperty('--accent', settings.accent)
    root.style.setProperty('--accent-hover', shade(settings.accent, resolved === 'dark' ? 10 : -12))
    const rgb = hexToRgb(settings.accent)
    if (rgb) {
      root.style.setProperty('--accent-soft', `rgba(${rgb}, ${resolved === 'dark' ? 0.18 : 0.1})`)
      root.style.setProperty('--accent-border', `rgba(${rgb}, ${resolved === 'dark' ? 0.38 : 0.28})`)
    }
  }
  root.dataset.density = settings.density
}

function hexToRgb(hex: string): string | null {
  const m = /^#?([\da-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const num = parseInt(m[1], 16)
  return `${(num >> 16) & 0xff}, ${(num >> 8) & 0xff}, ${num & 0xff}`
}

/** 简单调暗/调亮 hex 颜色 */
function shade(hex: string, percent: number): string {
  const m = /^#?([\da-f]{6})$/i.exec(hex.trim())
  if (!m) return hex
  const num = parseInt(m[1], 16)
  const clamp = (v: number): number => Math.max(0, Math.min(255, v))
  const amt = Math.round(2.55 * percent)
  const r = clamp(((num >> 16) & 0xff) + amt)
  const g = clamp(((num >> 8) & 0xff) + amt)
  const b = clamp((num & 0xff) + amt)
  return `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`
}
