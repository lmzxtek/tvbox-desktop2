import { useEffect, useState } from 'react'
import type { AppSettings, AppUpdateResult, ConfigSource, PlayerInfo } from '@shared/types'
import { switchThemeWithRipple, useApp } from '@/store/useApp'
import { ConfirmModal } from '@/components/ConfirmModal'
import { Switch } from '@/components/Switch'
import { Icon } from '@/components/icons'
import { relativeTime } from '@/utils/format'
import { useScrollMemory } from '@/utils/useScrollMemory'

type SettingsTab = 'sources' | 'playback' | 'general' | 'about'
type UpdateState = AppUpdateResult | { status: 'checking' }

/** 会话内跨路由往返保留当前设置分段与添加配置源草稿 */
const savedSettingsUi = {
  tab: 'sources' as SettingsTab,
  name: '',
  url: ''
}

interface TextDraft {
  danmakuApiBase: string
  playerCommand: string
  playerArgs: string
  concurrency: number
  timeout: number
  userAgent: string
}

function toTextDraft(s: AppSettings): TextDraft {
  return {
    danmakuApiBase: s.danmaku?.apiBase ?? '',
    playerCommand: s.externalPlayer?.command ?? '',
    playerArgs: (s.externalPlayer?.args ?? []).join(' '),
    concurrency: s.concurrency,
    timeout: s.timeout,
    userAgent: s.userAgent
  }
}

