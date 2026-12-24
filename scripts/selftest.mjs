/**
 * `npm run selftest` 启动的端到端测试，使用隔离的 Electron 实例和本地桩数据。
 */
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { createStub, DEFAULT_BASE, fixtureUrls, listen, state } from './stub-server.mjs'

const [, , runDir, port] = process.argv
if (!process.send || !runDir || !/^\d+$/.test(port ?? '')) {
  throw new Error('请运行 npm run selftest 启动独立的自检实例')
}
const profile = join(runDir, 'data')
const rendererUrl = pathToFileURL(join(runDir, 'out', 'renderer', 'index.html')).href

async function findPage() {
  const deadline = Date.now() + 30_000
  let urls = []
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1000)
      })
      const targets = (await response.json()).filter((t) => t.type === 'page')
      urls = targets.map((t) => t.url)
      const page = targets.find((t) => t.url.split('#')[0] === rendererUrl)
      if (page?.webSocketDebuggerUrl) return page
    } catch {
      // 等 Chromium 加载页面。
    }
    await sleep(200)
  }
  throw new Error(`未找到独立的自检页面 ${rendererUrl}（发现 ${urls.join('、') || '无页面'}）`)
}

const page = await findPage()
const ws = new WebSocket(page.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
const pageErrors = []

function send(method, params = {}) {
  const msgId = ++id
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`CDP 请求超时 ${method}`)), 45_000)
    function finish(error, result) {
      clearTimeout(timer)
      pending.delete(msgId)
      if (error) reject(error)
      else resolve(result)
    }
    pending.set(msgId, finish)
    try {
      ws.send(JSON.stringify({ id: msgId, method, params }))
    } catch (err) {
      finish(err)
    }
  })
}

/**
 * 这些报错是浏览器媒体规范本身产生的噪声，不是应用的问题：
 * - play() 被新的 load() 打断 / 元素被移出文档：切线路、翻集、热更新重载都会触发它，
 *   是 HTMLMediaElement 的既定行为（见 https://goo.gl/LdLk22）。
 * 不滤掉的话自检结果会随「跑之前改没改过代码」漂移。
 */
const BENIGN_ERROR = /AbortError: The play\(\) request was interrupted/i
const recordError = (text) => {
  if (BENIGN_ERROR.test(text)) return
  pageErrors.push(text)
}

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  pending.get(msg.id)?.(msg.error ? new Error(msg.error.message) : null, msg.result)
  if (msg.method === 'Runtime.exceptionThrown') {
    recordError(
      msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text
    )
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    recordError('[console.error] ' + msg.params.args.map((a) => a.value ?? a.description).join(' '))
  }
})
ws.addEventListener('close', () => {
  for (const finish of pending.values()) finish(new Error('自检页面的 CDP 已断开'))
})

await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
await send('Runtime.enable')

// 窗口被遮挡 / 最小化时 document.visibilityState 是 hidden，rAF 与 IntersectionObserver
// 会被完全节流（一次回调都不发）。「滚到底自动加载」这类断言依赖渲染帧，不先把页面
// 弄成可见 + 聚焦，测出来永远是「没反应」。
await send('Page.enable')
await send('Page.bringToFront')
await send('Page.setWebLifecycleState', { state: 'active' })
try {
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
} catch {
  // 老版本 Chromium 没有这个域，忽略
}

const evalJs = async (expr, userGesture = false) => {
  const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true, userGesture })
  if (res?.exceptionDetails) return `THREW: ${res.exceptionDetails.exception?.description}`
  return res?.result?.value
}

/**
 * 轮询等某个表达式的值满足条件（默认最多 12s），返回最后读到的值。
 * 搜索结果是一条条推过来的、详情页要等主进程解析，死等固定毫秒数会在
 * 机器慢一点或被别的进程抢 IO 时假失败。
 */
const waitFor = async (expr, ok, timeout = 12000) => {
  const deadline = Date.now() + timeout
  let value = await evalJs(expr)
  while (!ok(value) && Date.now() < deadline) {
    await sleep(200)
    value = await evalJs(expr)
  }
  return value
}

/**
 * 切到指定路由。给了 expect 时会轮询等标题变成期望值（最多 5s），
 * 而不是死等固定 800ms —— 渲染慢一点就误报「实际是上一个页面」。
 */
const goto = async (hash, expect) => {
  const readTitle =
    "document.querySelector('.page-title')?.textContent?.trim() ?? document.querySelector('h1')?.textContent?.trim() ?? ''"
  const deadline = Date.now() + 8000
  let title = ''
  for (;;) {
    // 每次都重设一次 hash：渲染进程正忙时偶尔会漏掉第一次导航（表现为
    // 「上一个页面还留在屏幕上」的假失败）。hash 没变时不会触发 hashchange，
    // 所以重复设置是安全的。
    await evalJs(`location.hash = ${JSON.stringify(hash)}`)
    await sleep(200)
    title = await evalJs(readTitle)
    if (!expect || title === expect || Date.now() > deadline) break
  }
  return {
    title,
    rows: await evalJs("document.querySelectorAll('.list-row').length")
  }
}

const checks = []
const check = (name, actual, expected) => {
  const pass = typeof expected === 'function' ? expected(actual) : JSON.stringify(actual) === JSON.stringify(expected)
  checks.push({ name, pass, actual })
  console.log(`  ${pass ? '✓' : '✗'} ${name}${pass ? '' : `  实际 ${JSON.stringify(actual)}`}`)
}

async function waitForExternalUrl(expectedUrl) {
  const deadline = Date.now() + 2000
  let openedUrl = ''
  do {
    openedUrl = await readFile(join(runDir, 'opened-external-url.txt'), 'utf8').catch(() => '')
    if (openedUrl === expectedUrl) break
    await sleep(50)
  } while (Date.now() < deadline)
  return openedUrl
}

const isIsolatedPage = (target) => target?.url === rendererUrl && target.userData === profile
const target = await waitFor(
  `window.api?.info().then(({ userData }) => ({ url: location.href.split('#')[0], userData }))`,
  isIsolatedPage,
  8000
)
if (!isIsolatedPage(target)) throw new Error('自检页面或数据目录与独立实例不匹配，已停止')
if ((await evalJs('window.api.sources.list().then(sources => sources.length)')) !== 0) {
  throw new Error('独立实例中已存在配置源，已停止自检')
}

const startupRelease = JSON.parse(await readFile(join(runDir, 'github-release.json'), 'utf8')).body.tag_name
const startupToastText = "document.querySelector('.toast-update .toast-text')?.textContent ?? ''"
const startupMessage = `发现新版本 ${startupRelease}`
check('启动时自动检查并提示新版本', await waitFor(startupToastText, (v) => v === startupMessage, 8000), startupMessage)
await sleep(6200)
check('更新提示超过普通 Toast 的显示时长后仍保留', await evalJs(startupToastText), startupMessage)
await evalJs("document.querySelector('.toast-update button')?.click()")
const startupReleaseUrl = `https://github.com/Guobamao/tvbox-desktop/releases/tag/${startupRelease}`
check('启动提示可以打开对应的发布页', await waitForExternalUrl(startupReleaseUrl), startupReleaseUrl)
check('打开发布页后仍保留提示', await evalJs(startupToastText), startupMessage)
await evalJs("document.querySelector('.toast-update [aria-label=\"关闭更新提示\"]')?.click()")
check('手动关闭更新提示', await waitFor(startupToastText, (v) => v === '', 3000), '')
await send('Page.reload')
await waitFor("!!document.querySelector('.topbar')", (v) => v === true, 8000)
check('刷新窗口后同一次启动的提示保持关闭', await evalJs('window.api.startupUpdate()'), null)
const startupUpdateRequests = await readFile(join(runDir, 'github-release-requests.txt'), 'utf8').catch(() => '')
check('每次启动只自动请求一次发布信息', startupUpdateRequests.trim().split('\n').filter(Boolean).length, 1)

const heldSubscriptions = new Map()
const stub = createStub((key, json) => {
  const reply = (siteKey = key) => json({
    sites: [{ key: siteKey, name: siteKey, type: 3, api: `${BASE}/api.php/provide/vod` }]
  })
  const hold = heldSubscriptions.get(key)
  if (hold) {
    heldSubscriptions.delete(key)
    hold(reply)
  } else {
    reply()
  }
})
const { BASE, MEDIA, MEDIA_2, DEAD_MEDIA, POSTER_1, POSTER_2 } = fixtureUrls(await listen(stub, 0))
const DETAIL_URL = `${BASE}/detail/1`
const samplePath = join(runDir, 'selftest-config.json')
const sample = await readFile(new URL('../samples/selftest-config.json', import.meta.url), 'utf8')
await writeFile(samplePath, sample.replaceAll(new URL(DEFAULT_BASE).host, new URL(BASE).host))
await evalJs(`window.api.settings.set(${JSON.stringify({
  danmaku: { apiBase: `${BASE}/danmaku` },
  filterHlsAds: false
})})`)

console.log('\n[1/14] 六个核心路由都能渲染出标题')
for (const [hash, title] of [
  ['#/search', '聚合搜索'],
  ['#/live', '电视直播'],
  ['#/library', '收藏与历史'],
  ['#/sites', '影视源'],
  ['#/netdisk', '网盘账号'],
  ['#/settings', '设置']
]) {
  const got = await goto(hash, title)
  check(`${hash} → ${title}`, got.title, title)
}

