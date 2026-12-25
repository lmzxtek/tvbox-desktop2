/**
 * 片头/片尾跳过配置管理（参考 NextTV 实现）
 * 按 siteKey + vodId 维度持久化到 localStorage
 */

export interface SkipRange {
  /** 跳过区间起始时间（秒） */
  start: number
  /** 跳过区间结束时间（秒） */
  end: number
}

export interface VodSkipConfig {
  /** 片头跳过区间 */
  intro?: SkipRange
  /** 片尾跳过区间 */
  end?: SkipRange
}

const STORAGE_KEY = 'tvbox_skip_configs'

type SkipConfigMap = Record<string, VodSkipConfig>

function keyOf(siteKey: string, vodId: string): string {
  return `${siteKey}::${vodId}`
}

function readAll(): SkipConfigMap {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? (parsed as SkipConfigMap) : {}
  } catch {
    return {}
  }
}

function writeAll(map: SkipConfigMap): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    // 存储空间不足等异常时静默失败，不影响播放
  }
}

export function getSkipConfig(siteKey: string, vodId: string): VodSkipConfig | null {
  const map = readAll()
  const cfg = map[keyOf(siteKey, vodId)]
  return cfg ?? null
}

export function setSkipConfig(
  siteKey: string,
  vodId: string,
  patch: VodSkipConfig
): void {
  const map = readAll()
  const k = keyOf(siteKey, vodId)
  map[k] = { ...map[k], ...patch }
  // 清理空区间
  if (map[k].intro && map[k].intro.end <= map[k].intro.start) delete map[k].intro
  if (map[k].end && map[k].end.end <= map[k].end.start) delete map[k].end
  if (!map[k].intro && !map[k].end) delete map[k]
  writeAll(map)
}

export function clearSkipConfig(siteKey: string, vodId: string): void {
  const map = readAll()
  delete map[keyOf(siteKey, vodId)]
  writeAll(map)
}

export function clearAllSkipConfigs(): void {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // ignore
  }
}

/** 格式化秒数为 mm:ss */
export function formatSkipTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

/** 解析 "mm:ss" 或 "ss" 输入为秒数，解析失败返回 null */
export function parseSkipTime(input: string): number | null {
  const trimmed = input.trim()
  if (!trimmed) return null
  // 纯数字：视为秒
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.max(0, parseFloat(trimmed))
  }
  // mm:ss 格式
  const m = trimmed.match(/^(\d{1,2}):(\d{1,2}(\.\d+)?)$/)
  if (m) {
    const min = parseInt(m[1], 10)
    const sec = parseFloat(m[2])
    if (min > 59 || sec > 59.99) return null
    return min * 60 + sec
  }
  return null
}
