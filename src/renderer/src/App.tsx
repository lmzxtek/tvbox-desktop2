import { lazy, Suspense, useEffect, useState } from 'react'
import { NavLink, Route, Routes } from 'react-router-dom'
import { Sidebar } from '@/components/Sidebar'
import { TopBar } from '@/components/TopBar'
import { Toasts } from '@/components/Toasts'
import { useApp } from '@/store/useApp'
import { Home } from '@/pages/Home'
import { Search } from '@/pages/Search'
import { Detail } from '@/pages/Detail'
// Player 页面重型（ArtPlayer+HLS.js ~740KB），懒加载避免阻塞首屏
const Player = lazy(() => import('@/pages/Player').then((m) => ({ default: m.Player })))
import { Live } from '@/pages/Live'
import { Library } from '@/pages/Library'
import { Sites } from '@/pages/Sites'
import { Settings } from '@/pages/Settings'
import '@/styles/pages.css'

export default function App(): JSX.Element {
  const ready = useApp((s) => s.ready)
  const init = useApp((s) => s.init)
  const sources = useApp((s) => s.sources)

  useEffect(() => {
    void init()
  }, [init])

  if (!ready) {
    return <BootGate init={init} />
  }

  const homeElement = sources.length === 0 ? <FirstRun /> : <Home />

  return (
    <div className="app-shell">
      <Sidebar />
      <div className="app-main">
        <TopBar />
        <main className="app-content">
          <Routes>
            <Route path="/" element={homeElement} />
            <Route path="/search" element={<Search />} />
            <Route path="/detail/:siteKey/:vodId" element={<Detail />} />
            <Route path="/detail/:siteKey" element={<Detail />} />
            <Route path="/play/:siteKey/:vodId/:lineIndex/:epIndex" element={
              <Suspense fallback={<div className="boot"><div className="boot-logo">🎬</div><p>播放器加载中…</p></div>}>
                <Player />
              </Suspense>
            } />
            <Route path="/live" element={<Live />} />
            <Route path="/library" element={<Library />} />
            <Route path="/sites" element={<Sites />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="*" element={homeElement} />
          </Routes>
        </main>
      </div>
      <Toasts />
    </div>
  )
}

/**
 * 启动门控：正常显示「正在加载本地配置…」；超过 20s 仍未就绪则判定为加载异常，
 * 给出明确提示与「重试」按钮，避免无限停留在加载界面。
 */
function BootGate({ init }: { init: () => Promise<void> }): JSX.Element {
  const [stuck, setStuck] = useState(false)

  useEffect(() => {
    const t = setTimeout(() => setStuck(true), 20000)
    return () => clearTimeout(t)
  }, [])

  return (
    <div className="boot">
      <div className="boot-logo">T</div>
      {stuck ? (
        <>
          <div className="boot-text" style={{ color: '#e5484d' }}>
            本地配置加载超时，后端服务可能未就绪
          </div>
          <button
            type="button"
            className="btn btn-primary"
            onClick={async () => {
              setStuck(false)
              await init()
            }}
          >
            重试加载
          </button>
        </>
      ) : (
        <div className="boot-text">正在加载本地配置…</div>
      )}
    </div>
  )
}

/** 首次启动：还没有任何配置源，引导用户导入订阅 */
function FirstRun(): JSX.Element {
  return (
    <div className="page">
      <div className="first-run">
        <div className="first-run-logo">T</div>
        <h1 className="first-run-title">欢迎使用 TVBox Desktop</h1>
        <p className="first-run-desc">
          不内置任何影视站点内容。前往设置导入自己的订阅或本地 JSON 配置源即可开始搜索与观看。
        </p>
        <div className="first-run-actions">
          <NavLink to="/settings" className="btn btn-primary">
            导入订阅配置
          </NavLink>
        </div>

        <div className="first-run-steps">
          <div className="first-run-step">
            <span className="first-run-num">1</span>
            <div>
              <b>添加配置源</b>
              <div className="text-3 fs-12">前往设置导入远程订阅 URL 或本地 JSON 配置文件</div>
            </div>
          </div>
          <div className="first-run-step">
            <span className="first-run-num">2</span>
            <div>
              <b>搜索并开始观看</b>
              <div className="text-3 fs-12">支持多源聚合搜索、分类浏览、电视直播、广告过滤、弹幕与外部播放器硬解</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