console.log('\n[2/13] 添加本地自检配置并同步')
const added = await evalJs(
  `window.api.sources.add({ name: '本地自检', url: ${JSON.stringify(samplePath)}, kind: 'file' }).then(s => JSON.stringify(s))`
)
const sourceId = JSON.parse(added).id
const synced = JSON.parse(
  await evalJs(
    `window.api.sources.sync(${JSON.stringify(sourceId)}).then(s => JSON.stringify({ error: s.error ?? null, siteCount: s.siteCount, liveCount: s.liveCount, parseCount: s.parseCount }))`
  )
)
check('同步无错误', synced.error, null)
check('解析出 8 个站点', synced.siteCount, 8)
check('解析出 2 个直播源', synced.liveCount, 2)
check('解析出 1 个解析接口', synced.parseCount, 1)

// 通过 IPC 添加桩源后，刷新页面让渲染进程重新读取订阅和站点。
pageErrors.length = 0
await send('Page.reload')
await waitFor("!!document.querySelector('.topbar')", (v) => v === true, 8000)

console.log('\n[3/13] 站点类型归一化')
const sites = JSON.parse(
  await evalJs(
    `window.api.sites.list().then(l => JSON.stringify(Object.fromEntries(l.map(s => [s.key, { type: s.type, searchable: s.searchable, unsupported: s.unsupported ?? null }]))))`
  )
)
check('字符串 cms → type 3', sites.self_cms_base?.type, 3)
check('数字 3 保持 type 3', sites.self_cms_tpl?.type, 3)
check('字符串 html → type 1', sites.self_html_ok?.type, 1)
check('type 3 + csp_Wogg → netdisk_spider', sites.self_wogg?.type, 'netdisk_spider')
check('type 3 + 未适配 csp_* → type 0 且带 unsupported', {
  t: sites.self_jar_unknown?.type,
  hasErr: Boolean(sites.self_jar_unknown?.unsupported)
}, { t: 0, hasErr: true })

console.log('\n[4/13] 连通性测试（本地桩，结果可判定）')
const tests = {}
for (const key of ['self_cms_base', 'self_cms_tpl', 'self_html_ok', 'self_html_bad', 'self_cms_bad']) {
  tests[key] = JSON.parse(await evalJs(`window.api.sites.test(${JSON.stringify(key)}).then(r => JSON.stringify(r))`))
  console.log(`      ${key.padEnd(14)} ${tests[key].ok ? 'OK ' : 'ERR'} ${tests[key].message}`)
}
check('基地址式 CMS 测试通过', tests.self_cms_base.ok, true)
check('CMS 能取到影片名', tests.self_cms_base.sample, '自检影片甲')
check('占位符式 CMS 测试通过', tests.self_cms_tpl.ok, true)
check('网页规则站选择器匹配成功', tests.self_html_ok.ok, true)
check('选择器失效时如实报错', tests.self_html_bad.ok, false)
check('CMS 异常码被识别', tests.self_cms_bad.ok, false)
check('站点自定义请求头被带上', state.lastHeaders?.['x-self-test'], '1')

console.log('\n[5/14] 界面渲染')
await evalJs('location.reload()')
await sleep(2500)
check('影视源页渲染 8 行', (await goto('#/sites')).rows, 8)
await goto('#/')
check(
  '首页顶部栏与来源切换按钮就绪',
  await evalJs("document.querySelectorAll('.home-top-bar').length >= 1 && document.querySelectorAll('.home-top-actions button').length >= 1"),
  true
)
const errorsBeforeUi = pageErrors.length
check('M1 阶段没有 JS 异常 / console.error', pageErrors, [])

console.log('\n[6/13] M2：聚合搜索 → 详情 → 选集 → 播放器')

check(
  '能订阅搜索进度事件',
  await evalJs(`
    (() => {
      window.__progress = []
      if (window.__off) window.__off()
      window.__off = window.api.search.onProgress((p) => {
        window.__progress.push({ site: p.result.siteKey, done: p.done, total: p.total, ok: p.result.ok, count: p.result.list.length })
      })
      return true
    })()
  `),
  true
)

const search = JSON.parse(
  await evalJs(
    `window.api.search.run('自检', { sites: ['self_cms_base','self_cms_tpl','self_html_ok','self_html_bad','self_cms_bad'] })
       .then(r => JSON.stringify(r)).catch(e => JSON.stringify({ error: e.message }))`
  )
)
const seen = JSON.parse(await evalJs('JSON.stringify(window.__progress)'))
await evalJs('window.__off && window.__off()')

check('搜索覆盖 5 个站点', search.total, 5)
check('返回 5 份站点结果', search.results?.length, 5)
const byKey = Object.fromEntries((search.results ?? []).map((r) => [r.siteKey, r]))

/** 原始命中里的全部片名（未合并、未过滤） */
const rawNames = (search.results ?? []).flatMap((r) => r.list.map((v) => v.vod_name))
// 搜索时桩会额外塞两条解说条目，所以能返回数据的站点各有 4 条；
// 界面上应该只剩 2 张卡（解说被挡掉了）。
check('苹果CMS 搜到 4 条（含 2 条解说）', byKey.self_cms_base?.list?.length, 4)
check('占位符式 CMS 搜到 4 条（含 2 条解说）', byKey.self_cms_tpl?.list?.length, 4)
check('网页规则站搜到 2 条（列表页没有分类字段，桩不放解说）', byKey.self_html_ok?.list?.length, 2)
check('网页规则站取到详情页地址', byKey.self_html_ok?.list?.[0]?.vod_id, DETAIL_URL)
check('网页规则站海报补成绝对地址', byKey.self_html_ok?.list?.[0]?.vod_pic, POSTER_1)
check('异常码站点如实报错', byKey.self_cms_bad?.ok, false)
check('选择器失效站点如实报错', byKey.self_html_bad?.ok, false)
check('进度事件推了 5 次', seen.length, 5)
check('最后一次进度是 5/5', `${seen.at(-1)?.done}/${seen.at(-1)?.total}`, '5/5')
check('进度事件带站点标识', typeof seen.at(-1)?.site, 'string')
check('搜索请求带上了站点自定义请求头', state.lastHeaders?.['x-self-test'], '1')

const cmsDetail = JSON.parse(
  await evalJs(
    `window.api.detail.get('self_cms_base','1').then(d => JSON.stringify({
       name: d.vod_name,
       lines: d.lines.length,
       eps: d.lines.map(l => l.episodes.length),
       lineNames: d.lines.map(l => l.name),
       first: d.lines[0] && d.lines[0].episodes[0],
       content: d.vod_content
     })).catch(e => JSON.stringify({ error: e.message }))`
  )
)
check('CMS 详情取到片名', cmsDetail.name, '自检影片甲')
check('CMS 详情解析出 2 条线路', cmsDetail.lines, 2)
check('两条线路各自的集数解析正确', JSON.stringify(cmsDetail.eps), '[3,2]')
check('线路名解析正确', JSON.stringify(cmsDetail.lineNames), '["自检线路1","自检线路2"]')
check('第一集名称正确', cmsDetail.first?.name, '自检第01集')
check('第一集地址正确', cmsDetail.first?.url, MEDIA)
check('详情带上了简介', /自检简介/.test(cmsDetail.content ?? ''), true)

const htmlDetail = JSON.parse(
  await evalJs(
    `window.api.detail.get('self_html_ok','${DETAIL_URL}').then(d => JSON.stringify({
       name: d.vod_name,
       eps: d.lines[0] && d.lines[0].episodes.length,
       url: d.lines[0] && d.lines[0].episodes[0] && d.lines[0].episodes[0].url,
       content: d.vod_content
     })).catch(e => JSON.stringify({ error: e.message }))`
  )
)
check('网页规则站详情取到片名', htmlDetail.name, '自检影片甲')
check('网页规则站解析出 2 集', htmlDetail.eps, 2)
check('网页规则站剧集地址正确', htmlDetail.url, MEDIA)
check('网页规则站详情取到内容', /网页规则站的详情页/.test(htmlDetail.content ?? ''), true)

const players = JSON.parse(
  await evalJs(
    "window.api.player.detect().then(l => JSON.stringify(l)).catch(e => JSON.stringify({ error: e.message }))"
  )
)
check('外部播放器探测返回数组', Array.isArray(players), true)
console.log(
  '      本机检测到的播放器：' +
    (Array.isArray(players) && players.length
      ? players.map((p) => `${p.name} @ ${p.path}`).join(' | ')
      : '（没有 PotPlayer / mpv / VLC）')
)

await evalJs("location.hash = '#/search?wd=' + encodeURIComponent('自检')")
await waitFor("document.querySelectorAll('.vod-card').length", (v) => v >= 2, 15000)
check('同名影片合并后保留有效卡片（含网盘蜘蛛结果）', await evalJs("document.querySelectorAll('.vod-card').length"), (v) => v >= 2)
check('搜索页给出站点筛选 chips', await evalJs("document.querySelectorAll('.chip').length"), (v) => v >= 4)
// 海报用的是 loading="lazy"：窗口不在前台时 Chromium 不会去加载它，
// 所以这里不去断言 naturalWidth，而是断言「地址正确」且「渲染进程真的能取到这张图」。
check(
  '海报地址都指向真实图床',
  await evalJs(
    "JSON.stringify([...new Set([...document.querySelectorAll('.poster img')].map(i => i.src))].sort())"
  ),
  JSON.stringify([POSTER_1, POSTER_2])
)
check(
  '海报图能从渲染进程取到（CSP 与网络都通）',
  await evalJs(
    `fetch(${JSON.stringify(POSTER_1)}).then(r => r.ok && r.headers.get('content-type').startsWith('image/')).catch(() => false)`
  ),
  true
)

