/**
 * Tauri 版渲染层桥。
 *
 * 原 Electron 项目通过 preload 暴露 `window.api`，与主进程用 ipcRenderer 通信；
 * 迁移到 Tauri v2 后，这里用 `@tauri-apps/api/core` 的 `invoke` / `listen`
 * 实现与原 preload 同形的 `window.api`，通道名一一对应 src/shared/ipc.ts。
 *
 * 桥接约定：
 * - 所有业务命令统一走 Rust 命令 `passthrough(channel, args)`，
 *   Rust 在 Tauri 单进程内直接分发到对应业务服务；
 * - 窗口/外部链接/应用信息/搜索进度流走 Rust 直接实现的命令。
 */
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { IPC } from '@shared/ipc'
import type {
  AppInfo,
  AppSettings,
  AppUpdateResult,
  AvailableAppUpdate,
  CategoryBucket,
  CategoryPage,
  ConfigSource,
  DanmakuAnimeOption,
  DanmakuLoadResult,
  DanmakuSource,
  FavoriteItem,
  HistoryItem,
  HomeSection,
  LibrarySnapshot,
  LiveResult,
  LiveResolved,
  LiveHealth,
  PlayerInfo,
  ParseResult,
  SearchOptions,
  SearchProgress,
  SearchResponse,
  Site,
  TestResult,
  VodDetail
} from '@shared/types'

