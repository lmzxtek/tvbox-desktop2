import type {
  Line,
  NetdiskAccountStatus,
  NetdiskProviderId,
  NetdiskShareNotice,
  QrLoginSession,
  QrPollResult
} from '@shared/types'
import { getSettings } from '../settings'
import { alipanProvider } from './alipan'
import { baiduProvider } from './baidu'
import {
  decodeNetdiskUri,
  encodeNetdiskUri,
  formatEpisodeDisplayName,
  makeAuthError
} from './common'
import { pan115Provider, tianyiProvider } from './extensions'
import { alignPlayUrls } from './playFrom'
import { quarkProvider } from './quark'
import { ucProvider } from './uc'
import {
  getAccount,
  getCacheLedger,
  readNetdiskStore,
  recordCacheEntry,
  removeAccount,
  removeCacheEntries,
  saveAccount,
  toPublicAccountStatus,
  updateAccount
} from './store'
import type {
  NetdiskAuthError,
  NetdiskPlayResolved,
  NetdiskProvider,
  ShareFileItem,
  ShareRef
} from './types'

const PROVIDERS: NetdiskProvider[] = [
  quarkProvider,
  ucProvider,
  alipanProvider,
  baiduProvider,
  tianyiProvider,
  pan115Provider
]

const providerMap = new Map<NetdiskProviderId, NetdiskProvider>(
  PROVIDERS.map((p) => [p.id, p])
)

export function matchShareUrls(urls: string[]): ShareRef[] {
  const seen = new Set<string>()
  const refs: ShareRef[] = []
  for (const raw of urls) {
    for (const p of providerMap.values()) {
      const ref = p.matchShareUrl(raw)
      if (!ref) continue
      const key = `${ref.provider}:${ref.shareId}`
      if (seen.has(key)) continue
      seen.add(key)
      refs.push(ref)
      break
    }
  }
  return refs
}

/**
 * 将详情接口的 vod_play_from / vod_play_url 对位匹配为带线路名的 ShareRef 列表；
 * 若分组匹配不到任何分享，回退为对整段 vod_play_url 做一次无名地址扫描。
 */