await evalJs("location.hash = '#/detail/self_cms_base/1'")
await waitFor("document.querySelectorAll('.episode').length", (v) => v >= 3)
check('详情页渲染色集按钮', await evalJs("document.querySelectorAll('.episode').length"), 3)
check('详情页有线路切换', await evalJs("document.querySelectorAll('.section .chip').length"), 2)

// 两个结果独立完成，记录短暂显示的 Toast 以便同时检查数量和重复提示。
await evalJs(`(() => {
  const texts = window.selftestPlaybackToasts = []
  const observer = new MutationObserver((records) => {
    for (const { addedNodes } of records) {
      for (const node of addedNodes) {
        const text = node.querySelector?.('.toast-text')?.textContent ?? ''
        if (text) texts.push(text)
      }
    }
  })
  observer.observe(document.querySelector('.toast-wrap'), { childList: true })
  window.stopSelftestPlaybackToasts = () => observer.disconnect()
})()`)
await evalJs("location.hash = '#/play/self_cms_base/1/0/0'")
await waitFor("document.querySelectorAll('.player-stage video').length", (v) => v >= 1, 15000)
check('播放器已挂到页面上', await evalJs("document.querySelectorAll('.art-video-player').length"), 1)
check('播放器里有 video 元素', await evalJs("document.querySelectorAll('.player-stage video').length"), 1)
check('播放页侧栏列出 3 集', await evalJs("document.querySelectorAll('.player-episodes .episode').length"), 3)
check('播放页高亮当前集', await evalJs("document.querySelectorAll('.player-episodes .episode.active').length"), 1)
check(
  '播放页有下一集按钮',
  await evalJs("[...document.querySelectorAll('.player-bar .btn')].some(b => b.textContent.includes('下一集'))"),
  true
)
check(
  '播放地址展示出来了',
  await evalJs("!!document.querySelector('.player-url')?.textContent?.includes('.m3u8')"),
  true
)
check(
  '播放地址做成了可点的小方框（带浏览器打开按钮）',
  await evalJs("!!document.querySelector('button.player-url .player-url-go')"),
  true
)
check(
  '播放页列出了可切换的片源',
  await evalJs("document.querySelectorAll('.chip-source').length"),
  (v) => v >= 2
)
check(
  '当前片源在播放页被高亮',
  await evalJs("document.querySelectorAll('.chip-source.active').length"),
  1
)
const playbackToasts = `window.selftestPlaybackToasts.filter(text => /^已(?:加载 \\d+ 条弹幕|过滤 \\d+ 条广告(?:，过滤时长 [\\d.]+s)?)$/.test(text)).sort()`
const firstToasts = ['已加载 6500 条弹幕', '已过滤 1 条广告，过滤时长 4s']
check('超过 6000 条弹幕完整装载并提示实际数量与过滤时长', await waitFor(
  playbackToasts, (texts) => firstToasts.every((text) => texts.includes(text)), 25000
), firstToasts)
const danmakuButtonText = `Array.from(document.querySelectorAll('.player-bar button'), b => b.textContent.trim())
  .find(text => text.startsWith('弹幕'))`
check('弹幕按钮在匹配完成后只显示弹幕', await waitFor(danmakuButtonText, (text) => text === '弹幕', 2000), '弹幕')
check('点播开始时有弹幕匹配提示', await evalJs("window.selftestPlaybackToasts.includes('正在匹配本集弹幕…')"), true)

// 弹幕匹配弹窗自动定位高亮 & 播放器右侧面板展开/收缩
await evalJs("[...document.querySelectorAll('.player-bar button')].find(b => b.textContent.trim().startsWith('弹幕'))?.click()")
check('打开弹幕匹配弹窗并自动高亮当前已匹配剧目与集数', await waitFor(
  "Boolean(document.querySelector('.modal-card .chip.active') && document.querySelector('.modal-card .episode.active'))",
  (v) => v === true,
  8000
), true)
await evalJs("document.querySelector('.modal-card .modal-head button')?.click()")
await sleep(100)
check('默认展开播放页右侧选集面板', await evalJs("!document.querySelector('.player-layout')?.classList.contains('side-collapsed')"), true)
check('展开状态不显示下方展开选集按钮', await evalJs("!document.querySelector('.player-side-expand')"), true)
await evalJs("document.querySelector('.player-side-collapse')?.click()")
await sleep(120)
check('点击面板右上角按钮后收起右侧选集面板', await evalJs("Boolean(document.querySelector('.player-layout.side-collapsed'))"), true)
check('折叠状态在播放器下方显示展开选集按钮', await evalJs("Boolean(document.querySelector('.player-side-expand'))"), true)
await evalJs("document.querySelector('.player-side-expand')?.click()")
await sleep(120)
check('点击下方展开选集按钮后恢复展开右侧选集面板', await evalJs("!document.querySelector('.player-layout')?.classList.contains('side-collapsed')"), true)

await evalJs("[...document.querySelectorAll('.player-bar button')].find(b => b.textContent.includes('下一集')).click()")
check('下一集复用相同播放地址时提示本集结果', await waitFor(
  playbackToasts, (texts) => texts.includes('已加载 3 条弹幕') && texts.filter((text) => text === firstToasts[1]).length >= 2, 25000
), [...firstToasts, '已加载 3 条弹幕', '已过滤 1 条广告，过滤时长 4s'].sort())
await evalJs("[...document.querySelectorAll('.player-bar button')].find(b => b.textContent.includes('下一集')).click()")
check('本集没有弹幕时仍有结果提示', await waitFor(
  "window.selftestPlaybackToasts.includes('本集未匹配到弹幕')", (value) => value === true, 25000
), true)
await evalJs('window.stopSelftestPlaybackToasts()')

// 播放器手势增强：长按 → 触发 3× 临时倍速、松开恢复；滚轮调音量
await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))")
await sleep(320)
const holdHud = await evalJs(
  `(() => {
     const v = document.querySelector('video')
     const hud = [...document.querySelectorAll('.art-layer')].find((el) => el.textContent?.includes('3×'))
     return JSON.stringify({ rate: v?.playbackRate ?? 0, hud: hud?.textContent?.trim() ?? '', visible: hud ? getComputedStyle(hud).display !== 'none' : false })
   })()`
)
const holdParsed = JSON.parse(holdHud)
check('长按 → 触发 3× 临时倍速并显示 HUD', holdParsed.rate === 3 && holdParsed.visible, true)
await evalJs("window.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }))")
await sleep(80)
check('松开 → 自动恢复 1× 原倍速', await evalJs("document.querySelector('video')?.playbackRate"), 1)
await evalJs("document.querySelector('.art-video-player')?.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))")
await sleep(80)
check('播放器滚轮调节音量并更新 HUD', await evalJs("[...document.querySelectorAll('.art-layer')].some((el) => /音量 \\d+%/.test(el.textContent ?? '') && getComputedStyle(el).display !== 'none')"), true)

const enteredFullscreen = await evalJs("document.querySelector('.art-video-player').requestFullscreen().then(() => true)", true)
check('原生全屏时 Toast 显示在播放器上方', enteredFullscreen === true && await waitFor(`(() => {
  const toast = document.fullscreenElement?.querySelector('.toast')
  if (!toast) return false
  const { x, y, width, height } = toast.getBoundingClientRect()
  return toast.contains(document.elementFromPoint(x + width / 2, y + height / 2))
})()`, (value) => value === true, 5000), true)
if (enteredFullscreen === true) await evalJs('document.exitFullscreen()')

// 播完自动连播下一集（3s 倒计时取消/立即播放）与弹幕剧目绑定持久化/解除绑定
await evalJs("[...document.querySelectorAll('.player-bar button')].find(b => b.textContent.includes('上一集'))?.click()")
await waitFor("location.hash.endsWith('/1') && Boolean(document.querySelector('video'))", (v) => v === true, 8000)
await sleep(200)
await evalJs("document.querySelector('video')?.dispatchEvent(new Event('ended'))")
check('播完后在播放器内显示 3 秒自动连播倒计时浮层', await waitFor(
  "Boolean(document.querySelector('.art-video-player .player-next-toast')?.textContent?.includes('后播放下一集'))",
  (v) => v === true,
  3000
), true)
await evalJs("[...document.querySelectorAll('.player-next-toast button')].find(b => b.textContent.trim() === '取消')?.click()")
await sleep(100)
check('点击取消后收起连播倒计时并留在当前集', await evalJs("!document.querySelector('.player-next-toast') && location.hash.endsWith('/1')"), true)
await evalJs("document.querySelector('video')?.dispatchEvent(new Event('ended'))")
await waitFor("Boolean(document.querySelector('.player-next-toast'))", (v) => v === true, 3000)
await evalJs("[...document.querySelectorAll('.player-next-toast button')].find(b => b.textContent.trim() === '立即播放')?.click()")
check('点击立即播放后跳转至下一集', await waitFor("location.hash.endsWith('/2')", (v) => v === true, 5000), true)