/** 统一转发到 Rust passthrough 命令（带超时保护，避免慢请求无限挂起） */
function call<T>(channel: string, args: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
  const invokePromise = invoke<T>('passthrough', { channel, args })
  if (timeoutMs <= 0) return invokePromise
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`调用超时（${timeoutMs}ms）：${channel}。上游响应可能过慢`)),
      timeoutMs
    )
  })
  return Promise.race([invokePromise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

const api = {
  info: (): Promise<AppInfo> => invoke<AppInfo>(IPC.appInfo),
  checkForUpdate: (): Promise<AppUpdateResult> => call(IPC.appCheckUpdate),
  startupUpdate: (): Promise<AvailableAppUpdate | null> => call(IPC.appStartupUpdate),
  dismissStartupUpdate: (): Promise<void> => call(IPC.appDismissStartupUpdate),
  openExternal: (url: string): Promise<void> => invoke(IPC.openExternal, { url }),

  window: {
    getAlwaysOnTop: (): Promise<boolean> => invoke<boolean>(IPC.windowGetAlwaysOnTop),
    setAlwaysOnTop: (flag: boolean): Promise<boolean> =>
      invoke<boolean>(IPC.windowSetAlwaysOnTop, { flag }),
    syncTheme: (resolved: 'light' | 'dark'): Promise<void> =>
      invoke(IPC.windowSyncTheme, { resolved })
  },

  settings: {
    get: (): Promise<AppSettings> => call(IPC.settingsGet),
    set: (patch: Partial<AppSettings>): Promise<AppSettings> =>
      call(IPC.settingsSet, { patch })
  },

  sources: {
    list: (): Promise<ConfigSource[]> => call(IPC.sourcesList),
    add: (input: { name?: string; url: string; kind?: 'url' | 'file' }): Promise<ConfigSource> =>
      call(IPC.sourcesAdd, { input }),
    update: (
      id: string,
      patch: Partial<Pick<ConfigSource, 'name' | 'url' | 'enabled'>>
    ): Promise<ConfigSource> => call(IPC.sourcesUpdate, { id, patch }),
    remove: (id: string): Promise<void> => call(IPC.sourcesRemove, { id }),
    sync: (id: string): Promise<ConfigSource | null> => call(IPC.sourcesSync, { id }),
    syncAll: (): Promise<ConfigSource[]> => call(IPC.sourcesSyncAll),
    // 选择本地配置文件：直接调 Tauri dialog 插件（原生对话框）
    pickFile: async (): Promise<string | null> => {
      try {
        const { open } = await import('@tauri-apps/plugin-dialog')
        const selected = await open({
          multiple: false,
          filters: [{ name: '配置文件', extensions: ['json', 'txt'] }]
        })
        return typeof selected === 'string' ? selected : null
      } catch (err) {
        console.error('[pickFile] 打开文件对话框失败：', err)
        return null
      }
    }
  },

  sites: {
    list: (): Promise<Site[]> => call(IPC.sitesList),
    setEnabled: (key: string, enabled: boolean): Promise<void> =>
      call(IPC.sitesSetEnabled, { key, enabled }),
    setAllEnabled: (keys: string[], enabled: boolean): Promise<void> =>
      call(IPC.sitesSetAllEnabled, { keys, enabled }),
    test: (key: string): Promise<TestResult> => call(IPC.sitesTest, { key })
  },

  search: {
    /** 走 Rust 流式通道，边搜边发 search:progress 事件 */
    run: (wd: string, options?: SearchOptions): Promise<SearchResponse> =>
      invoke<SearchResponse>(IPC.searchRunStream, { wd, options }),
    cancel: (): Promise<void> => call(IPC.searchCancel),
    /** 订阅进度事件，返回取消订阅的函数 */
    onProgress: (cb: (progress: SearchProgress) => void): (() => void) => {
      let unlisten: UnlistenFn | undefined
      let canceled = false
      void listen<SearchProgress>(IPC.searchProgress, (e) => cb(e.payload)).then((u) => {
        if (canceled) void u()
        else unlisten = u
      })
      return () => {
        canceled = true
        void unlisten?.()
      }
    }
  },

  detail: {
    get: (siteKey: string, vodId: string): Promise<VodDetail> =>
      call(IPC.detailGet, { siteKey, vodId })
  },

  category: {
    list: (): Promise<CategoryBucket[]> => call(IPC.categoryList),
    browse: (bucket: string, sub = '', page = 1): Promise<CategoryPage> =>
      call(IPC.categoryBrowse, { bucket, sub, page })
  },

  home: {
    /** 首页内容位。force=true 时忽略 10 分钟缓存重新拉 */
    sections: (force = false): Promise<HomeSection[]> => call(IPC.homeSections, { force })
  },

  live: {
    load: (force = false): Promise<LiveResult> => call(IPC.liveLoad, { force }),
    resolve: (url: string): Promise<LiveResolved> => call(IPC.liveResolve, { url }),
    health: (): Promise<Record<string, LiveHealth>> => call(IPC.liveHealth),
    probe: (
      urls: string[],
      options?: { timeout?: number; force?: boolean }
    ): Promise<Record<string, LiveHealth>> => call(IPC.liveProbe, { urls, options }),
    clearHealth: (): Promise<Record<string, LiveHealth>> => call(IPC.liveClearHealth)
  },

  library: {
    get: (): Promise<LibrarySnapshot> => call(IPC.libraryGet),
    toggleFavorite: (input: Omit<FavoriteItem, 'addedAt'>): Promise<{ favorited: boolean }> =>
      call(IPC.libraryToggleFavorite, { input }),
    removeFavorite: (key: string): Promise<void> =>
      call(IPC.libraryRemoveFavorite, { key }),
    clearFavorites: (): Promise<void> => call(IPC.libraryClearFavorites),
    record: (input: Omit<HistoryItem, 'updatedAt'>): Promise<void> =>
      call(IPC.libraryRecord, { input }),
    /** key 是归一化片名（HistoryGroup.key），会删掉这部片在所有源上的记录 */
    removeHistory: (key: string): Promise<void> => call(IPC.libraryRemoveHistory, { key }),
    clearHistory: (): Promise<void> => call(IPC.libraryClearHistory)
  },

  player: {
    detect: (): Promise<PlayerInfo[]> => call(IPC.playerDetect),
    open: (
      url: string,
      title: string,
      options?: { streamToken?: string; useProxy?: boolean }
    ): Promise<{ player: string; args: string[] }> =>
      call(IPC.playerOpen, { url, title, options })
  },

  parse: {
    /** 网页型地址走解析换直链；直链会原样返回（direct=true） */
    resolve: (
      url: string,
      options?: { flag?: string; prefer?: string; siteKey?: string }
    ): Promise<ParseResult> => call(IPC.parseResolve, { url, options: options ?? {} }),
    /** 将被 Chromium 拦截的第三方 HLS 流切到主进程本地 HTTP/1.1 代理 */
    proxyHls: (url: string, referer?: string): Promise<string> =>
      call(IPC.parseProxyHls, { url, referer })
  },

  danmaku: {
    match: (input: {
      title: string
      epName?: string
      epIndex?: number
      animeId?: string
      source?: DanmakuSource
    }): Promise<DanmakuLoadResult> => call(IPC.danmakuMatch, { input }),
    search: (keyword: string): Promise<DanmakuAnimeOption[]> =>
      call(IPC.danmakuSearch, { keyword }),
    load: (input: {
      source: DanmakuSource
      episodeId: string
      title?: string
      episodeTitle?: string
      animeId?: string
    }): Promise<DanmakuLoadResult> => call(IPC.danmakuLoad, { input }),
    loadUrl: (url: string): Promise<DanmakuLoadResult> =>
      call(IPC.danmakuLoadUrl, { url }),
    pickFile: async (): Promise<DanmakuLoadResult | null> => {
      try {
        const { open } = await import('@tauri-apps/plugin-dialog')
        const selected = await open({
          multiple: false,
          filters: [{ name: '弹幕文件', extensions: ['xml', 'ass', 'srt', 'vtt', 'json'] }]
        })
        if (typeof selected !== 'string') return null
        return await call<DanmakuLoadResult>(IPC.danmakuLoadFile, { filePath: selected })
      } catch (err) {
        console.error('[danmaku.pickFile] 打开弹幕文件失败：', err)
        return null
      }
    },
    test: (apiBase?: string): Promise<TestResult> =>
      call(IPC.danmakuTest, { apiBase })
  }
}

export type DesktopApi = typeof api

/** 在入口处调用，把桥挂到 window.api 上 */
export function installApiBridge(): void {
  ;(window as unknown as { api: DesktopApi }).api = api
}

declare global {
  interface Window {
    api: DesktopApi
  }
}

export default api