export function sharesFromPlayUrls(from: string, url: string): ShareRef[] {
  const groups = alignPlayUrls(from, url)
  const seen = new Set<string>()
  const refs: ShareRef[] = []
  for (const group of groups) {
    const matched = matchShareUrls(group.urls)
    for (const ref of matched) {
      const key = `${ref.provider}:${ref.shareId}`
      if (seen.has(key)) continue
      seen.add(key)
      refs.push(group.name ? { ...ref, name: group.name } : ref)
    }
  }
  if (refs.length) return refs
  return matchShareUrls(String(url ?? '').match(/https?:\/\/[^\s#$]+/g) ?? [])
}

/* ---------- 扫码登录会话管理 ---------- */

const qrSessions = new Map<
  string,
  {
    session: QrLoginSession & { internal?: Record<string, unknown> }
    provider: NetdiskProvider
  }
>()

function purgeExpiredQrSessions(): void {
  const now = Date.now()
  for (const [id, item] of qrSessions) {
    if (item.session.expiresAt <= now) qrSessions.delete(id)
  }
}

export async function startQrLogin(providerId: NetdiskProviderId): Promise<QrLoginSession> {
  purgeExpiredQrSessions()
  const provider = providerMap.get(providerId)
  if (!provider || !provider.supported) {
    throw new Error(`网盘「${providerId}」暂未开放扫码登录`)
  }
  const session = await provider.startQrLogin()
  qrSessions.set(session.sessionId, { session, provider })
  const { internal: _ignored, ...publicSession } = session
  return publicSession
}

const qrPollInflight = new Map<string, Promise<QrPollResult>>()

export async function pollQrLogin(sessionId: string): Promise<QrPollResult> {
  const inflight = qrPollInflight.get(sessionId)
  if (inflight) return inflight

  const item = qrSessions.get(sessionId)
  if (!item) return { status: 'expired', message: '扫码会话不存在或已过期' }

  const task = (async (): Promise<QrPollResult> => {
    const res = await item.provider.pollQrLogin(item.session)
    if (res.status === 'confirmed') {
      qrSessions.delete(sessionId)
      if (res._account) {
        await saveAccount(res._account)
      }
      const list = await listNetdiskAccounts()
      return {
        status: 'confirmed',
        message: res.message ?? '登录成功',
        account: list.find((a) => a.provider === item.provider.id)
      }
    }
    if (res.status === 'expired' || res.status === 'error') {
      qrSessions.delete(sessionId)
    }
    return res
  })()

  qrPollInflight.set(sessionId, task)
  try {
    return await task
  } finally {
    qrPollInflight.delete(sessionId)
  }
}

export function cancelQrLogin(sessionId: string): void {
  const item = qrSessions.get(sessionId)
  if (!item) return
  item.provider.cancelQrLogin?.(sessionId)
  qrSessions.delete(sessionId)
}

export async function setManualCredential(
  providerId: NetdiskProviderId,
  credential: string
): Promise<NetdiskAccountStatus> {
  const provider = providerMap.get(providerId)
  if (!provider || !provider.supported) {
    throw new Error(`网盘「${providerId}」暂不支持配置`)
  }
  const account = await provider.loginWithManual(credential)
  await saveAccount(account)
  const list = await listNetdiskAccounts()
  return list.find((a) => a.provider === providerId)!
}

export async function listNetdiskAccounts(): Promise<NetdiskAccountStatus[]> {
  const store = await readNetdiskStore()
  const settings = await getSettings()
  const dirName = settings.netdisk.cacheDirName || 'TVBoxDesktop_Cache'

  const out: NetdiskAccountStatus[] = []
  for (const p of providerMap.values()) {
    const acc = store.accounts[p.id]
    const count = store.cacheFiles.filter((f) => f.provider === p.id).length
    out.push(
      toPublicAccountStatus(p.id, p.name, p.supported, acc, count, dirName)
    )
  }
  return out
}

export async function checkNetdiskAccounts(
  targetId?: NetdiskProviderId
): Promise<NetdiskAccountStatus[]> {
  const store = await readNetdiskStore()
  const settings = await getSettings()
  const dirName = settings.netdisk.cacheDirName || 'TVBoxDesktop_Cache'

  const targets = targetId
    ? [...providerMap.values()].filter((p) => p.id === targetId)
    : [...providerMap.values()]

  const errors = new Map<NetdiskProviderId, string>()
  for (const p of targets) {
    if (!p.supported) continue
    const acc = store.accounts[p.id]
    if (!acc || (!acc.cookie && !acc.refreshToken)) continue
    try {
      const updated = await p.checkStatus(acc)
      const latest = (await readNetdiskStore()).accounts[p.id]
      if (latest && latest.cookie === acc.cookie && latest.refreshToken === acc.refreshToken) {
        await saveAccount(updated)
      }
    } catch (err) {
      const e = err as NetdiskAuthError
      if (e.code === 'AUTH_EXPIRED' || e.code === 'UNAUTHENTICATED') {
        const latest = (await readNetdiskStore()).accounts[p.id]
        if (latest && latest.cookie === acc.cookie && latest.refreshToken === acc.refreshToken) {
          await updateAccount(p.id, { expired: true, checkedAt: Date.now() })
        }
      }
      errors.set(p.id, e.message)
    }
  }

  const refreshed = await listNetdiskAccounts()
  return refreshed.map((item) =>
    errors.has(item.provider) ? { ...item, error: errors.get(item.provider) } : item
  )
}

export async function logoutNetdisk(providerId: NetdiskProviderId): Promise<NetdiskAccountStatus[]> {
  await removeAccount(providerId)
  return listNetdiskAccounts()
}

/* ---------- 分享只读列目录（带短时缓存与并发控制） ---------- */

const SHARE_CACHE_TTL = 3 * 60 * 1000
const shareCache = new Map<string, { at: number; items: ShareFileItem[] }>()

export async function resolveSharesToLines(shares: ShareRef[]): Promise<{
  lines: Line[]
  notices: NetdiskShareNotice[]
}> {
  const lines: Line[] = []
  const notices: NetdiskShareNotice[] = []
  if (!shares.length) return { lines, notices }

  const store = await readNetdiskStore()

  // 每条分享独立容错，避免单个失效分享拖垮其他网盘线路
  const results = await Promise.all(
    shares.map(async (share) => {
      const provider = providerMap.get(share.provider)
      if (!provider) return null
      if (!provider.supported) {
        notices.push({
          provider: share.provider,
          shareUrl: share.shareUrl,
          reason: 'unsupported',
          message: `${provider.name}暂未适配（已预留扩展接口）`
        })
        return null
      }

      const account = store.accounts[share.provider]
      if (!account || (!account.cookie && !account.refreshToken)) {
        notices.push({
          provider: share.provider,
          shareUrl: share.shareUrl,
          reason: 'unauthenticated',
          message: `检测到${provider.name}资源，登录后即可加载 4K 剧集列表`
        })
        return null
      }
      if (account.expired) {
        notices.push({
          provider: share.provider,
          shareUrl: share.shareUrl,
          reason: 'expired',
          message: `${provider.name}登录已过期，请重新扫码登录`
        })
        return null
      }

      const cacheKey = `${share.provider}:${share.shareId}:${share.passcode ?? ''}`
      const cached = shareCache.get(cacheKey)
      if (cached && Date.now() - cached.at < SHARE_CACHE_TTL) {
        return { provider, files: cached.items, name: share.name }
      }

      try {
        const files = await provider.listShareFiles(account, share)
        shareCache.set(cacheKey, { at: Date.now(), items: files })
        return { provider, files, name: share.name }
      } catch (err) {
        const e = err as NetdiskAuthError
        if (e.code === 'AUTH_EXPIRED' || e.code === 'UNAUTHENTICATED') {
          await updateAccount(share.provider, { expired: true, checkedAt: Date.now() })
          notices.push({
            provider: share.provider,
            shareUrl: share.shareUrl,
            reason: 'expired',
            message: `${provider.name}登录已过期，请重新扫码登录`
          })
        } else {
          notices.push({
            provider: share.provider,
            shareUrl: share.shareUrl,
            reason: 'error',
            message: `${provider.name}分享解析失败：${e.message}`
          })
        }
        return null
      }
    })
  )

  const seenLineName = new Map<string, number>()
  for (const res of results) {
    if (!res || !res.files.length) continue
    const baseName = res.name?.trim() || `${res.provider.name.replace(/网盘/g, '').trim()}原画`
    const count = (seenLineName.get(baseName) ?? 0) + 1
    seenLineName.set(baseName, count)
    const lineName = count === 1 ? baseName : `${baseName} #${count}`
    lines.push({
      name: lineName,
      episodes: res.files.map((item, idx) => ({
        name: formatEpisodeDisplayName(item.fileName, item.fileSize),
        url: encodeNetdiskUri(item),
        index: idx,
        size: item.fileSize,
        provider: item.provider
      }))
    })
  }

  return { lines, notices }
}

/* ---------- 播放时按需单集转存 + 单飞锁 + 防爆盘 ---------- */

const playInflight = new Map<string, Promise<NetdiskPlayResolved>>()

function isCapacityError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return /capacity\s*limit|quota\s*exhausted|exceed\s*capacity|insufficient\s*storage|space\s*not\s*enough|空间不足|容量不足|超出容量|存储已满/i.test(
    msg
  )
}

export async function resolveNetdiskPlay(uri: string): Promise<NetdiskPlayResolved> {
  const parsed = decodeNetdiskUri(uri)
  if (!parsed) throw new Error('无效的网盘播放地址')

  const pending = playInflight.get(uri)
  if (pending) return pending

  const task = (async (): Promise<NetdiskPlayResolved> => {
    const provider = providerMap.get(parsed.provider)
    if (!provider || !provider.supported) {
      throw new Error(`暂不支持 ${parsed.provider} 网盘播放`)
    }
    const account = await getAccount(parsed.provider)
    if (!account || (!account.cookie && !account.refreshToken)) {
      throw makeAuthError(`请先前往「网盘账号」登录${provider.name}`, 'UNAUTHENTICATED')
    }
    if (account.expired) {
      throw makeAuthError(`${provider.name}登录已过期，请重新扫码`, 'AUTH_EXPIRED')
    }

    const settings = await getSettings()
    const cacheDirName = settings.netdisk.cacheDirName || 'TVBoxDesktop_Cache'

    const runResolve = async (): Promise<NetdiskPlayResolved> => {
      const { resolved, updatedAccount } = await provider.resolvePlay(account, {
        ...parsed,
        cacheDirName
      })
      if (updatedAccount) {
        await updateAccount(parsed.provider, updatedAccount)
      }
      if (resolved.savedFileId) {
        await recordCacheEntry({
          provider: parsed.provider,
          fileId: resolved.savedFileId,
          fileName: resolved.fileName,
          sourceKey: `${parsed.shareId}/${parsed.fileId}`,
          savedAt: Date.now(),
          extraFileIds: resolved.savedSubtitleId ? [resolved.savedSubtitleId] : undefined
        })
        void enforceCacheLimit(parsed.provider, settings.netdisk.maxCacheFiles ?? 10, cacheDirName)
      }
      return resolved
    }

    try {
      return await runResolve()
    } catch (err) {
      const e = err as NetdiskAuthError
      if (e.code === 'AUTH_EXPIRED' || e.code === 'UNAUTHENTICATED') {
        await updateAccount(parsed.provider, { expired: true, checkedAt: Date.now() })
        throw err
      }
      if (isCapacityError(err)) {
        // 网盘空间不足时先清空当前网盘的临时缓存目录并重试一次，避免被历史缓存占满空间
        const cleaned = await cleanNetdiskCache(parsed.provider)
        if (cleaned.removed > 0) {
          try {
            return await runResolve()
          } catch (retryErr) {
            if (!isCapacityError(retryErr)) throw retryErr
          }
        }
        throw new Error(
          `${provider.name}可用空间不足${
            cleaned.removed > 0
              ? '（已自动清空临时缓存仍无法转存，当前单集可能超过剩余容量）'
              : '（临时缓存为空，请先释放网盘空间）'
          }，请清理网盘或切换其它线路`
        )
      }
      throw err
    }
  })()

  playInflight.set(uri, task)
  try {
    return await task
  } finally {
    playInflight.delete(uri)
  }
}

async function enforceCacheLimit(
  providerId: NetdiskProviderId,
  maxFiles: number,
  cacheDirName: string
): Promise<void> {
  const limit = Math.max(1, maxFiles)
  const ledger = await getCacheLedger(providerId)
  if (ledger.length <= limit) return

  const sorted = [...ledger].sort((a, b) => a.savedAt - b.savedAt)
  const victims = sorted.slice(0, ledger.length - limit)
  const fileIds = victims.flatMap((v) => [v.fileId, ...(v.extraFileIds ?? [])])
  const account = await getAccount(providerId)
  const provider = providerMap.get(providerId)
  if (!account || !provider) return

  const res = await provider.cleanupCache(account, { fileIds, cacheDirName })
  if (res.removedIds.length) {
    await removeCacheEntries(providerId, victims.map((v) => v.fileId))
  }
}

export async function cleanNetdiskCache(
  targetId?: NetdiskProviderId
): Promise<{ removed: number; errors: string[] }> {
  const store = await readNetdiskStore()
  const settings = await getSettings()
  const cacheDirName = settings.netdisk.cacheDirName || 'TVBoxDesktop_Cache'
  const targets = targetId
    ? [...providerMap.values()].filter((p) => p.id === targetId)
    : [...providerMap.values()]

  let removed = 0
  const errors: string[] = []
  for (const p of targets) {
    if (!p.supported) continue
    const acc = store.accounts[p.id]
    if (!acc || (!acc.cookie && !acc.refreshToken)) continue
    const ledgerIds = store.cacheFiles
      .filter((f) => f.provider === p.id)
      .flatMap((f) => [f.fileId, ...(f.extraFileIds ?? [])])
    const res = await p.cleanupCache(acc, { fileIds: ledgerIds, all: true, cacheDirName })
    removed += res.removedIds.length
    errors.push(...res.errors)
    if (!res.errors.length || res.removedIds.length) {
      await removeCacheEntries(
        p.id,
        store.cacheFiles.filter((f) => f.provider === p.id).map((f) => f.fileId)
      )
    }
  }
  return { removed, errors }
}

export async function cleanupAllOnQuit(): Promise<void> {
  const settings = await getSettings()
  if (!settings.netdisk.cleanOnQuit) return
  await cleanNetdiskCache()
}

/* ---------- 凭证复制与配置导入/导出 ---------- */

export interface NetdiskExportPayload {
  format: 'tvbox-desktop-netdisk/1'
  exportedAt: number
  accounts: Partial<
    Record<
      NetdiskProviderId,
      {
        cookie?: string
        refreshToken?: string
        nickname?: string
      }
    >
  >
}

export async function getNetdiskCredentialForCopy(
  providerId: NetdiskProviderId
): Promise<{ secret: string; label: string }> {
  const acc = await getAccount(providerId)
  const provider = providerMap.get(providerId)
  const name = provider?.name ?? providerId
  if (!acc) throw new Error(`${name}尚未登录或未配置凭证`)
  if (acc.refreshToken && providerId === 'alipan') {
    return { secret: acc.refreshToken, label: `${name} Refresh Token` }
  }
  if (acc.cookie) {
    return { secret: acc.cookie, label: `${name} Cookie` }
  }
  if (acc.refreshToken) {
    return { secret: acc.refreshToken, label: `${name} Refresh Token` }
  }
  throw new Error(`${name}当前没有可复制的凭证`)
}

export async function buildNetdiskExportData(): Promise<{
  payload: NetdiskExportPayload
  count: number
}> {
  const store = await readNetdiskStore()
  const accounts: NetdiskExportPayload['accounts'] = {}
  let count = 0

  for (const p of providerMap.values()) {
    if (!p.supported) continue
    const acc = store.accounts[p.id]
    if (!acc || (!acc.cookie && !acc.refreshToken)) continue
    accounts[p.id] = {
      ...(acc.cookie ? { cookie: acc.cookie } : {}),
      ...(acc.refreshToken ? { refreshToken: acc.refreshToken } : {}),
      ...(acc.nickname ? { nickname: acc.nickname } : {})
    }
    count++
  }

  return {
    payload: {
      format: 'tvbox-desktop-netdisk/1',
      exportedAt: Date.now(),
      accounts
    },
    count
  }
}

export async function importNetdiskData(raw: unknown): Promise<{
  imported: string[]
  skipped: string[]
  accounts: NetdiskAccountStatus[]
}> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('配置文件格式不正确，需要 JSON 对象')
  }
  const obj = raw as Record<string, unknown>
  const accountsObj =
    obj.accounts && typeof obj.accounts === 'object' && !Array.isArray(obj.accounts)
      ? (obj.accounts as Record<string, unknown>)
      : null
  if (!accountsObj) {
    throw new Error('配置文件缺少 accounts 字段')
  }

  const imported: string[] = []
  const skipped: string[] = []
  const importedIds: NetdiskProviderId[] = []

  for (const [key, val] of Object.entries(accountsObj)) {
    const providerId = key as NetdiskProviderId
    const provider = providerMap.get(providerId)
    if (!provider || !provider.supported || !val || typeof val !== 'object') {
      skipped.push(key)
      continue
    }
    const item = val as Record<string, unknown>
    const cookie = typeof item.cookie === 'string' ? item.cookie.replace(/[\r\n]+/g, '').trim() : ''
    const refreshToken =
      typeof item.refreshToken === 'string'
        ? item.refreshToken.replace(/[\r\n\s]+/g, '').trim()
        : ''
    const nickname = typeof item.nickname === 'string' ? item.nickname.trim() : undefined

    if (!cookie && !refreshToken) {
      skipped.push(provider.name)
      continue
    }

    await saveAccount({
      provider: providerId,
      ...(cookie ? { cookie } : {}),
      ...(refreshToken ? { refreshToken } : {}),
      ...(nickname ? { nickname } : {}),
      expired: false,
      checkedAt: Date.now()
    })
    imported.push(provider.name)
    importedIds.push(providerId)
  }

  // 逐个尝试校验在线状态（离线导入时保留凭证，只在状态栏提示校验结果）
  let accounts = await listNetdiskAccounts()
  if (importedIds.length) {
    for (const id of importedIds) {
      try {
        accounts = await checkNetdiskAccounts(id)
      } catch {
        // ignore network errors during import validation
      }
    }
  }

  return { imported, skipped, accounts }
}

