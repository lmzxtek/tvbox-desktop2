import type { AppSettings } from '@shared/types'
import { DEFAULT_UA } from './http'
import { readStore, writeStore } from './store'

const NAME = 'settings'

export const DEFAULT_SETTINGS: AppSettings = {
  concurrency: 8,
  timeout: 20,
  userAgent: DEFAULT_UA,
  theme: 'system',
  accent: '#2563EB',
  density: 'compact',
  sidebarCollapsed: false,
  homeSites: [],
  externalPlayer: { command: '', args: ['{url}'], prefer: ['PotPlayer', 'mpv', 'VLC'] },
  window: { width: 1440, height: 900 },
  netdisk: {
    cacheDirName: 'TVBoxDesktop_Cache',
    maxCacheFiles: 10,
    cleanOnQuit: true,
    preferTranscodeEmbedded: true
  },
  danmaku: {
    enabled: true,
    apiBase: '',
    opacity: 0.8,
    fontSize: 22,
    area: 50,
    speed: 7,
    antiOverlap: true,
    modes: [0, 1, 2]
  },
  filterAds: true,
  autoPlayNext: true
}

export async function getSettings(): Promise<AppSettings> {
  const stored = await readStore<Partial<AppSettings>>(NAME, {})
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    homeSites: Array.isArray(stored.homeSites) ? stored.homeSites.filter((x) => typeof x === 'string' && x) : [],
    externalPlayer: { ...DEFAULT_SETTINGS.externalPlayer, ...(stored.externalPlayer ?? {}) },
    window: { ...DEFAULT_SETTINGS.window, ...(stored.window ?? {}) },
    netdisk: { ...DEFAULT_SETTINGS.netdisk, ...(stored.netdisk ?? {}) },
    danmaku: {
      ...DEFAULT_SETTINGS.danmaku,
      ...(stored.danmaku ?? {}),
      modes: Array.isArray(stored.danmaku?.modes) ? stored.danmaku.modes : DEFAULT_SETTINGS.danmaku.modes
    }
  }
}

export async function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const next = { ...(await getSettings()), ...patch }
  writeStore(NAME, next)
  return next
}