await evalJs("localStorage.removeItem('tvbox_danmaku_locks')")
await evalJs("[...document.querySelectorAll('.player-bar button')].find(b => b.textContent.trim().startsWith('弹幕'))?.click()")
await waitFor("Boolean(document.querySelector('.modal-card .episode'))", (v) => v === true, 8000)
await evalJs("(document.querySelector('.modal-card .episode.active') || document.querySelector('.modal-card .episode'))?.click()")
check('手动选集后持久化弹幕剧目绑定至 localStorage', await waitFor(
  "Object.keys(JSON.parse(localStorage.getItem('tvbox_danmaku_locks') || '{}')).length === 1",
  (v) => v === true,
  5000
), true)
await sleep(120)
if (!(await evalJs("Boolean(document.querySelector('.modal-card'))"))) {
  await evalJs("[...document.querySelectorAll('.player-bar button')].find(b => b.textContent.trim().startsWith('弹幕'))?.click()")
  await waitFor("Boolean(document.querySelector('.modal-card'))", (v) => v === true, 5000)
}
check('弹幕弹窗展示已绑定剧目与解除绑定按钮', await waitFor(
  "Boolean([...document.querySelectorAll('.modal-card button')].find(b => b.textContent.trim() === '解除绑定'))",
  (v) => v === true,
  5000
), true)
await evalJs("[...document.querySelectorAll('.modal-card button')].find(b => b.textContent.trim() === '解除绑定')?.click()")
check('解除绑定后清空 localStorage 记录并隐藏提示', await waitFor(
  "Object.keys(JSON.parse(localStorage.getItem('tvbox_danmaku_locks') || '{}')).length === 0 && ![...document.querySelectorAll('.modal-card button')].some(b => b.textContent.trim() === '解除绑定')",
  (v) => v === true,
  3000
), true)
await evalJs("document.querySelector('.modal-card .modal-head button')?.click()")
await sleep(100)

check(
  '搜索 / 详情 / 播放全程没有 JS 异常',
  pageErrors.filter((e) => !/hls|manifest|frag|MEDIA_ERR|视频|网络/i.test(e)),
  []
)
if (pageErrors.length > errorsBeforeUi) {
  console.log(`      （播放器阶段另有 ${pageErrors.length - errorsBeforeUi} 条与假视频流相关的报错，属预期）`)
}

console.log('\n[7/13] 首页分类浏览（单选首页数据源 + 原始分类导航 + 平铺网格）')

await goto('#/')
await evalJs("document.querySelector('.home-top-actions button')?.click()")
await waitFor("document.querySelectorAll('.home-source-picker .chip').length", (v) => v >= 1, 8000)
const pickedHomeSite = await evalJs("(() => { const chip = [...document.querySelectorAll('.home-source-picker .chip')].find((c) => c.textContent.includes('苹果CMS')) || document.querySelector('.home-source-picker .chip'); if (!chip) return false; chip.click(); return true; })()")
check('首页来源选择器可切换站点', pickedHomeSite, true)

const homeCats = await waitFor("document.querySelectorAll('.home-cat-tabs .chip').length", (v) => v >= 2, 12000)
check('首页顶部渲染出「推荐」与站点原始分类标签', homeCats, (v) => v >= 2)

await evalJs("document.querySelectorAll('.home-cat-tabs .chip')[1]?.click()")
const catCards = await waitFor("document.querySelectorAll('.poster-grid .vod-card').length", (v) => v >= 2, 15000)
check('切换首页分类标签后平铺网格渲染出海报卡', catCards, (v) => v >= 2)

await evalJs("document.querySelector('.home-cat-tabs .chip')?.click()")
await evalJs("window.api.settings.set({ homeSites: [] })")
await sleep(400)

check(
  '首页分类浏览全程没有 JS 异常',
  pageErrors.filter((e) => !/hls|manifest|frag|MEDIA_ERR|视频|网络/i.test(e)),
  []
)

console.log('\n[8/13] 电视直播（m3u / txt 两种格式 + 跨源合并）')

const liveInfo = await evalJs(
  `window.api.live.load().then((r) => JSON.stringify({
     groups: r.groups.map((g) => g.name),
     total: r.total,
     merged: r.groups.reduce((n, g) => n + g.channels.length, 0),
     room: (r.groups.find((g) => g.name === '游戏赛事')?.channels ?? []).map((c) => ({
       name: c.name,
       url: c.urls[0]?.url
     })),
     sources: r.sources.map((s) => ({ name: s.name, channels: s.channels, error: s.error ?? null }))
   }))`
)
const live = JSON.parse(liveInfo)
const liveByName = Object.fromEntries(live.sources.map((s) => [s.name, s.channels]))
// 桩里：txt 源 4 条（央视频道 2 + 自检卫视 2）、m3u 源 3 条（自检卫视 + 自检纪录 + 自检停播台），
// 合并后 6 个不同频道。另外主进程永远会塞一路内置频道（danking直播），所以总数都比桩多 1。
check('内置自定义频道始终在，且只有 1 条', liveByName['内置自定义频道'], 1)
check(
  '两个桩直播源都拉到了频道',
  [liveByName['自检直播源（txt）'], liveByName['自检直播源（m3u）']],
  [4, 3]
)
check('跨源合并成 6 个频道（原始 8 条）', [live.merged, live.total], [6, 8])
check('归并出 5 个分组（含内置频道带来的游戏赛事）', live.groups, (v) => {
  const names = String(v).split(',')
  return names.length === 5 && names.includes('游戏赛事')
})
check('内置的房间频道用 huya:// 写法', live.room, [{ name: 'danking直播', url: 'huya://10188' }])
check(
  '分组名里的装饰符已被清掉',
  live.groups.filter((n) => /[•·「」【】]/.test(n)),
  []
)
check(
  '房间号必须是纯数字，否则直接拒绝',
  await evalJs(`window.api.live.resolve('huya://abc').then(() => 'ok').catch((e) => e.message)`),
  (v) => /不认识的房间地址/.test(String(v))
)

await goto('#/live', '电视直播')
check(
  '直播页副标题报出分组与频道数',
  await evalJs("document.querySelector('.page-sub')?.textContent ?? ''"),
  (v) => /5 个分组/.test(String(v)) && /6 个频道/.test(String(v))
)
check('左侧列出全部 5 个分组', await evalJs("document.querySelectorAll('.live-group').length"), 5)
// 默认落在频道最多的分组（央视频道，2 个频道）
check('默认分组列出它的频道', await evalJs("document.querySelectorAll('.live-channel').length"), 2)

await evalJs("[...document.querySelectorAll('.live-group')].find((b) => b.textContent.includes('自检卫视')).click()")
const multi = await waitFor("document.querySelectorAll('.live-channel').length", (v) => v >= 1)
check('切到自检卫视分组只剩 1 个频道', multi, 1)
check(
  '同名频道跨源合并成 2 条线路',
  await evalJs("document.querySelector('.live-channel-lines')?.textContent ?? ''"),
  '2 线'
)

await evalJs("document.querySelector('.live-channel').click()")
// 点频道时若这条还没轮到后台预热体检，play() 会当场探一遍再挂播放器，
// 而单条探测的超时上限是 12s（liveHealth.ts 的 min(settings.timeout, 12)）。
// 等待必须明显大于 12s，否则预热还没轮到该频道时会假失败（曾偶发 176/177）。
const mounted = await waitFor("document.querySelectorAll('.live-stage video').length", (v) => v >= 1, 30000)
check('点频道后播放器挂起来了', mounted, (v) => v >= 1)
check(
  '播放器上标出当前频道',
  await evalJs("document.querySelector('.live-stage-name')?.textContent ?? ''"),
  '自检卫视'
)

// React 是受控输入：直接改 .value 再派发 input 事件不会触发 onChange，
// 必须走原型上的原生 setter 改写，React 的值追踪器才会认为值变了。
await evalJs(
  `(() => {
     const input = document.querySelector('.live-search input')
     const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
     setter.call(input, 'CCTV')
     input.dispatchEvent(new Event('input', { bubbles: true }))
   })()`
)
const searched = await waitFor("document.querySelectorAll('.live-channel').length", (v) => v >= 2)
check('搜索频道名能跨分组过滤', searched, 2)
await evalJs("document.querySelector('.live-search .search-clear')?.click()")
check(
  '直播搜索框点击 × 清空关键词并回焦',
  await waitFor(
    "(() => { const el = document.querySelector('.live-search input'); return Boolean(el && el.value === '' && document.activeElement === el) })()",
    (v) => v === true,
    3000
  ),
  true
)

// ---------- 线路体检 ----------
// 直播页进分组后 400ms 会自己在后台预热，这里显式跑一遍好断言。
const healthInfo = await evalJs(
  `window.api.live.probe(${JSON.stringify([MEDIA, MEDIA_2, DEAD_MEDIA])}, { force: true }).then((h) => JSON.stringify({
     asked: Object.keys(h).length,
     live: h[${JSON.stringify(MEDIA)}],
     dead: h[${JSON.stringify(DEAD_MEDIA)}]
   }))`
)
const health = JSON.parse(healthInfo)
check('体检表按地址记结果', health.asked, (v) => v >= 3)
check(
  '能拉起来的线路标成可用',
  { ok: health.live?.ok, err: health.live?.error ?? null },
  { ok: true, err: null }
)
check(
  '404 的线路标成不可用并写清原因',
  { ok: health.dead?.ok, err: health.dead?.error },
  { ok: false, err: 'HTTP 404' }
)
check(
  '体检结果会留在磁盘上（下次打开不用重探）',
  await evalJs(`window.api.live.health().then((h) => Boolean(h[${JSON.stringify(MEDIA)}]?.ok))`),
  true
)

