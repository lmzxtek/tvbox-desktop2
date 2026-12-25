import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'

// Tauri 渲染层构建：root 指向 src/renderer，产物输出到项目根 dist
export default defineConfig({
  root: fileURLToPath(new URL('./src/renderer', import.meta.url)),
  plugins: [react()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src/renderer/src', import.meta.url)),
      '@shared': fileURLToPath(new URL('./src/shared', import.meta.url))
    }
  },
  build: {
    outDir: fileURLToPath(new URL('./dist', import.meta.url)),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // 手动分包：按重型依赖类别拆 chunk，避免主包过大
        // 用函数形式（id）避免 Rollup 把源码目录误当入口模块
        manualChunks(id) {
          // 归一化路径（Windows \ 与 / 混用兼容）
          const normalized = id.replace(/\\/g, '/')

          // React 全家桶独立 chunk
          if (normalized.includes('/node_modules/react/') ||
              normalized.includes('/node_modules/react-dom/') ||
              normalized.includes('/node_modules/scheduler/')) {
            return 'react-vendor'
          }

          // ArtPlayer + HLS.js 重型播放器库独立 chunk
          if (normalized.includes('/node_modules/artplayer/') ||
              normalized.includes('/node_modules/hls.js/')) {
            return 'player-vendor'
          }

          // Tauri 客户端 API 独立 chunk
          if (normalized.includes('/node_modules/@tauri-apps/')) {
            return 'tauri-vendor'
          }

          // 其他 node_modules 统一进 vendor chunk
          if (normalized.includes('/node_modules/')) {
            return 'vendor'
          }
        }
      }
    },
    // 分包后单 chunk 仍可能偏大，适度放宽警告阈值（不压制真实体积问题）
    chunkSizeWarningLimit: 800
  },
  server: {
    // 1420 落在 Windows Hyper-V/WSL2 动态保留区间(1338-1437)内，bind 会 EACCES，
    // 改到保留区间之外的 1780；host 强制 IPv4 127.0.0.1，避免解析到 ::1 触发回环权限问题
    port: 1780,
    strictPort: true,
    host: '127.0.0.1'
  }
})