const PERIODIC_TTL_MS = 24 * 60 * 60 * 1000
let periodicTimer: NodeJS.Timeout | null = null

/** 启动 30 分钟定时防爆盘清理，清掉超过 24 小时的临时缓存文件 */
export function startNetdiskPeriodicCleanup(): void {
  if (periodicTimer) return
  periodicTimer = setInterval(() => {
    void (async () => {
      const store = await readNetdiskStore()
      const settings = await getSettings()
      const cacheDirName = settings.netdisk.cacheDirName || 'TVBoxDesktop_Cache'
      const cutoff = Date.now() - PERIODIC_TTL_MS

      for (const p of providerMap.values()) {
        if (!p.supported) continue
        const acc = store.accounts[p.id]
        if (!acc || (!acc.cookie && !acc.refreshToken)) continue
        const expiredEntries = store.cacheFiles.filter(
          (f) => f.provider === p.id && f.savedAt < cutoff
        )
        if (!expiredEntries.length) continue
        const ids = expiredEntries.flatMap((e) => [e.fileId, ...(e.extraFileIds ?? [])])
        const res = await p.cleanupCache(acc, { fileIds: ids, cacheDirName })
        if (res.removedIds.length) {
          await removeCacheEntries(p.id, expiredEntries.map((e) => e.fileId))
        }
      }
    })().catch(() => undefined)
  }, 30 * 60 * 1000)
  periodicTimer.unref()
}
