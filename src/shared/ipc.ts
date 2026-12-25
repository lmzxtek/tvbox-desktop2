/**
 * IPC 通道名常量：Rust 业务分发器与渲染层共用，避免字符串写错。
 * 渲染层通过 invoke('passthrough', { channel, args }) 调用业务通道；
 * 原生能力（窗口、外部链接、应用信息、搜索进度流）直接调用对应的 Rust 命令。
 */
export const IPC = {
  // ── Rust 原生命令 ──
  appInfo: 'app_info',
  openExternal: 'open_external',
  windowGetAlwaysOnTop: 'window_get_always_on_top',
  windowSetAlwaysOnTop: 'window_set_always_on_top',
  windowSyncTheme: 'window_sync_theme',
  searchRunStream: 'search_run',

  // ── 应用与更新 ──
  appCheckUpdate: 'app:check-update',
  appStartupUpdate: 'app:startup-update',
  appDismissStartupUpdate: 'app:dismiss-startup-update',

  settingsGet: 'settings:get',
  settingsSet: 'settings:set',

  sourcesList: 'sources:list',
  sourcesAdd: 'sources:add',
  sourcesUpdate: 'sources:update',
  sourcesRemove: 'sources:remove',
  sourcesSync: 'sources:sync',
  sourcesSyncAll: 'sources:sync-all',

  sitesList: 'sites:list',
  sitesSetEnabled: 'sites:set-enabled',
  sitesSetAllEnabled: 'sites:set-all-enabled',
  sitesTest: 'sites:test',

  searchRun: 'search:run',
  searchCancel: 'search:cancel',
  /** Rust → 渲染进程：每完成一个站点推一次 */
  searchProgress: 'search:progress',

  detailGet: 'detail:get',

  categoryList: 'category:list',
  categoryBrowse: 'category:browse',

  liveLoad: 'live:load',
  liveResolve: 'live:resolve',
  liveHealth: 'live:health',
  liveProbe: 'live:probe',
  liveClearHealth: 'live:clear-health',

  libraryGet: 'library:get',
  libraryToggleFavorite: 'library:toggle-favorite',
  libraryRemoveFavorite: 'library:remove-favorite',
  libraryClearFavorites: 'library:clear-favorites',
  libraryRecord: 'library:record',
  libraryRemoveHistory: 'library:remove-history-group',
  libraryClearHistory: 'library:clear-history',

  playerDetect: 'player:detect',
  playerOpen: 'player:open',

  parseResolve: 'parse:resolve',
  parseProxyHls: 'parse:proxy-hls',

  homeSections: 'home:sections',

  danmakuMatch: 'danmaku:match',
  danmakuSearch: 'danmaku:search',
  danmakuLoad: 'danmaku:load',
  danmakuLoadUrl: 'danmaku:load-url',
  danmakuLoadFile: 'danmaku:load-file',
  danmakuTest: 'danmaku:test'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]

/** 允许渲染层经 passthrough 调用的业务通道白名单（与 src-tauri/src/services/mod.rs 中 ALLOWED_CHANNELS 保持一致） */
export const PASSTHROUGH_CHANNELS: readonly string[] = Object.values(IPC).filter(
  (ch) => ch.includes(':') && ch !== IPC.searchProgress
)
