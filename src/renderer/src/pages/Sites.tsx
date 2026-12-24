import { useEffect, useMemo, useRef, useState } from 'react'
import type { Site, SiteType } from '@shared/types'
import { SITE_TYPE_LABEL, SITE_TYPE_TAG } from '@shared/siteLabels'
import { ConfirmModal } from '@/components/ConfirmModal'
import { Switch } from '@/components/Switch'
import { EmptyState } from '@/components/EmptyState'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { useScrollMemory } from '@/utils/useScrollMemory'

const TYPE_ORDER: SiteType[] = ['netdisk_spider', 'js_spider', 't4', 3, 4, 1, 0, 2]
const TEST_CONCURRENCY = 4

/** 会话内跨路由往返保留筛选条件与滚动位置 */
const savedSitesUi = {
  kw: '',
  typeFilter: 'all' as 'all' | SiteType,
  sourceFilter: 'all',
  onlyEnabled: false
}

export function Sites(): JSX.Element {
  const sites = useApp((s) => s.sites)
  const setSiteEnabled = useApp((s) => s.setSiteEnabled)
  const setSitesEnabled = useApp((s) => s.setSitesEnabled)
  const refreshSites = useApp((s) => s.refreshSites)
  const notify = useApp((s) => s.notify)

  const [kw, setKw] = useState(() => savedSitesUi.kw)
  const [typeFilter, setTypeFilter] = useState<'all' | SiteType>(() => savedSitesUi.typeFilter)
  const [sourceFilter, setSourceFilter] = useState<string>(() => savedSitesUi.sourceFilter)
  const [onlyEnabled, setOnlyEnabled] = useState(() => savedSitesUi.onlyEnabled)
  const [testing, setTesting] = useState<Record<string, boolean>>({})
  const [health, setHealth] = useState<Record<string, { ok: boolean; text: string }>>({})
  const [batchTest, setBatchTest] = useState<{ done: number; total: number } | null>(null)
  const [confirmDisable, setConfirmDisable] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const batchCancelRef = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      batchCancelRef.current = true
    }
  }, [])

  useEffect(() => {
    savedSitesUi.kw = kw
    savedSitesUi.typeFilter = typeFilter
    savedSitesUi.sourceFilter = sourceFilter
    savedSitesUi.onlyEnabled = onlyEnabled
  }, [kw, typeFilter, sourceFilter, onlyEnabled])

  useScrollMemory('sites', '.app-content', sites.length > 0)

  const sourceNames = useMemo(
    () => Array.from(new Set(sites.map((s) => s.sourceName))).sort(),
    [sites]
  )

  const typeCounts = useMemo(() => {
    const map = new Map<SiteType, number>()
    for (const s of sites) map.set(s.type, (map.get(s.type) ?? 0) + 1)
    return map
  }, [sites])

  const filtered = useMemo(() => {
    const k = kw.trim().toLowerCase()
    return sites.filter((s) => {
      if (typeFilter !== 'all' && s.type !== typeFilter) return false
      if (sourceFilter !== 'all' && s.sourceName !== sourceFilter) return false
      if (onlyEnabled && !s.enabled) return false
      if (!k) return true
      return (
        s.name.toLowerCase().includes(k) ||
        s.key.toLowerCase().includes(k) ||
        s.api.toLowerCase().includes(k)
      )
    })
  }, [sites, kw, typeFilter, sourceFilter, onlyEnabled])

  async function test(site: Site, options?: { silent?: boolean }): Promise<boolean> {
    setTesting((t) => ({ ...t, [site.key]: true }))
    try {
      const result = await window.api.sites.test(site.key)
      if (!mountedRef.current) return result.ok
      setHealth((h) => ({
        ...h,
        [site.key]: { ok: result.ok, text: result.ok ? `${result.ms}ms · ${result.message}` : result.message }
      }))
      if (!result.ok && !options?.silent) notify(`${site.name}：${result.message}`, 'warn')
      return result.ok
    } finally {
      if (mountedRef.current) {
        setTesting((t) => {
          const next = { ...t }
          delete next[site.key]
          return next
        })
      }
    }
  }

  async function testAllVisible(): Promise<void> {
    if (batchTest) {
      batchCancelRef.current = true
      return
    }
    const targets = filtered.filter((s) => !s.unsupported && s.enabled)
    if (!targets.length) {
      notify('当前列表没有可测试的已启用站点', 'info')
      return
    }
    batchCancelRef.current = false
    let cursor = 0
    let done = 0
    let okCount = 0
    let failCount = 0
    setBatchTest({ done: 0, total: targets.length })
    try {
      const worker = async (): Promise<void> => {
        while (cursor < targets.length && !batchCancelRef.current) {
          const site = targets[cursor++]
          const ok = await test(site, { silent: true })
          done += 1
          if (ok) okCount += 1
          else failCount += 1
          if (mountedRef.current) setBatchTest({ done, total: targets.length })
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(TEST_CONCURRENCY, targets.length) }, worker)
      )
      if (!mountedRef.current) return
      if (batchCancelRef.current) {
        notify(`已取消测试：已完成 ${done}/${targets.length}`, 'info')
      } else {
        notify(
          `测试完成：${okCount} 个正常${failCount ? `，${failCount} 个失败` : ''}`,
          failCount ? 'warn' : 'success'
        )
      }
    } finally {
      if (mountedRef.current) setBatchTest(null)
    }
  }

  const enabledKeys = filtered.filter((s) => s.enabled).map((s) => s.key)

  if (!sites.length) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <div className="page-title">影视源</div>
            <div className="page-sub">配置源中解析出的全部站点</div>
          </div>
        </div>
        <EmptyState
          icon={<Icon name="layers" size={26} />}
          title="还没有任何影视源"
          desc="影视源来自你导入的配置。请先到「设置」中添加订阅地址或本地配置文件。"
        />
      </div>
    )
  }

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">影视源</div>
          <div className="page-sub">
            共 {sites.length} 个站点 · 已启用 {sites.filter((s) => s.enabled).length} 个 ·
            当前显示 {filtered.length} 个
          </div>
        </div>
        <div className="page-actions">
          <button type="button" className="btn btn-sm" onClick={() => void refreshSites()}>
            <Icon name="refresh" size={14} /> 刷新列表
          </button>
          <button type="button" className="btn btn-sm" onClick={() => void testAllVisible()}>
            {batchTest ? (
              <>
                <span className="spin" /> 取消测试 ({batchTest.done}/{batchTest.total})
              </>
            ) : (
              <>
                <Icon name="check" size={14} /> 测试当前列表
              </>
            )}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setConfirmDisable(true)}
            disabled={!enabledKeys.length}
          >
            全部禁用
          </button>
        </div>
      </div>

      <div className="filter-bar">
        <div className="search-box" style={{ width: 260 }}>
          <span className="search-icon">
            <Icon name="search" size={15} />
          </span>
          <input
            ref={searchRef}
            value={kw}
            placeholder="搜索站点名称 / key / 接口"
            onChange={(e) => setKw(e.target.value)}
          />
          {kw ? (
            <button
              type="button"
              className="search-clear"
              aria-label="清空搜索词"
              title="清空"
              onClick={() => {
                setKw('')
                searchRef.current?.focus()
              }}
            >
              <Icon name="close" size={13} />
            </button>
          ) : null}
        </div>

        <div className="chips">
          <button
            type="button"
            className={`chip${typeFilter === 'all' ? ' active' : ''}`}
            onClick={() => setTypeFilter('all')}
          >
            全部类型 <span className="chip-count">{sites.length}</span>
          </button>
          {TYPE_ORDER.filter((t) => typeCounts.has(t)).map((t) => (
            <button
              key={t}
              type="button"
              className={`chip${typeFilter === t ? ' active' : ''}`}
              onClick={() => setTypeFilter(t)}
            >
              {SITE_TYPE_LABEL[t]} <span className="chip-count">{typeCounts.get(t)}</span>
            </button>
          ))}
        </div>

        <div className="grow" />

        {sourceNames.length > 1 ? (
          <select
            className="input"
            style={{ width: 170 }}
            value={sourceFilter}
            onChange={(e) => setSourceFilter(e.target.value)}
          >
            <option value="all">全部配置源</option>
            {sourceNames.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        ) : null}

        <button
          type="button"
          className={`chip${onlyEnabled ? ' active' : ''}`}
          onClick={() => setOnlyEnabled((v) => !v)}
        >
          只看已启用
        </button>
      </div>

      <div className="panel">
        <div className="list">
          {filtered.map((site) => {
            const h = health[site.key]
            return (
              <div className={`list-row${site.enabled ? '' : ' is-muted'}`} key={site.key}>
                <Switch
                  checked={site.enabled}
                  disabled={Boolean(site.unsupported)}
                  onChange={(v) => void setSiteEnabled(site.key, v)}
                  title={site.unsupported ?? '启用 / 停用该站点'}
                />

                <div className="list-row-main">
                  <div className="list-row-title site-name">
                    <span className="truncate">{site.name}</span>
                    <span className={`tag ${SITE_TYPE_TAG[site.type]}`}>{SITE_TYPE_LABEL[site.type]}</span>
                    {site.searchable ? <span className="tag tag-outline">可搜索</span> : null}
                    {!site.searchable && !site.unsupported ? (
                      <span className="tag tag-outline">仅浏览</span>
                    ) : null}
                  </div>
                  <div className="list-row-sub truncate" title={`${site.key} · ${site.activeSite || site.sites?.[0] || site.api}`}>
                    {site.unsupported ? (
                      <span style={{ color: 'var(--warn)' }}>{site.unsupported}</span>
                    ) : site.sites?.length ? (
                      <span className="mono">
                        {site.activeSite || site.sites[0]}
                        {site.sites.length > 1 ? `（+${site.sites.length - 1} 备用域名）` : ''}
                      </span>
                    ) : (
                      <span className="mono">{site.api || '未配置接口'}</span>
                    )}
                  </div>
                </div>

                {h ? (
                  <span className="health" title={h.text}>
                    <span className={`dot ${h.ok ? 'ok' : 'bad'}`} />
                    {h.text.length > 26 ? `${h.text.slice(0, 26)}…` : h.text}
                  </span>
                ) : typeof site.health === 'number' ? (
                  <span className="health">
                    <span className={`dot ${site.health >= 0 ? 'ok' : 'bad'}`} />
                    {site.health >= 0 ? `${site.health}ms` : '失败'}
                  </span>
                ) : (
                  <span className="health">未测试</span>
                )}

                <div className="list-row-actions">
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={Boolean(testing[site.key]) || Boolean(site.unsupported)}
                    onClick={() => void test(site)}
                  >
                    {testing[site.key] ? <span className="spin" /> : null} 测试
                  </button>
                </div>
              </div>
            )
          })}

          {!filtered.length ? (
            <EmptyState icon={<Icon name="search" size={26} />} title="没有匹配的站点" desc="换个关键词或清空筛选条件试试。" />
          ) : null}
        </div>
      </div>

      {confirmDisable ? (
        <ConfirmModal
          title="全部禁用"
          desc={`确定禁用当前列表中的 ${enabledKeys.length} 个已启用站点吗？禁用后将不会参与首页推荐与聚合搜索。`}
          confirmLabel="全部禁用"
          onConfirm={() => void setSitesEnabled(enabledKeys, false)}
          onCancel={() => setConfirmDisable(false)}
        />
      ) : null}
    </div>
  )
}