// 死链频道默认被藏起来：切到「自检停播」分组，等后台体检跑完，那张卡应该消失
await evalJs(
  "[...document.querySelectorAll('.live-group')].find((b) => b.textContent.includes('自检停播'))?.click()"
)
const deadHidden = await waitFor("document.querySelectorAll('.live-channel').length", (v) => v === 0, 15000)
check('整组都是死链时频道默认被藏起来', deadHidden, 0)
check(
  '顶部给出「显示 N 个不可用」开关',
  await evalJs("[...document.querySelectorAll('.live-channels-head button')].map((b) => b.textContent.trim())"),
  (v) => String(v).includes('显示 1 个不可用')
)
await evalJs("document.querySelector('.live-channels-head button')?.click()")
check(
  '点开后能看到被藏起来的频道，并标成不可用',
  await waitFor("document.querySelectorAll('.live-channel.is-dead').length", (v) => v >= 1, 8000),
  (v) => v >= 1
)
// 桩的地址不该留在体检表里陪跑真实源
check('清空体检表', await evalJs('window.api.live.clearHealth().then((h) => Object.keys(h).length)'), 0)

check(
  '电视直播全程没有 JS 异常',
  pageErrors.filter((e) => !/hls|manifest|frag|MEDIA_ERR|视频|网络/i.test(e)),
  []
)

console.log('\n[9/13] 收藏与观看历史')

// 先把收藏与历史清干净，否则上一次跑留下的数据会让数目对不上。
// 备份在脚本开头就做好了（那时还没跑过任何一段），还原在脚本末尾。
await evalJs('window.api.library.clearFavorites()')
await evalJs('window.api.library.clearHistory()')

await evalJs("location.hash = '#/detail/self_cms_base/1'")
await waitFor(
  "[...document.querySelectorAll('.detail-actions .btn')].some(b => b.textContent.includes('收藏'))",
  (v) => v === true,
  15000
)
check(
  '详情页有收藏按钮，初始是未收藏',
  await evalJs(
    "(() => { const b = [...document.querySelectorAll('.detail-actions .btn')].find(x => x.textContent.includes('收藏')); return b ? b.textContent.trim() : '' })()"
  ),
  '收藏'
)

await evalJs(
  "[...document.querySelectorAll('.detail-actions .btn')].find(b => b.textContent.includes('收藏')).click()"
)
const favBtn = await waitFor(
  "(() => { const b = [...document.querySelectorAll('.detail-actions .btn')].find(x => x.textContent.includes('收藏')); return b ? b.textContent.trim() : '' })()",
  (v) => v === '已收藏'
)
check('点收藏后按钮变成已收藏', favBtn, '已收藏')
check(
  '收藏落到了数据文件里',
  JSON.parse(
    await evalJs("window.api.library.get().then(l => JSON.stringify(l.favorites.length))")
  ),
  1
)

// 重新进详情页，验证收藏是持久化的而不是只活在内存里
await goto('#/sites', '影视源')
await evalJs("location.hash = '#/detail/self_cms_base/1'")
const persisted = await waitFor(
  "(() => { const b = [...document.querySelectorAll('.detail-actions .btn')].find(x => x.textContent.includes('收藏')); return b ? b.textContent.trim() : '' })()",
  (v) => v === '已收藏',
  15000
)
check('重新进入详情页收藏状态还在', persisted, '已收藏')

// 播放一次，看历史有没有记下「第 2 集」
await evalJs("location.hash = '#/play/self_cms_base/1/0/1'")
await waitFor("document.querySelectorAll('.player-stage video').length", (v) => v >= 1, 15000)
const recorded = await waitFor(
  "window.api.library.get().then(l => l.history.length)",
  (v) => v >= 1,
  10000
)
check('播放后自动记了一条观看历史', recorded, (v) => v >= 1)
check(
  '历史里记的是当前这一集',
  JSON.parse(
    await evalJs(
      // 注意 history 是「一部剧一条」的分组，真正的记录在 items[0]
      "window.api.library.get().then(l => JSON.stringify({ ep: l.history[0]?.items?.[0]?.epName, line: l.history[0]?.items?.[0]?.lineIndex, ep2: l.history[0]?.items?.[0]?.epIndex, name: l.history[0]?.items?.[0]?.name }))"
    )
  ),
  { ep: '自检第02集', line: 0, ep2: 1, name: '自检影片甲' }
)

await goto('#/library', '收藏与历史')
check('收藏页显示 1 张收藏卡', await evalJs("document.querySelectorAll('.vod-card').length"), 1)
check(
  '收藏页副标题报出收藏数与历史数',
  await evalJs("document.querySelector('.page-sub')?.textContent ?? ''"),
  (v) => /收藏 1 部/.test(String(v)) && /观看记录 1 条/.test(String(v))
)

await evalJs(
  "[...document.querySelectorAll('.settings-tab')].find(c => c.textContent.includes('观看历史'))?.click()"
)
const histRows = await waitFor("document.querySelectorAll('.history-row').length", (v) => v >= 1)
check('历史栏列出 1 条记录', histRows, 1)
check(
  '历史行里有继续观看按钮',
  await evalJs(
    "[...document.querySelectorAll('.history-actions .btn')].some(b => b.textContent.includes('继续观看'))"
  ),
  true
)

// 首页的「继续观看」用的就是同一份历史
await goto('#/', '')
check('首页出现继续观看区块', await waitFor("document.querySelectorAll('.continue-card').length", (v) => v >= 1, 8000), 1)

// 取消收藏，确认能回到 0
await goto('#/library', '收藏与历史')
await evalJs("document.querySelector('.vod-card .btn-ghost')?.click()")
const afterRemove = await waitFor("document.querySelectorAll('.vod-card').length", (v) => v === 0)
check('取消收藏后收藏清零', afterRemove, 0)

// 同一部剧换个源再看一次：历史里应该还是**一条**，并且给出可切换的源
await evalJs("location.hash = '#/play/self_cms_tpl/1/0/0'")
await waitFor("document.querySelectorAll('.player-stage video').length", (v) => v >= 1, 15000)
const mergedCount = await waitFor(
  "window.api.library.get().then(l => l.history.length)",
  (v) => v === 1,
  10000
)
check('同一部剧在两个源上只算一条历史', mergedCount, 1)
check(
  '这条历史里收着两个源的记录',
  JSON.parse(
    await evalJs(
      "window.api.library.get().then(l => JSON.stringify({ n: l.history[0]?.items?.length ?? 0, src: (l.history[0]?.items ?? []).map(i => i.siteKey).sort().join(',') }))"
    )
  ),
  (v) => v.n === 2 && v.src === 'self_cms_base,self_cms_tpl'
)

await goto('#/library', '收藏与历史')
await evalJs(
  "[...document.querySelectorAll('.settings-tab')].find(c => c.textContent.includes('观看历史'))?.click()"
)
const srcChips = await waitFor("document.querySelectorAll('.history-sources .chip').length", (v) => v === 2)
check('历史行上给出两个源可以切换', srcChips, 2)
check('两个源时历史仍然只有一行', await evalJs("document.querySelectorAll('.history-row').length"), 1)

check(
  '收藏与历史全程没有 JS 异常',
  pageErrors.filter((e) => !/hls|manifest|frag|MEDIA_ERR|视频|网络/i.test(e)),
  []
)

console.log('\n[11/13] 播放地址解析（直链放行 / 分享页提取 / 配置解析接口兜底）')

/** resolve 一次，只把关心的几个字段带回来（attempts 太长） */
const resolveOne = async (url, options) => {
  const raw = await evalJs(
    `window.api.parse.resolve(${JSON.stringify(url)}, ${JSON.stringify(options ?? {})}).then(r => JSON.stringify(r))`
  )
  const r = JSON.parse(raw)
  return {
    ok: r.ok,
    url: r.url,
    direct: r.direct,
    who: r.parseName,
    n: r.attempts.length,
    err: r.error,
    tries: r.attempts.map((a) => (a.ok ? 'ok' : a.name)).join(',')
  }
}

// 1. 本来就是直链的，不该白跑一趟解析
const asDirect = await resolveOne(MEDIA)
check('直链原样返回、标成 direct', { ok: asDirect.ok, direct: asDirect.direct, url: asDirect.url }, {
  ok: true,
  direct: true,
  url: MEDIA
})
check('直链不做任何尝试', asDirect.n, 0)

// 2. 分享页把地址写在脚本里 —— 应用自己读一遍就够，用不到解析接口
const easy = await resolveOne(`${BASE}/share/easy`)
check('分享页里能直接读出 m3u8', { ok: easy.ok, url: easy.url }, { ok: true, url: MEDIA })
check('这条路标成「直接从播放页里取」', easy.who, '直接从播放页里取')