export function Settings(): JSX.Element {
  const sources = useApp((s) => s.sources)
  const settings = useApp((s) => s.settings)
  const info = useApp((s) => s.info)
  const syncing = useApp((s) => s.syncing)
  const syncSource = useApp((s) => s.syncSource)
  const refreshAll = useApp((s) => s.refreshAll)
  const updateSettings = useApp((s) => s.updateSettings)
  const notify = useApp((s) => s.notify)

  const [tab, setTab] = useState<SettingsTab>(() => savedSettingsUi.tab)

  // 配置源表单状态
  const [name, setName] = useState(() => savedSettingsUi.name)
  const [url, setUrl] = useState(() => savedSettingsUi.url)
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<{ id: string; name: string; url: string } | null>(null)
  const [removeTarget, setRemoveTarget] = useState<ConfigSource | null>(null)

  useEffect(() => {
    savedSettingsUi.tab = tab
    savedSettingsUi.name = name
    savedSettingsUi.url = url
  }, [tab, name, url])

  useScrollMemory(`settings:${tab}`)

  // 文本/数字类设置草稿（离散控件即时保存，避免互相覆盖）
  const [draft, setDraft] = useState<TextDraft | null>(settings ? toTextDraft(settings) : null)
  useEffect(() => {
    if (settings) setDraft(toTextDraft(settings))
  }, [
    settings?.danmaku?.apiBase,
    settings?.externalPlayer?.command,
    settings?.externalPlayer?.args?.join(' '),
    settings?.concurrency,
    settings?.timeout,
    settings?.userAgent
  ])

  const baseline = settings ? toTextDraft(settings) : null
  const textDirty = Boolean(draft && baseline && JSON.stringify(draft) !== JSON.stringify(baseline))

  // 播放器检测 & 弹幕源测试
  const [players, setPlayers] = useState<PlayerInfo[] | null>(null)
  const [detecting, setDetecting] = useState(false)
  const [dmTesting, setDmTesting] = useState(false)
  const [dmTestMsg, setDmTestMsg] = useState('')
  const [update, setUpdate] = useState<UpdateState | null>(null)
  const checkingUpdate = update?.status === 'checking'

  async function add(): Promise<void> {
    const value = url.trim()
    if (!value) {
      notify('请先填写订阅地址或选择本地文件', 'warn')
      return
    }
    setAdding(true)
    try {
      const created = await window.api.sources.add({
        name: name.trim() || undefined,
        url: value,
        kind: /^https?:\/\//i.test(value) ? 'url' : 'file'
      })
      setName('')
      setUrl('')
      await refreshAll()
      notify(`已添加「${created.name}」，正在拉取配置…`, 'success')
      await syncSource(created.id)
    } catch (err) {
      notify((err as Error).message, 'danger')
    } finally {
      setAdding(false)
    }
  }

  async function pick(): Promise<void> {
    const picked = await window.api.sources.pickFile()
    if (!picked) return
    setUrl(picked)
    if (!name.trim()) setName(guessName(picked))
  }

  async function remove(source: ConfigSource): Promise<void> {
    await window.api.sources.remove(source.id)
    await refreshAll()
    notify(`已删除「${source.name}」`, 'success')
  }

  async function saveEdit(): Promise<void> {
    if (!editing) return
    try {
      await window.api.sources.update(editing.id, { name: editing.name, url: editing.url })
      setEditing(null)
      await refreshAll()
      notify('已保存修改', 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }

  async function toggle(source: ConfigSource, enabled: boolean): Promise<void> {
    await window.api.sources.update(source.id, { enabled })
    await refreshAll()
  }

  async function detectPlayers(): Promise<void> {
    setDetecting(true)
    try {
      setPlayers(await window.api.player.detect())
    } finally {
      setDetecting(false)
    }
  }

  async function testDanmaku(): Promise<void> {
    setDmTesting(true)
    setDmTestMsg('')
    try {
      const res = await window.api.danmaku.test(draft?.danmakuApiBase ?? '')
      setDmTestMsg(`${res.ok ? '✓' : '✗'} ${res.message}（${res.ms}ms）`)
    } catch (err) {
      setDmTestMsg(`✗ 测试失败：${(err as Error).message}`)
    } finally {
      setDmTesting(false)
    }
  }

  async function checkUpdate(): Promise<void> {
    setUpdate({ status: 'checking' })
    try {
      setUpdate(await window.api.checkForUpdate())
    } catch {
      setUpdate({ status: 'error', message: '检查更新失败，请稍后重试' })
    }
  }

  async function saveTextDraft(): Promise<void> {
    if (!settings || !draft) return
    await updateSettings({
      concurrency: draft.concurrency,
      timeout: draft.timeout,
      userAgent: draft.userAgent,
      externalPlayer: {
        ...settings.externalPlayer,
        command: draft.playerCommand,
        args: draft.playerArgs.split(/\s+/).filter(Boolean)
      },
      danmaku: {
        ...settings.danmaku,
        apiBase: draft.danmakuApiBase.trim()
      }
    })
  }

  const tabs: Array<{ id: SettingsTab; label: string; count?: number }> = [
    { id: 'sources', label: '配置源', count: sources.length || undefined },
    { id: 'playback', label: '播放与弹幕' },
    { id: 'general', label: '通用与外观' },
    { id: 'about', label: '关于' }
  ]

  return (
    <div className="page">
      <div className="settings-shell">
        <div className="page-head">
          <div>
            <div className="page-title">设置</div>
            <div className="page-sub">管理配置源、弹幕与播放器偏好</div>
          </div>
          <div className="settings-tabs" role="tablist" aria-label="设置分类">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                className={`settings-tab${tab === t.id ? ' active' : ''}`}
                onClick={() => setTab(t.id)}
              >
                <span>{t.label}</span>
                {t.count ? <span className="settings-tab-count">{t.count}</span> : null}
              </button>
            ))}
          </div>
        </div>

        {tab === 'sources' ? (
          <div className="settings-stack">
            <section className="setting-group">
              <div className="section-head">
                <div className="section-title">添加配置源</div>
                <div className="section-more hstack" style={{ gap: 10 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void useApp.getState().syncAll()}
                  >
                    <Icon name="refresh" size={13} /> 同步全部
                  </button>
                </div>
              </div>
              <div className="panel">
                <div className="form-row">
                  <div className="field" style={{ flex: '0 0 168px' }}>
                    <label>名称（可选）</label>
                    <input
                      className="input"
                      value={name}
                      placeholder="留空用配置内名称"
                      onChange={(e) => setName(e.target.value)}
                    />
                  </div>
                  <div className="field grow">
                    <label>订阅地址 / 本地文件路径</label>
                    <input
                      className="input"
                      value={url}
                      placeholder="https://example.com/tvbox.json 或 D:\config\api.json"
                      onChange={(e) => setUrl(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void add()
                      }}
                    />
                  </div>
                  <button type="button" className="btn" onClick={() => void pick()}>
                    选择文件…
                  </button>
                  <button type="button" className="btn btn-primary" disabled={adding} onClick={() => void add()}>
                    {adding ? <span className="spin" /> : '+'} 添加
                  </button>
                </div>
              </div>
            </section>

            <div className="settings-stack">
              <section className="setting-group">
                <div className="section-head">
                  <div className="section-title">已添加配置源</div>
                  <div className="section-more">共 {sources.length} 个</div>
                </div>
                <div className="panel">
                  <div className="list">
                    {sources.map((source) => (
                      <div className="list-row" key={source.id}>
                        <Switch
                          checked={source.enabled}
                          onChange={(v) => void toggle(source, v)}
                          title="启用 / 停用该配置源"
                        />
                        {editing?.id === source.id ? (
                          <>
                            <div className="field grow">
                              <input
                                className="input"
                                value={editing.name}
                                placeholder="名称"
                                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                              />
                            </div>
                            <div className="field grow" style={{ flex: 2 }}>
                              <input
                                className="input"
                                value={editing.url}
                                onChange={(e) => setEditing({ ...editing, url: e.target.value })}
                              />
                            </div>
                            <button type="button" className="btn btn-sm btn-primary" onClick={() => void saveEdit()}>
                              保存
                            </button>
                            <button type="button" className="btn btn-sm" onClick={() => setEditing(null)}>
                              取消
                            </button>
                          </>
                        ) : (
                          <>
                            <div className="list-row-main">
                              <div className="list-row-title">
                                <span className="truncate">{source.name}</span>
                                <span className="tag tag-outline">{source.kind === 'url' ? '订阅' : '本地'}</span>
                                {source.error ? <span className="tag tag-danger">异常</span> : null}
                              </div>
                              <div className="list-row-sub truncate" title={source.url}>
                                {source.url}
                              </div>
                            </div>
                            <span className="fs-12 text-3 nowrap">
                              站点 {source.siteCount} · 直播 {source.liveCount}
                            </span>
                            <span className="fs-12 text-3 nowrap">{relativeTime(source.lastSync)}</span>
                            <div className="list-row-actions">
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={Boolean(syncing[source.id])}
                                onClick={() => void syncSource(source.id)}
                              >
                                {syncing[source.id] ? <span className="spin" /> : <Icon name="refresh" size={13} />} 同步
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => setEditing({ id: source.id, name: source.name, url: source.url })}
                              >
                                编辑
                              </button>
                              <button type="button" className="btn btn-sm btn-danger" onClick={() => setRemoveTarget(source)}>
                                删除
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    ))}

                    {!sources.length ? (
                      <div className="empty" style={{ padding: 24 }}>
                        <div className="empty-desc">还没有配置源，用上面的表单添加一个吧。</div>
                      </div>
                    ) : null}
                  </div>
                </div>

                {sources.some((s) => s.error) ? (
                  <div className="banner banner-warn" style={{ marginTop: 12 }}>
                    <b>同步失败详情：</b>
                    {sources
                      .filter((s) => s.error)
                      .map((s) => `${s.name}：${s.error}`)
                      .join('　|　')}
                  </div>
                ) : null}
              </section>

            </div>
          </div>
        ) : null}

        {tab === 'playback' && settings && draft ? (
          <div className="settings-stack">
            <section className="setting-group">
              <div className="section-head">
                <div className="section-title">播放控制</div>
                <div className="section-more">内置播放器行为偏好</div>
              </div>
              <div className="panel">
                <div className="setting-row">
                  <div className="setting-row-info">
                    <div className="setting-row-title">播完自动连播下一集</div>
                    <div className="setting-row-desc">
                      当前集播放结束后在画面右下角倒计时 3 秒自动切换下一集，可随时取消或立即播放
                    </div>
                  </div>
                  <div className="setting-row-ctrl">
                    <Switch
                      checked={settings.autoPlayNext ?? true}
                      onChange={(next) => void updateSettings({ autoPlayNext: next })}
                    />
                  </div>
                </div>
                <div className="setting-row">
                  <div className="setting-row-info">
                    <div className="setting-row-title">自动过滤插播切片广告</div>
                    <div className="setting-row-desc">
                      自动识别并剔除正片前或正片中插播的独立广告分片（画面内嵌水印/跑马灯暂无法去除）
                    </div>
                  </div>
                  <div className="setting-row-ctrl">
                    <Switch
                      checked={settings.filterAds ?? true}
                      onChange={(next) => void updateSettings({ filterAds: next })}
                    />
                  </div>
                </div>

                {/* 广告过滤高级配置（仅主开关开启时展示） */}
                {settings.filterAds !== false && (
                  <>
                    <div className="setting-row" style={{ paddingLeft: 16, borderLeft: '3px solid var(--border)' }}>
                      <div className="setting-row-info">
                        <div className="setting-row-title">域名规则</div>
                        <div className="setting-row-desc">URL 含已知广告域名时自动拦截</div>
                      </div>
                      <div className="setting-row-ctrl">
                        <Switch
                          checked={settings.adFilterConfig?.enableDomainRule ?? true}
                          onChange={(next) => void updateSettings({
                            adFilterConfig: {
                              enableDomainRule: next,
                              enableHeuristicRule: settings.adFilterConfig?.enableHeuristicRule ?? true,
                              customAdDomains: settings.adFilterConfig?.customAdDomains ?? [],
                              customSafeDomains: settings.adFilterConfig?.customSafeDomains ?? [],
                              maxAutoSkipDuration: settings.adFilterConfig?.maxAutoSkipDuration ?? 180,
                              maxRemovalRatio: settings.adFilterConfig?.maxRemovalRatio ?? 0.35
                            }
                          })}
                        />
                      </div>
                    </div>
                    <div className="setting-row" style={{ paddingLeft: 16, borderLeft: '3px solid var(--border)' }}>
                      <div className="setting-row-info">
                        <div className="setting-row-title">启发式分组规则</div>
                        <div className="setting-row-desc">异目录短分组/固定时长短尾切片自动判定为广告</div>
                      </div>
                      <div className="setting-row-ctrl">
                        <Switch
                          checked={settings.adFilterConfig?.enableHeuristicRule ?? true}
                          onChange={(next) => void updateSettings({
                            adFilterConfig: {
                              enableDomainRule: settings.adFilterConfig?.enableDomainRule ?? true,
                              enableHeuristicRule: next,
                              customAdDomains: settings.adFilterConfig?.customAdDomains ?? [],
                              customSafeDomains: settings.adFilterConfig?.customSafeDomains ?? [],
                              maxAutoSkipDuration: settings.adFilterConfig?.maxAutoSkipDuration ?? 180,
                              maxRemovalRatio: settings.adFilterConfig?.maxRemovalRatio ?? 0.35
                            }
                          })}
                        />
                      </div>
                    </div>
                    <div className="setting-row" style={{ paddingLeft: 16, borderLeft: '3px solid var(--border)' }}>
                      <div className="setting-row-info">
                        <div className="setting-row-title">自定义广告域名</div>
                        <div className="setting-row-desc">每行一个域名或子串（如 example-ad.com），命中后自动过滤</div>
                      </div>
                      <div className="setting-row-ctrl" style={{ flexDirection: 'column', gap: 8 }}>
                        <textarea
                          className="setting-textarea"
                          rows={3}
                          placeholder={"example-ad.com\ngdt.baidu.com"}
                          defaultValue={(settings.adFilterConfig?.customAdDomains ?? []).join('\n')}
                          onBlur={(e) => {
                            const domains = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean)
                            void updateSettings({
                              adFilterConfig: {
                                enableDomainRule: settings.adFilterConfig?.enableDomainRule ?? true,
                                enableHeuristicRule: settings.adFilterConfig?.enableHeuristicRule ?? true,
                                customAdDomains: domains,
                                customSafeDomains: settings.adFilterConfig?.customSafeDomains ?? [],
                                maxAutoSkipDuration: settings.adFilterConfig?.maxAutoSkipDuration ?? 180,
                                maxRemovalRatio: settings.adFilterConfig?.maxRemovalRatio ?? 0.35
                              }
                            })
                          }}
                        />
                      </div>
                    </div>
                    <div className="setting-row" style={{ paddingLeft: 16, borderLeft: '3px solid var(--border)' }}>
                      <div className="setting-row-info">
                        <div className="setting-row-title">白名单域名</div>
                        <div className="setting-row-desc">每行一个域名或子串，命中后不执行任何广告过滤</div>
                      </div>
                      <div className="setting-row-ctrl" style={{ flexDirection: 'column', gap: 8 }}>
                        <textarea
                          className="setting-textarea"
                          rows={3}
                          placeholder={"ffzy.myqcloud.com\nalicdn.com"}
                          defaultValue={(settings.adFilterConfig?.customSafeDomains ?? []).join('\n')}
                          onBlur={(e) => {
                            const domains = e.target.value.split('\n').map((s) => s.trim()).filter(Boolean)
                            void updateSettings({
                              adFilterConfig: {
                                enableDomainRule: settings.adFilterConfig?.enableDomainRule ?? true,
                                enableHeuristicRule: settings.adFilterConfig?.enableHeuristicRule ?? true,
                                customAdDomains: settings.adFilterConfig?.customAdDomains ?? [],
                                customSafeDomains: domains,
                                maxAutoSkipDuration: settings.adFilterConfig?.maxAutoSkipDuration ?? 180,
                                maxRemovalRatio: settings.adFilterConfig?.maxRemovalRatio ?? 0.35
                              }
                            })
                          }}
                        />
                      </div>
                    </div>
                  </>
                )}
              </div>
            </section>

            <section className="setting-group">
              <div className="section-head">
                <div className="section-title">弹幕</div>
                <div className="section-more">内置腾讯 / B站 / 爱奇艺 / 优酷直连</div>
              </div>
              <div className="panel">
                <div className="setting-row">
                  <div className="setting-row-info">
                    <div className="setting-row-title">开启弹幕功能</div>
                    <div className="setting-row-desc">
                      默认关闭，不自动读取弹幕；手动开启后点播将自动匹配并展示弹幕，也可随时关闭与调节样式
                    </div>
                  </div>
                  <div className="setting-row-ctrl">
                    <Switch
                      checked={settings.danmaku?.enabled ?? false}
                      onChange={(next) =>
                        void updateSettings({ danmaku: { ...settings.danmaku, enabled: next } })
                      }
                    />
                  </div>
                </div>

                <div className="setting-row setting-row-block">
                  <div className="setting-row-info">
                    <div className="setting-row-title">自定义弹幕接口地址（可选）</div>
                    <div className="setting-row-desc">
                      留空则自动匹配内置多平台弹幕；如需补充海外或冷门剧集，可填入兼容弹弹play v2 的接口地址
                    </div>
                  </div>
                  <div className="hstack" style={{ gap: 8, width: '100%' }}>
                    <input
                      className="input mono grow"
                      placeholder="留空使用内置多平台弹幕；例如 https://your-danmu-api/TOKEN"
                      value={draft.danmakuApiBase}
                      onChange={(e) => setDraft({ ...draft, danmakuApiBase: e.target.value })}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={dmTesting}
                      onClick={() => void testDanmaku()}
                    >
                      {dmTesting ? <span className="spin" /> : null} 测试弹幕源
                    </button>
                  </div>
                  {dmTestMsg ? <div className="field-hint">{dmTestMsg}</div> : null}
                </div>
              </div>
            </section>

            <section className="setting-group">
              <div className="section-head">
                <div className="section-title">外部播放器</div>
                <div className="section-more">遇到内置播放器不支持的格式时一键唤起</div>
              </div>
              <div className="panel">
                <div className="setting-row setting-row-block">
                  <div className="setting-row-info">
                    <div className="setting-row-title">播放器可执行路径</div>
                    <div className="setting-row-desc">留空时按 PotPlayer → mpv → VLC 顺序自动探测</div>
                  </div>
                  <div className="hstack" style={{ gap: 8, width: '100%' }}>
                    <input
                      className="input mono grow"
                      placeholder="留空则自动探测 PotPlayer / mpv / VLC"
                      value={draft.playerCommand}
                      onChange={(e) => setDraft({ ...draft, playerCommand: e.target.value })}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={detecting}
                      onClick={() => void detectPlayers()}
                    >
                      {detecting ? <span className="spin" /> : <Icon name="search" size={14} />} 检测本机播放器
                    </button>
                  </div>
                  {players ? (
                    players.length ? (
                      <div className="list setting-sublist">
                        {players.map((p) => (
                          <div className="list-row" key={p.path}>
                            <div className="list-row-main">
                              <div className="list-row-title">
                                {p.name}
                                {p.source === 'registry' ? (
                                  <span className="tag tag-outline">系统默认打开方式</span>
                                ) : null}
                              </div>
                              <div className="list-row-sub mono truncate" title={p.path}>
                                {p.path}
                              </div>
                            </div>
                            {settings.externalPlayer.command === p.path ? (
                              <span className="tag tag-success">已选</span>
                            ) : (
                              <button
                                type="button"
                                className="btn btn-sm"
                                onClick={() => {
                                  setDraft({ ...draft, playerCommand: p.path })
                                  void updateSettings({
                                    externalPlayer: { ...settings.externalPlayer, command: p.path }
                                  })
                                }}
                              >
                                用这个
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="field-hint">
                        未在常见安装路径或 .mkv/.mp4 系统关联中检测到播放器，请手动填入可执行文件路径
                      </div>
                    )
                  ) : null}
                </div>

                <div className="setting-row">
                  <div className="setting-row-info">
                    <div className="setting-row-title">启动参数模板</div>
                    <div className="setting-row-desc">
                      用 <span className="mono">{'{url}'}</span> 代表播放地址，多参数以空格分隔
                    </div>
                  </div>
                  <div className="setting-row-ctrl" style={{ width: 260 }}>
                    <input
                      className="input mono"
                      value={draft.playerArgs}
                      onChange={(e) => setDraft({ ...draft, playerArgs: e.target.value })}
                    />
                  </div>
                </div>
              </div>
            </section>
          </div>
        ) : null}

        {tab === 'general' && settings && draft ? (
          <div className="settings-stack">
            <section className="setting-group">
              <div className="section-head">
                <div className="section-title">外观</div>
                <div className="section-more">修改后即时生效</div>
              </div>
              <div className="panel">
                <div className="setting-row">
                  <div className="setting-row-info">
                    <div className="setting-row-title">外观主题</div>
                    <div className="setting-row-desc">切换浅色、深色或跟随系统自动适配</div>
                  </div>
                  <div className="setting-row-ctrl">
                    <div className="chips">
                      {(
                        [
                          ['system', '跟随系统'],
                          ['light', '浅色'],
                          ['dark', '深色']
                        ] as const
                      ).map(([mode, label]) => (
                        <button
                          key={mode}
                          type="button"
                          className={`chip${(settings.theme ?? 'system') === mode ? ' active' : ''}`}
                          onClick={(e) => switchThemeWithRipple(mode, e)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="setting-row">
                  <div className="setting-row-info">
                    <div className="setting-row-title">界面密度</div>
                    <div className="setting-row-desc">控制列表间距与海报卡片尺寸</div>
                  </div>
                  <div className="setting-row-ctrl" style={{ width: 180 }}>
                    <select
                      className="input"
                      value={settings.density}
                      onChange={(e) =>
                        void updateSettings({ density: e.target.value as AppSettings['density'] })
                      }
                    >
                      <option value="compact">紧凑（推荐）</option>
                      <option value="comfortable">宽松</option>
                    </select>
                  </div>
                </div>

                <div className="setting-row">
                  <div className="setting-row-info">
                    <div className="setting-row-title">强调色</div>
                    <div className="setting-row-desc">用于主按钮、选中标签与播放器主题色</div>
                  </div>
                  <div className="setting-row-ctrl hstack" style={{ gap: 8 }}>
                    <input
                      className="input"
                      type="color"
                      style={{ width: 44, height: 32, padding: 2 }}
                      value={settings.accent}
                      onChange={(e) => void updateSettings({ accent: e.target.value })}
                    />
                    <span className="mono fs-12 text-2">{settings.accent}</span>
                  </div>
                </div>
              </div>
            </section>

            <section className="setting-group">
              <div className="section-head">
                <div className="section-title">搜索与网络</div>
                <div className="section-more">站点抓取并发与请求超时</div>
              </div>
              <div className="panel">
                <div className="setting-row">
                  <div className="setting-row-info">
                    <div className="setting-row-title">聚合搜索并发数</div>
                    <div className="setting-row-desc">同时搜索的站点数，设太高容易被站点限流（1–32）</div>
                  </div>
                  <div className="setting-row-ctrl" style={{ width: 110 }}>
                    <input
                      className="input"
                      type="number"
                      min={1}
                      max={32}
                      value={draft.concurrency}
                      onChange={(e) =>
                        setDraft({ ...draft, concurrency: clampInt(e.target.value, 1, 32, 8) })
                      }
                    />
                  </div>
                </div>

                <div className="setting-row">
                  <div className="setting-row-info">
                    <div className="setting-row-title">请求超时（秒）</div>
                    <div className="setting-row-desc">单个站点最长等待时间，单位秒（3–120）</div>
                  </div>
                  <div className="setting-row-ctrl" style={{ width: 110 }}>
                    <input
                      className="input"
                      type="number"
                      min={3}
                      max={120}
                      value={draft.timeout}
                      onChange={(e) =>
                        setDraft({ ...draft, timeout: clampInt(e.target.value, 3, 120, 20) })
                      }
                    />
                  </div>
                </div>

                <div className="setting-row setting-row-block">
                  <div className="setting-row-info">
                    <div className="setting-row-title">User-Agent</div>
                    <div className="setting-row-desc">部分站点会校验请求头 UA，访问异常时可调整</div>
                  </div>
                  <input
                    className="input mono"
                    style={{ width: '100%' }}
                    value={draft.userAgent}
                    onChange={(e) => setDraft({ ...draft, userAgent: e.target.value })}
                  />
                </div>
              </div>
            </section>
          </div>
        ) : null}

        {tab === 'about' ? (
          <div className="settings-stack">
            <section className="setting-group">
              <div className="section-head">
                <div className="section-title">关于 TVBox Desktop</div>
              </div>
              <div className="panel">
                <div className="kv">
                  <div className="kv-key">版本</div>
                  <div className="kv-value mono">v{info?.version ?? '—'}</div>
                </div>
                <div className="kv">
                  <div className="kv-key">平台</div>
                  <div className="kv-value mono">{info?.platform ?? '—'}</div>
                </div>
                <div className="kv">
                  <div className="kv-key">外壳框架</div>
                  <div className="kv-value mono">
                    {info?.runtime?.shell ?? 'Tauri v2'}
                    {info?.runtime?.shellVersion ? ` v${info.runtime.shellVersion}` : ''}
                  </div>
                </div>
                <div className="kv">
                  <div className="kv-key">WebView</div>
                  <div className="kv-value mono">{info?.runtime?.webview ?? '系统 WebView2'}</div>
                </div>
                <div className="kv">
                  <div className="kv-key">后端</div>
                  <div className="kv-value mono">{info?.runtime?.backend ?? 'Rust'}</div>
                </div>
                <div className="kv">
                  <div className="kv-key">数据目录</div>
                  <div className="kv-value mono truncate" title={info?.userData}>
                    {info?.userData ?? '—'}
                  </div>
                </div>
                <div className="setting-row">
                  <div className="setting-row-info">
                    <div className="setting-row-title">应用更新</div>
                    <div className="setting-row-desc" role="status">{update && describeUpdate(update)}</div>
                  </div>
                  <div className="setting-row-ctrl hstack">
                    <button type="button" className="btn btn-sm" disabled={checkingUpdate} onClick={() => void checkUpdate()}>
                      {checkingUpdate ? <span className="spin" /> : <Icon name="refresh" size={13} />} 检查更新
                    </button>
                    {update?.status === 'available' ? (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => void window.api.openExternal(update.releaseUrl).catch(() => notify('无法打开 GitHub 发布页', 'danger'))}
                      >
                        <Icon name="external" size={13} /> 查看发布页
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>
              <div className="banner banner-info" style={{ marginTop: 12 }}>
                本软件仅作本地播放与配置解析，不存储、不提供、不分发任何音视频内容；请自行添加合法的配置源。
              </div>
            </section>

            <section className="setting-group">
              <div className="section-head">
                <div className="section-title">架构分层</div>
                <div className="section-subtitle" style={{ fontSize: 12, color: 'var(--text-2)', marginTop: 4 }}>
                  渲染层 → 桥接层 → Rust 业务与原生层 → 数据层
                </div>
              </div>
              <div className="panel" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {(info?.architecture ?? []).map((layer, idx) => (
                  <div key={layer.layer} style={{ borderLeft: '3px solid var(--accent, #2563EB)', paddingLeft: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
                      <span className="fs-13 text-2 mono">{String(idx + 1).padStart(2, '0')}</span>
                      <strong style={{ fontSize: 13 }}>{layer.layer}</strong>
                      <span className="mono" style={{ fontSize: 12, color: 'var(--text-2)' }}>{layer.tech}</span>
                    </div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-2)', marginTop: 2 }}>{layer.path}</div>
                    <div style={{ fontSize: 12, marginTop: 4, color: 'var(--text-1)' }}>{layer.desc}</div>
                  </div>
                ))}
                {!info?.architecture?.length ? (
                  <div className="text-2" style={{ fontSize: 12 }}>架构信息暂未返回</div>
                ) : null}
              </div>
            </section>

            <section className="setting-group">
              <div className="section-head">
                <div className="section-title">开源组件</div>
              </div>
              <div className="panel">
                <div className="kv">
                  <div className="kv-key">UI / 渲染</div>
                  <div className="kv-value">React 19 · React Router 7 · Zustand · Vite</div>
                </div>
                <div className="kv">
                  <div className="kv-key">桌面外壳</div>
                  <div className="kv-value">Tauri v2 · tauri-plugin-opener / dialog / clipboard-manager / window-state</div>
                </div>
                <div className="kv">
                  <div className="kv-key">播放器 / 媒体</div>
                  <div className="kv-value">ArtPlayer · artplayer-plugin-danmuku · hls.js</div>
                </div>
                <div className="kv">
                  <div className="kv-key">解析 / 网络</div>
                  <div className="kv-value">scraper · encoding_rs · reqwest · hyper (全 Rust)</div>
                </div>
                <div className="kv">
                  <div className="kv-key">运行时</div>
                  <div className="kv-value">Rust (tokio) · TypeScript · 系统 WebView2</div>
                </div>
              </div>
            </section>
          </div>
        ) : null}

        {textDirty && (tab === 'playback' || tab === 'general') && settings ? (
          <div className="setting-savebar">
            <span className="fs-13 text-2">有未保存的文本/数值修改</span>
            <div className="hstack" style={{ gap: 8 }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setDraft(toTextDraft(settings))}
              >
                放弃
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void saveTextDraft()}
              >
                保存修改
              </button>
            </div>
          </div>
        ) : null}
      </div>
      {removeTarget ? (
        <ConfirmModal
          title="删除配置源"
          desc={`确定要删除配置源「${removeTarget.name}」吗？该操作不影响磁盘上的原始文件。`}
          confirmLabel="删除"
          onConfirm={() => void remove(removeTarget)}
          onCancel={() => setRemoveTarget(null)}
        />
      ) : null}
    </div>
  )
}

function describeUpdate(update: UpdateState): string {
  switch (update.status) {
    case 'checking':
      return '正在检查更新…'
    case 'available':
      return `发现新版本 v${update.version}`
    case 'up-to-date':
      return `暂无可用更新，最新发布版本为 v${update.version}`
    case 'no-release':
      return 'GitHub 暂无正式发布版本'
    case 'error':
      return update.message
  }
}

function clampInt(value: string, min: number, max: number, fallback: number): number {
  const n = Number.parseInt(value, 10)
  if (Number.isNaN(n)) return fallback
  return Math.max(min, Math.min(max, n))
}

/** 从文件路径猜一个名字，省得用户手打 */
function guessName(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? '配置'
  return base.replace(/\.(json|txt)$/i, '')
}
