import React from 'react'
import ReactDOM from 'react-dom/client'
import { HashRouter } from 'react-router-dom'
import App from './App'
import { installApiBridge } from './api-bridge'
import type { AppSettings, ThemeMode } from '../../shared/types'
import './styles/tokens.css'
import './styles/global.css'

// Tauri 下没有 preload，入口处把桥挂到 window.api
installApiBridge()

/** 同步解析主题模式：system 跟随系统，否则按配置 */
function resolveTheme(mode: ThemeMode = 'system'): 'light' | 'dark' {
  if (mode !== 'system') return mode
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

/** 在 React 挂载前同步应用主题，消除冷启动主题闪烁 */
function applyInitialTheme(settings: Partial<AppSettings> | null): void {
  const root = document.documentElement
  const theme = resolveTheme(settings?.theme)
  root.dataset.theme = theme
  if (settings?.density) root.dataset.density = settings.density
  if (settings?.accent) {
    root.style.setProperty('--accent', settings.accent)
  }
}

/** 应用启动入口：先拉取配置应用主题，再挂载 UI */
async function bootstrap() {
  let settings: Partial<AppSettings> | null = null
  try {
    // 超时 2s：即使后端未就绪也不能阻塞 UI 挂载（走默认主题）
    settings = await Promise.race([
      window.api.settings.get(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000))
    ])
  } catch {
    settings = null // 读取失败走默认主题，不崩溃
  }
  applyInitialTheme(settings)

  ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
    <React.StrictMode>
      <HashRouter>
        <App />
      </HashRouter>
    </React.StrictMode>
  )
}

void bootstrap()