// 3. 什么都读不出来的分享页，会继续兜底尝试订阅里带的 parses（「自检解析」）并如实报失败
const hardFail = await resolveOne(`${BASE}/share/hard`)
check('无可提取播放页且无可用解析接口时如实报失败', hardFail.ok, false)
check('兜底尝试过配置里的「自检解析」', /自检解析/.test(hardFail.tries), true)

console.log('\n[12/13] 首页内容位（单站精选推荐更新）')
await evalJs("window.api.settings.set({ homeSites: ['self_cms_base'] })")
const homeSections = JSON.parse(
  await evalJs(
    `window.api.home.sections(true).then(s => JSON.stringify(s.map(x => ({ title: x.title, origin: x.origin, siteKey: x.siteKey ?? null, n: x.items.length, first: x.items[0]?.vod_name ?? null, error: x.error ?? null }))))`
  )
)
check('单选模式下返回 1 个首页推荐板块', homeSections.length, 1)
check('来自配置的内容位标成 config', homeSections[0]?.origin, 'config')
check('按站点 key 找得到源并拉到内容', homeSections[0]?.siteKey === 'self_cms_base' && homeSections[0]?.n > 0, true)

// 通过 IPC 修改首页来源后，重载页面以更新渲染进程的设置快照。
await goto('#/')
await send('Page.reload')
await waitFor("document.querySelectorAll('.poster-grid .vod-card').length", (v) => v >= 1, 10000)
const homeDom = JSON.parse(
  await evalJs(
    `JSON.stringify({ grids: document.querySelectorAll('.poster-grid').length, cards: document.querySelectorAll('.poster-grid .vod-card').length, first: document.querySelector('.poster-grid .vod-card-title')?.textContent?.trim() ?? '' })`
  )
)
check('首页平铺网格渲染出内容位卡片', homeDom.grids >= 1 && homeDom.cards > 0, true)
check('第一条卡片有片名', homeDom.first.length > 0, true)

console.log('\n[13/13] 外部播放器（检测 + 兜底的地址校验）')
// 这一步在每台机器上的结果都不一样（谁的电脑上装了什么播放器就有什么），
// 所以只能断言「形状对」和「非法输入会被挡住」，不能断言找到几个。
const localPlayers = JSON.parse(await evalJs('window.api.player.detect().then(p => JSON.stringify(p))'))
check('检测本机播放器返回的是数组', Array.isArray(localPlayers), true)
check(
  '检测出来的每一条都有名字和路径',
  localPlayers.every(
    (p) => typeof p.name === 'string' && p.name.length > 0 && typeof p.path === 'string' && p.path.length > 0
  ),
  true
)
check(
  '检测出来的都是 exe',
  localPlayers.every((p) => /\.exe$/i.test(p.path)),
  true
)
// openInPlayer 先校验协议、再去找播放器，所以这条不会真的弹出播放器窗口
const badProtocol = await evalJs(
  `window.api.player.open('javascript:alert(1)', '').then(() => 'opened', (e) => String(e && e.message))`
)
check('外部播放器不认的协议会被挡住', /不是受支持的协议/.test(badProtocol), true)

// 界面：切到「播放与弹幕」分段，点击「检测本机播放器」并校验状态反馈
await goto('#/settings', '设置')
await evalJs(`[...document.querySelectorAll('.settings-tab')].find((t) => t.textContent.includes('播放与弹幕'))?.click()`)
await sleep(300)
const autoPlaySwitch = `(() => {
  const row = [...document.querySelectorAll('.setting-row')].find((r) => r.textContent.includes('播完自动连播下一集'))
  return row?.querySelector('button.switch') ?? null
})()`
check('设置页存在「播完自动连播下一集」开关且默认开启', await evalJs(`${autoPlaySwitch}?.getAttribute('aria-pressed')`), 'true')
await evalJs(`${autoPlaySwitch}?.click()`)
await sleep(250)
check('关闭自动连播开关后设置落盘为 false', await evalJs("window.api.settings.get().then((s) => s.autoPlayNext)"), false)
await evalJs(`${autoPlaySwitch}?.click()`)
await sleep(250)
check('重新开启自动连播开关后恢复为 true', await evalJs("window.api.settings.get().then((s) => s.autoPlayNext)"), true)
const adFilterSwitch = `(() => {
  const row = [...document.querySelectorAll('.setting-row')].find((r) => r.textContent.includes('自动过滤插播切片广告'))
  return row?.querySelector('button.switch') ?? null
})()`
check('设置页存在「自动过滤插播切片广告」开关且默认开启', await evalJs(`${adFilterSwitch}?.getAttribute('aria-pressed')`), 'true')
await evalJs(`${adFilterSwitch}?.click()`)
await sleep(250)
check('关闭广告过滤开关后设置落盘为 false', await evalJs("window.api.settings.get().then((s) => s.filterAds)"), false)
await evalJs(`${adFilterSwitch}?.click()`)
await sleep(250)
check('重新开启广告过滤开关后恢复为 true', await evalJs("window.api.settings.get().then((s) => s.filterAds)"), true)
const playerDom = JSON.parse(
  await evalJs(
    `(() => {
       const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.includes('检测本机播放器'))
       if (!btn) return JSON.stringify({ btn: false })
       btn.click()
       return JSON.stringify({ btn: true, text: btn.textContent.trim() })
     })()`
  )
)
check('设置页有「检测本机播放器」按钮', playerDom.btn && /检测本机播放器/.test(playerDom.text ?? ''), true)
await sleep(1200)
const playerResult = await evalJs(
  `(() => {
     const items = document.querySelectorAll('.setting-sublist .list-row').length
     if (items > 0) return 'found:' + items
     return document.body.innerText.includes('未检测到') || document.body.innerText.includes('一个都没找到') ? 'empty' : ''
   })()`
)
check('点完会给出检测结果（列出播放器或提示未找到）', /^(found:\d+|empty)$/.test(playerResult), true)

await evalJs("[...document.querySelectorAll('.settings-tab')].find(t => t.textContent.trim() === '关于')?.click()")
const checkUpdateButton = "[...document.querySelectorAll('.settings-shell button')].find(b => b.textContent.trim() === '检查更新')"
const viewReleaseButton = "[...document.querySelectorAll('.settings-shell button')].find(b => b.textContent.trim() === '查看发布页')"
const updateStatus = "document.querySelector('.settings-shell [role=status]')?.textContent ?? ''"

async function checkUpdateResult(status, body, message) {
  await writeFile(join(runDir, 'github-release.json'), JSON.stringify({ status, body }), 'utf8')
  await evalJs(`${checkUpdateButton}?.click()`)
  return waitFor(updateStatus, (value) => value === message, 5000)
}

const installedVersion = await evalJs('window.api.info().then(info => info.version)')
const [major, minor, patch] = installedVersion.split(/[+-]/, 1)[0].split('.')
const nextVersion = `${major}.${minor}.1${'0'.repeat(patch.length)}`
const foundUpdate = `发现新版本 v${nextVersion}`
check('检查更新按数字比较版本并显示较新的发布版', await checkUpdateResult(200, {
  tag_name: `v${nextVersion}`,
  html_url: 'https://example.invalid/release'
}, foundUpdate), foundUpdate)

await evalJs(`${viewReleaseButton}?.click()`)
const newReleaseUrl = `https://github.com/Guobamao/tvbox-desktop/releases/tag/v${nextVersion}`
check('查看发布页通过系统浏览器打开该项目的 GitHub 发布详情',
  await waitForExternalUrl(newReleaseUrl), newReleaseUrl)

const noUpdate = '暂无可用更新，最新发布版本为 v0.0.0'
check('已发布版本较旧时提示暂无更新', await checkUpdateResult(200, { tag_name: 'v0.0.0' }, noUpdate), noUpdate)
check('暂无更新时不显示查看发布页按钮', await evalJs(`!(${viewReleaseButton})`), true)
const updateFailed = '检查更新失败，GitHub 返回 HTTP 503'
check('GitHub 请求失败时显示状态', await checkUpdateResult(503, {}, updateFailed), updateFailed)
const noRelease = 'GitHub 暂无正式发布版本'
check('请求失败后可重新检查并处理无正式发布的情况', await checkUpdateResult(404, {}, noRelease), noRelease)
console.log(`    （诊断）本机播放器：${localPlayers.length} 个，界面反馈：${playerResult}`)

console.log('\n[14/14] 网盘蜘蛛模板、多域名容灾、预设去 CMS 与网盘账号接口')
const presets = JSON.parse(await evalJs('window.api.sources.presets().then(p => JSON.stringify(p))'))
check('已移除旧 public-cms 内置预设', presets.some((p) => p.id === 'public-cms'), false)
check('提供 netdisk-4k 蜘蛛预设模板', presets.some((p) => p.id === 'netdisk-4k'), true)

const netdisks = JSON.parse(await evalJs('window.api.netdisk.list().then(l => JSON.stringify(l))'))
check('网盘列表返回 6 个平台（4 支持 + 2 扩展）', netdisks.length, 6)
check(
  '网盘状态绝对不泄露明文凭证',
  netdisks.every((n) => n.cookie === undefined && n.refreshToken === undefined && n.accessToken === undefined),
  true
)

const spiderTests = JSON.parse(
  await evalJs(`Promise.all([
    window.api.sites.test('self_wogg'),
    window.api.sites.test('self_fish')
  ]).then(r => JSON.stringify(r))`)
)
check('Wogg 模板连通测试通过', spiderTests[0]?.ok, true)
check('FishCloud 坏主域名(503)自动切换备用域名成功', spiderTests[1]?.ok && spiderTests[1]?.message?.includes(new URL(BASE).host), true)

const spiderSearch = JSON.parse(
  await evalJs(
    `window.api.search.run('自检', { sites: ['self_wogg', 'self_fish'] }).then(r => JSON.stringify(r))`
  )
)
check('Wogg + FishCloud 聚合搜索均返回结果', spiderSearch.results?.every((r) => r.ok && r.list.length >= 1), true)

const woggDetail = JSON.parse(
  await evalJs(`window.api.detail.get('self_wogg', '101').then(d => JSON.stringify(d))`)
)
check('Wogg 详情抓取片名正确', woggDetail.vod_name, '自检玩偶4K影片')
check('Wogg 详情识别夸克分享链接（未登录时产生提示或已登录出线路）', (woggDetail.lines?.length ?? 0) + (woggDetail.netdiskNotices?.length ?? 0) >= 1, true)

console.log('\n订阅同步并发回归')
const sourceCall = (method, ...args) => evalJs(
  `window.api.sources.${method}(${args.map((arg) => JSON.stringify(arg)).join(', ')})`
)
const sourceUrl = (key) => `${BASE}/subscriptions/${key}`
const addSubscription = (key) => sourceCall('add', { name: key, url: sourceUrl(key) })
const findSubscription = async (id) => (await sourceCall('list')).find((source) => source.id === id)
const subscriptionSites = async (id) => (await evalJs('window.api.sites.list()'))
  .filter((site) => site.sourceId === id)
  .map(({ key, sourceName }) => ({ key, sourceName }))

// 确认主进程已发出请求后再执行用户操作，最后由用例控制响应完成的顺序。
function holdSubscription(key) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      heldSubscriptions.delete(key)
      reject(new Error(`订阅同步请求未发出 ${key}`))
    }, 8000)
    heldSubscriptions.set(key, (reply) => {
      clearTimeout(timer)
      resolve(reply)
    })
  })
}

async function startSubscriptionSync(key, method, ...args) {
  const arrived = holdSubscription(key)
  const done = sourceCall(method, ...args)
  const reply = await Promise.race([
    arrived,
    done.then(() => { throw new Error(`订阅同步提前结束 ${key}`) })
  ])
  return { done, reply }
}

const removed = await addSubscription('removed')
const removedSync = await startSubscriptionSync('removed', 'sync', removed.id)
const [, addedDuringSync] = await Promise.all([sourceCall('remove', removed.id), addSubscription('added')])
removedSync.reply()
check('删除中的同步结果被丢弃', await removedSync.done, null)
check('删除的订阅和站点都未恢复', [await findSubscription(removed.id), await subscriptionSites(removed.id)], [null, []])
check('同步期间新增的订阅仍然存在', (await findSubscription(addedDuringSync.id))?.name, 'added')

const edited = await addSubscription('edited')
const renamedSync = await startSubscriptionSync('edited', 'sync', edited.id)
await sourceCall('update', edited.id, { name: '用户改名', url: edited.url })
renamedSync.reply()
check('同步保留用户改名', (await renamedSync.done)?.name, '用户改名')
check('同步后的站点标注使用新名称', await subscriptionSites(edited.id), [{ key: 'edited', sourceName: '用户改名' }])

const oldUrlSync = await startSubscriptionSync('edited', 'sync', edited.id)
await sourceCall('update', edited.id, { url: sourceUrl('new-url') })
oldUrlSync.reply('old-address')
check('改地址后旧请求失效', await oldUrlSync.done, null)
const afterEdit = await findSubscription(edited.id)
check('改地址后清除旧地址的缓存和同步时间',
  [afterEdit.url, afterEdit.siteCount, afterEdit.lastSync, afterEdit.raw, await subscriptionSites(edited.id)],
  [sourceUrl('new-url'), 0, 0, null, []])
await sourceCall('sync', edited.id)
check('重新同步后加载新地址的站点', await subscriptionSites(edited.id), [{ key: 'new-url', sourceName: '用户改名' }])

const disabledSync = await startSubscriptionSync('new-url', 'sync', edited.id)
await sourceCall('update', edited.id, { enabled: false })
disabledSync.reply('while-disabled')
check('停用中的同步结果被丢弃', await disabledSync.done, null)
check('订阅保持停用且站点隐藏', [(await findSubscription(edited.id))?.enabled, await subscriptionSites(edited.id)], [false, []])
await sourceCall('update', edited.id, { enabled: true })
check('重新启用后立即使用上次成功的配置', await subscriptionSites(edited.id), [{ key: 'new-url', sourceName: '用户改名' }])

const toggledSync = await startSubscriptionSync('new-url', 'sync', edited.id)
await sourceCall('update', edited.id, { enabled: false })
await sourceCall('update', edited.id, { enabled: true })
toggledSync.reply('before-toggle')
check('停用再启用后，切换之前的请求仍然失效', await toggledSync.done, null)

const olderSync = await startSubscriptionSync('new-url', 'sync', edited.id)
const newerSync = await startSubscriptionSync('new-url', 'sync', edited.id)
newerSync.reply('latest')
await newerSync.done
olderSync.reply('stale')
check('较晚返回的旧请求无法覆盖更新的同步结果', await olderSync.done, null)
check('站点来自最新一次同步', await subscriptionSites(edited.id), [{ key: 'latest', sourceName: '用户改名' }])

const preset = await sourceCall('addPreset', presets[0].id)
await sourceCall('update', preset.id, { name: '内置订阅自定义名称' })
check('刷新内置预设时保留用户名称', (await sourceCall('sync', preset.id))?.name, '内置订阅自定义名称')

for (const id of [sourceId, addedDuringSync.id, edited.id, preset.id]) await sourceCall('remove', id)
const first = await addSubscription('batch-first')
const disabled = await addSubscription('batch-disabled')
const deleted = await addSubscription('batch-deleted')
const batch = await startSubscriptionSync('batch-first', 'syncAll')
await sourceCall('update', disabled.id, { enabled: false })
await sourceCall('remove', deleted.id)
batch.reply()
check('批量同步跳过轮到前被停用或删除的订阅', (await batch.done).map((source) => source.id), [first.id])

const last = await addSubscription('batch-last')
await send('Page.reload')
await goto('#/settings', '设置')
const syncButton = `document.querySelector('.topbar button[title="重新拉取所有已启用的配置源"]')`
const firstReply = holdSubscription('batch-first')
const lastReply = holdSubscription('batch-last')
await evalJs(`${syncButton}.click()`)
const finishFirst = await firstReply
finishFirst()
const finishBatch = await lastReply
const sourceSwitch = `[...document.querySelectorAll('.list-row')].find(row => row.querySelector('.list-row-sub')?.title === ${JSON.stringify(first.url)})?.querySelector('button.switch')`
const switchState = `${sourceSwitch}?.getAttribute('aria-pressed')`
await evalJs(`${sourceSwitch}?.click()`)
check('批量同步期间可以在设置页停用已完成的订阅', await waitFor(switchState, (v) => v === 'false', 5000), 'false')
finishBatch()
check('批量同步结束后设置页保留停用状态', await waitFor(
  `${syncButton}.disabled ? null : ${switchState}`,
  (v) => v === 'true' || v === 'false'
), 'false')

const sourcesOnDisk = join(profile, 'sources.json')
const expectedSources = [
  { id: first.id, enabled: false }, { id: disabled.id, enabled: false }, { id: last.id, enabled: true }
]
const deadline = Date.now() + 3000
let persistedSources
do {
  persistedSources = JSON.parse(await readFile(sourcesOnDisk, 'utf8'))
    .map(({ id, enabled }) => ({ id, enabled }))
  if (JSON.stringify(persistedSources) === JSON.stringify(expectedSources)) break
  await sleep(50)
} while (Date.now() < deadline)
check('落盘的订阅列表保留最终操作', persistedSources, expectedSources)

console.log('\n[15/15] 外观主题切换与聚合搜索快捷历史/缓存')
await evalJs(`[...document.querySelectorAll('.settings-tab')].find((t) => t.textContent.includes('通用'))?.click()`)
await sleep(200)
await evalJs(`[...document.querySelectorAll('.setting-row')].find((r) => r.textContent.includes('外观主题'))?.querySelectorAll('button.chip')[2]?.click()`)
await sleep(550)
check('设置页切到深色主题后根节点生效', await evalJs("document.documentElement.dataset.theme"), 'dark')
await evalJs("document.querySelector('.sidebar-foot button.nav-item')?.click()")
await sleep(550)
check('侧边栏按钮可循环切换主题', await evalJs("window.api.settings.get().then((s) => s.theme)"), 'system')
await evalJs(`[...document.querySelectorAll('.setting-row')].find((r) => r.textContent.includes('外观主题'))?.querySelectorAll('button.chip')[1]?.click()`)
await sleep(550)
check('切回浅色主题后根节点生效', await evalJs("document.documentElement.dataset.theme"), 'light')
await evalJs("window.api.settings.set({ theme: 'system' })")

// 快捷搜索历史与空白页标签
await evalJs("localStorage.removeItem('tvbox_search_history')")
const topInput = `document.querySelector('.topbar .search-box input')`
await evalJs(
  `(() => {
     const el = ${topInput}
     const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
     setter.call(el, '自检历史词')
     el.dispatchEvent(new Event('input', { bubbles: true }))
     el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
   })()`
)
await waitFor("location.hash", (h) => String(h).includes('/search?wd='), 5000)
check('搜索后关键词持久化进 localStorage 历史', await evalJs("JSON.parse(localStorage.getItem('tvbox_search_history') || '[]')[0]"), '自检历史词')

await goto('#/search', '聚合搜索')
check('空白搜索页展示最近搜索标签', await evalJs("[...document.querySelectorAll('.search-history-chip-btn')].some((b) => b.textContent === '自检历史词')"), true)
await evalJs(`${topInput}?.focus()`)
await sleep(150)
check('顶部搜索框聚焦弹出最近搜索下拉面板', await evalJs("document.querySelectorAll('.search-history-pop .search-history-item').length >= 1"), true)
await evalJs("document.querySelector('.search-history-pop .search-history-clear')?.click()")
await sleep(150)
check('清空搜索历史后本地存储归零', await evalJs("JSON.parse(localStorage.getItem('tvbox_search_history') || '[]').length"), 0)

console.log('\n[16/16] 窗口置顶、搜索页回顶/到底按钮与滚动位置记忆')
check('顶部栏存在窗口置顶图钉按钮且默认未置顶', await evalJs("document.querySelector('.topbar-pin')?.getAttribute('aria-pressed')"), 'false')
await evalJs("document.querySelector('.topbar-pin')?.click()")
check('点击图钉按钮后窗口进入置顶状态', await waitFor(
  "Promise.all([window.api.window.getAlwaysOnTop(), document.querySelector('.topbar-pin')?.getAttribute('aria-pressed')]).then(([top, pressed]) => top === true && pressed === 'true')",
  (v) => v === true,
  3000
), true)
await evalJs("document.querySelector('.topbar-pin')?.click()")
check('再次点击图钉按钮后取消窗口置顶', await waitFor(
  "Promise.all([window.api.window.getAlwaysOnTop(), document.querySelector('.topbar-pin')?.getAttribute('aria-pressed')]).then(([top, pressed]) => top === false && pressed === 'false')",
  (v) => v === true,
  3000
), true)

await evalJs("location.hash = '#/search?wd=' + encodeURIComponent('自检')")
await waitFor("document.querySelectorAll('.vod-card').length", (v) => v >= 2, 15000)
await evalJs(`(() => {
  const st = document.createElement('style')
  st.id = 'selftest-search-pad'
  st.textContent = '.poster-grid { padding-bottom: 1800px !important; }'
  document.head.appendChild(st)
  const c = document.querySelector('.app-content')
  if (c) {
    c.scrollTop = 600
    c.dispatchEvent(new Event('scroll'))
  }
})()`)
await sleep(120)
check('搜索页滚动到中部时回顶与到底按钮均可见', await evalJs(`(() => {
  const btns = document.querySelectorAll('.scroll-fab-group .scroll-fab-btn')
  return btns.length === 2 && !btns[0].classList.contains('is-hidden') && !btns[1].classList.contains('is-hidden')
})()`), true)
await evalJs("document.querySelector('.scroll-fab-group .scroll-fab-btn[aria-label=\"滚动到底部\"]')?.click()")
check('点击滚动到底部可直达容器最底端且到底按钮淡出', await waitFor(`(() => {
  const c = document.querySelector('.app-content')
  const btn = document.querySelector('.scroll-fab-group .scroll-fab-btn[aria-label="滚动到底部"]')
  return Boolean(c && btn && Math.abs(c.scrollHeight - c.clientHeight - c.scrollTop) <= 4 && btn.classList.contains('is-hidden'))
})()`, (v) => v === true, 3000), true)
await evalJs("document.querySelector('.scroll-fab-group .scroll-fab-btn[aria-label=\"回到顶部\"]')?.click()")
check('点击回到顶部可直达顶部且回顶按钮淡出', await waitFor(`(() => {
  const c = document.querySelector('.app-content')
  const btn = document.querySelector('.scroll-fab-group .scroll-fab-btn[aria-label="回到顶部"]')
  return Boolean(c && btn && c.scrollTop === 0 && btn.classList.contains('is-hidden'))
})()`, (v) => v === true, 3000), true)
await evalJs(`(() => {
  const c = document.querySelector('.app-content')
  if (c) { c.scrollTop = 420; c.dispatchEvent(new Event('scroll')) }
})()`)
await sleep(80)
await evalJs("document.querySelector('.vod-card')?.click()")
await waitFor("location.hash", (h) => String(h).includes('/detail/'), 5000)
await evalJs("history.back()")
await waitFor("location.hash", (h) => String(h).includes('/search?wd='), 5000)
check('从详情页返回聚合搜索页后恢复之前的滚动位置', await waitFor(
  "(() => { const c = document.querySelector('.app-content'); return c ? c.scrollTop : 0 })()",
  (top) => Number(top) >= 350,
  3000
), (top) => Number(top) >= 350)
await evalJs("document.getElementById('selftest-search-pad')?.remove()")

// 首页来源面板外部点击/Esc 关闭 & 分类浏览回顶到底按钮
await goto('#/', '')
check('首页推荐视图不显示悬浮回顶/到底按钮', await evalJs("Boolean(document.querySelector('.scroll-fab-group'))"), false)
await evalJs("document.querySelector('.home-top-actions button')?.click()")
check(
  '点击首页来源按钮后展开选择面板',
  await waitFor("Boolean(document.querySelector('.home-source-picker'))", (v) => v === true, 3000),
  true
)
await evalJs("document.querySelector('.page')?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))")
check(
  '点击面板外部空白后自动收起首页来源面板',
  await waitFor("!document.querySelector('.home-source-picker')", (v) => v === true, 3000),
  true
)
await evalJs("document.querySelector('.home-top-actions button')?.click()")
await waitFor("Boolean(document.querySelector('.home-source-picker'))", (v) => v === true, 3000)
await evalJs("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
check(
  '按 Esc 后自动收起首页来源面板',
  await waitFor("!document.querySelector('.home-source-picker')", (v) => v === true, 3000),
  true
)
const hasCatChip = await evalJs("document.querySelectorAll('.home-cat-tabs .chip').length > 1")
if (hasCatChip) {
  await evalJs("document.querySelectorAll('.home-cat-tabs .chip')[1]?.click()")
  check(
    '首页分类浏览复用悬浮回顶/到底按钮',
    await waitFor("document.querySelectorAll('.scroll-fab-group .scroll-fab-btn').length === 2", (v) => v === true, 5000),
    true
  )
  await evalJs("document.querySelectorAll('.home-cat-tabs .chip')[0]?.click()")
  await sleep(100)
}

// 影视源页：搜索清空 ×、全部禁用 ConfirmModal、批量测试进度与完成提示
await goto('#/sites', '影视源')
await evalJs(`(() => {
  const input = document.querySelector('.filter-bar .search-box input')
  if (!input) return
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '自检')
  input.dispatchEvent(new Event('input', { bubbles: true }))
})()`)
check(
  '影视源搜索框输入后显示清空按钮',
  await waitFor("Boolean(document.querySelector('.filter-bar .search-clear'))", (v) => v === true, 3000),
  true
)
await evalJs("document.querySelector('.filter-bar .search-clear')?.click()")
check(
  '影视源搜索框点击 × 清空关键词并回焦',
  await waitFor(
    "(() => { const el = document.querySelector('.filter-bar .search-box input'); return Boolean(el && el.value === '' && document.activeElement === el) })()",
    (v) => v === true,
    3000
  ),
  true
)
const enabledBefore = await evalJs("window.api.sites.list().then((l) => l.filter((s) => s.enabled).length)")
await evalJs("[...document.querySelectorAll('.page-actions button')].find((b) => b.textContent.trim() === '全部禁用')?.click()")
check(
  '点击全部禁用弹出 ConfirmModal 确认框',
  await waitFor(
    "document.querySelector('.modal-card')?.getAttribute('role') === 'alertdialog'",
    (v) => v === true,
    3000
  ),
  true
)
await evalJs("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))")
check(
  '按 Esc 关闭全部禁用确认框且不改变站点启用状态',
  await waitFor(
    `!document.querySelector('.modal-card') && window.api.sites.list().then((l) => l.filter((s) => s.enabled).length === ${enabledBefore})`,
    (v) => v === true,
    3000
  ),
  true
)
await evalJs("[...document.querySelectorAll('.page-actions button')].find((b) => b.textContent.includes('测试当前列表'))?.click()")
check(
  '并发批量测试完成后弹出汇总提示并恢复按钮文案',
  await waitFor(
    "(() => { const toast = [...document.querySelectorAll('.toast')].some((t) => /测试完成|没有可测试/.test(t.textContent || '')); const idle = [...document.querySelectorAll('.page-actions button')].some((b) => b.textContent.includes('测试当前列表')); return toast && idle })()",
    (v) => v === true,
    15000
  ),
  true
)

const failed = checks.filter((c) => !c.pass)
console.log(`\n结果：${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) console.log('失败项：' + failed.map((f) => f.name).join('、'))

ws.close()
stub.close()
process.exitCode = failed.length ? 1 : 0
