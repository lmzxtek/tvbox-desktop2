# TVBox Desktop

[![Version](https://img.shields.io/badge/version-v1.0.7-2563EB)](CHANGELOG.md)
[![License](https://img.shields.io/github/license/hgtuj5688/tvbox-desktop?color=16A34A)](LICENSE)

极简的 Windows 桌面影视聚合客户端。兼容 TVBox 配置订阅与原生 4K 网盘蜘蛛源，支持深浅色主题、开箱即用的桌面交互、原画直连与内置弹幕。

> 本仓库基于 [hgtuj5688/tvbox-desktop](https://github.com/hgtuj5688/tvbox-desktop) 进行二次开发，感谢原作者的开源贡献。

![首页](shots/home.png)

| 项目 | 说明 |
| --- | --- |
| **技术栈** | Electron 44 · React 19 · TypeScript 7 · Vite 7 · Zustand · ArtPlayer + hls.js |
| **形态** | 绿色便携，配置与缓存均落在程序同级 `data/` 目录 |
| **变更记录** | 见 [CHANGELOG.md](CHANGELOG.md) |
| **许可证** | [MIT](LICENSE) |

---

## 核心特性

- **原生 4K 网盘直连与防爆盘**
  - 支持 **夸克网盘 / UC 网盘 / 阿里云盘 / 百度网盘** 扫码或手动凭证登录，支持配置导入/导出。
  - 启动后后台静默巡检网盘登录态，过期账号在侧边栏「网盘账号」处标红提醒。
  - 详情页只读列目录（零转存）；播放单集时按需转存到 `/TVBoxDesktop_Cache` 并按 FIFO 自动清理，遇到空间不足时自动清空临时缓存并重试转存。
  - 内嵌播放优先拉取 **4K 原画流**（通过本地 HTTP 代理透传请求头），解码不兼容时自动降级官方转码流；同时支持一键唤起外部播放器（PotPlayer / mpv / VLC 等）。
- **内置多平台弹幕与自定义 API**
  - 默认开启内置直连弹幕，支持 **腾讯视频、B 站、爱奇艺**（含优酷兜底），无需额外配置即可加载。
  - 按时间加载全部有效弹幕，播放页的弹幕按钮显示匹配状态，实际加载条数可在 Toast 和弹幕面板中查看。
  - 支持在设置页接入自定义 DandanPlay v2 / `danmu_api` 节点并一键测速。
- **多协议影视源与聚合搜索**
  - 兼容标准 TVBox 订阅及扩展字段，支持原生网盘蜘蛛（`netdisk_spider`，多备用域名故障切换）、外置 JS 热重载规则（`js_spider`，`data/spiders/*.js`）、远程 T4 协议（`t4`）、苹果 CMS（`cms`/`api`）及网页规则站（`html`）。
  - 同步期间可修改、停用或删除订阅。重新启用时可恢复上次成功同步的站点。
  - 并发聚合搜索，自动同名合并、单站择优，支持最近 15 条快捷搜索历史（顶栏下拉与空白页标签），从详情页返回搜索页自动恢复筛选条件与滚动位置，并支持右下角一键「回到顶部 / 滚动到底部」。
- **首页与分类浏览合一**
  - 顶部一键切换当前首页数据源与原始分类标签，上方展示「继续观看」，下方推荐内容平铺换行，滚动自动加载下一页。
- **增强内嵌播放器**
  - 基于 ArtPlayer + hls.js，提供实时分辨率与下载速率 HUD、实时响度自适应音量增强（默认自动平衡 5.1/7.1 与小声 AAC 2.0 片源，并附防爆音限幅器与多档手动倍率）、长按 `→` / 长按画面 `3×` 临时倍速与滚轮调音量手势、可折叠右侧线路与选集栏（右上角收起、折叠后下方「展开选集」，支持 40 集分组、正倒序与当前集自动居中）、跨线路同集智能匹配、自动续播下一集，以及顶部栏一体式窗口置顶；切线与选集不污染返回历史栈。
  - 支持浅色、深色（柔和深灰）与跟随系统外观主题，可在设置页或侧边栏底部带水波过渡一键切换。
  - 自动过滤已识别的 M3U8 点播广告（可在设置页「播放与弹幕」随时开关）。兼容的播放列表会扣除广告时长，需要保留原时间轴的流会跳过对应分片；命中后通过 Toast 提示过滤条数与过滤时长（全屏状态下同样可见）。
- **电视直播与线路体检**
  - 支持 `m3u` / `txt` 直播源按频道名合并为多线路卡片，支持 `huya://` / `douyin://` 房间号实时换流。
  - 后台 4KB 轻量探活，默认隐藏全失效频道，播放中断自动切换下一可用线路。
- **收藏、观看历史与网络自愈**
  - 观看历史按归一化片名合并多源进度，具备断点保护（不会因未读到时长被 `0/0` 覆盖）。
  - 启动时自动探测 Windows 系统代理；若代理端口未监听则自动回落直连，避免海报与视频全黑。

---

## 界面预览

| 聚合搜索 | 影片详情 |
| --- | --- |
| ![聚合搜索](shots/search.png) | ![影片详情](shots/detail.png) |

| 内嵌播放与内置弹幕 | 收藏与观看历史 |
| --- | --- |
| ![内嵌播放](shots/player.png) | ![收藏与观看历史](shots/library.png) |

| 影视源管理 | 电视直播 |
| --- | --- |
| ![影视源管理](shots/sites.png) | ![电视直播](shots/live.png) |

| 配置源设置 | 播放与弹幕设置 |
| --- | --- |
| ![配置源设置](shots/settings.png) | ![播放与弹幕设置](shots/settings-player.png) |

---

## 安装与使用

可通过源码执行 `npm run build:win` 在本地 `release/` 目录生成安装包（或从对应仓库的 Releases 获取）：

| 安装包 | 说明 |
| --- | --- |
| `TVBox Desktop-1.0.7-x64.exe` | **安装版（推荐）**，向导安装，自动创建桌面与开始菜单快捷方式，覆盖升级自动保留 `data/`，手动卸载时可选择是否保留数据 |
| `TVBox Desktop-1.0.7-x64.zip` | **免安装版**，解压到有写入权限的目录后运行 `TVBox Desktop.exe` |

> **注意**：
> 1. 请勿安装到 `C:\Program Files` 等需要管理员权限的只读目录，否则同级 `data/` 无法写入（会自动退回 `%APPDATA%\tvbox-desktop\`）。
> 2. 应用未购买代码签名证书，首次运行若触发 Windows SmartScreen，点击「更多信息」→「仍要运行」即可。
> 3. 覆盖安装新版 `.exe` 会自动保留安装目录下的 `data/`（含从 `v1.0.0~v1.0.6` 升级）；手动卸载时默认保留用户数据，可在弹窗中按需选择删除。

### 首次使用

应用默认**不自动启用任何第三方影视内容**，首次启动进入引导页：

1. 在引导页或「**设置 → 配置源**」中按需添加「**内置影视源**」模板（含 7 个 4K 网盘源与 5 个免登录直连 m3u8 源），或导入你自己的 TVBox 订阅链接 / 本地 JSON 文件。
2. 如需播放 4K 网盘资源，可再前往「**网盘账号**」页扫码或粘贴凭证登录夸克 / UC / 阿里云盘 / 百度网盘。

---

## 开发与构建

需要 Node.js 22.12 或更新版本与 npm。

```bash
npm install          # 安装依赖（postinstall 会按需补下 Electron 二进制）
npm run dev          # 启动开发模式（支持渲染进程热更新）
```

若国内网络下载 Electron 二进制失败，可手动指定镜像补下：

```powershell
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
node node_modules/electron/install.js
```

### 常用脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 启动 Electron 开发窗口 |
| `npm run dev:debug` | 启动开发窗口并开启 CDP 调试端口 `9222` |
| `npm run typecheck` | 运行主进程与渲染进程双工程 TypeScript 检查 |
| `npm run build` | 构建 `out/`（主进程 / preload / 渲染进程） |
| `npm run build:win` | 构建并通过 `electron-builder` 打包 NSIS 安装包与免安装 zip 到 `release/` |
| `npm run selftest` | 构建并启动独立的 Electron 实例执行端到端自检，使用临时数据目录，结束后自动清理 |
| `npm run test:hls-ads` | 运行 M3U8 广告识别、播放列表改写与时间换算测试 |

Windows 打包如遇 `nsis` / `7zip` 下载缓慢，可先设置镜像：

```powershell
$env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
npm run build:win
```

应用图标由脚本零依赖生成（`build/icon.png` 与多尺寸 `build/icon.ico`）：

```bash
node scripts/make-icon.mjs
```

---

## 配置订阅格式

兼容标准 TVBox 订阅（直接填入订阅地址即可）及带 `tvboxDesktop` 扩展字段的格式：

```json
{
  "format": "tvbox-desktop/1",
  "name": "我的订阅",
  "sites": [
    {
      "key": "wogg_4k",
      "name": "玩偶 4K",
      "type": "netdisk_spider",
      "api": "csp_Wogg",
      "searchable": 1,
      "ext": {
        "template": "wogg",
        "site": ["https://example1.com", "https://example2.com"]
      }
    },
    {
      "key": "example_cms",
      "name": "示例直连站",
      "type": "cms",
      "api": "https://example.com/api.php/provide/vod",
      "searchable": 1
    }
  ],
  "lives": [{ "name": "直播源", "url": "https://example.com/live.txt" }],
  "headers": [{ "host": "*.example.com", "header": { "User-Agent": "okhttp/3.12.0" } }]
}
```

### 支持的站点类型

| `type` 值 | 说明 | 支持情况 |
| --- | --- | --- |
| `"netdisk_spider"` | 原生网盘蜘蛛模板（`wogg` / `fishcloud`，支持 `ext.site` 多域名容灾） | 搜索 / 分类 / 4K 网盘 |
| `"js_spider"` | 外置 JS 规则（放在 `data/spiders/*.js`，支持设置页一键重载） | 热加载 |
| `"t4"` | 远程 T4 HTTP 蜘蛛协议 | 搜索 / 分类 / 详情 |
| `3` / `"cms"` / `4` / `"api"` | 苹果 CMS 采集接口（`csp_*` 按网盘模板或外置 JS 识别） | 搜索 / 分类 / 详情 |
| `1` / `"html"` | 基于 CSS 选择器规则的网页站 | 仅搜索 |
| `0` / `"spider"` | 未适配的安卓 jar/dex Java Spider | 不支持（界面灰显提示） |

### 直播房间号语法

对于签名易过期的直播平台，可在 `txt` 直播源中直接填写房间号，点播时实时换取播放地址：

```text
游戏赛事,#genre#
虎牙示例,huya://10188
抖音示例,douyin://<web_rid>
```

---

## 目录结构

```text
src/
  shared/                  主进程与渲染进程共享类型、IPC 通道与标签
  preload/                 contextBridge 暴露 window.api
  main/
    index.ts               窗口生命周期与 IPC 注册
    services/
      netdisk/             夸克 / UC / 阿里 / 百度认证、列目录、按需转存与 FIFO 防爆盘
      spiders/             原生网盘蜘蛛模板（wogg / fishcloud）、T4 与外置 JS 运行器
      danmaku.ts           腾讯 / B站 / 爱奇艺 / 优酷弹幕直连与自定义弹幕 API
      localProxy.ts        本地 HTTP 代理（4K 原画请求头透传与 Range 支持）
      sources.ts / sites.ts / config.ts / presets.ts
      home.ts / search.ts / category.ts / detail.ts / cms.ts / htmlRules.ts
      live.ts / liveHealth.ts / streamResolve.ts
      player.ts / parse.ts / library.ts / settings.ts / proxy.ts / http.ts / store.ts
  renderer/
    index.html             渲染入口与 CSP 策略
    src/pages/             Home / Search / Detail / Player / Live / Library / Sites / Netdisk / Settings
    src/components/        Sidebar / TopBar / VodCard / Poster / QrLoginModal / Switch / Toasts / EmptyState
    src/store/useApp.ts    全局状态、同名合并与搜索缓存
    src/utils/             artplayer / media / normalize / format
    src/styles/            tokens.css / global.css / pages.css
samples/                   示例订阅与自检配置
scripts/                   构建、图标生成、桩服务与端到端自检脚本
build/                     应用图标资源
electron-builder.yml       Windows 打包配置
```

---

## 数据目录

便携模式下，所有用户数据默认保存在程序同级 `data/` 中（开发环境为仓库根目录 `data/`）：

```text
data/
  settings.json            应用与播放/弹幕/防爆盘设置
  sources.json             已添加的配置源
  sites.json               影视源启用状态与本地覆盖
  netdisk.json             网盘账号登录凭证（本地保存，切勿泄露）
  history.json             观看历史（最多保留 200 条）
  favorites.json           收藏列表
  live-health.json         直播线路体检缓存
  presets/                 按需落盘的内置预设模板
  spiders/                 外置 JS 规则目录
  session/                 Chromium 缓存与会话
```

---

## 已知限制

- 仅支持桌面端可运行的站点协议；依赖安卓 jar/dex 的 Java Spider（`type: 0`）无法运行。
- 网页分享地址解析仅支持直接提取与 HTTP 解析（`type=1/2`），暂不支持浏览器嗅探（`type=0`）。
- 优酷官方弹幕接口当前存在服务端限制，内置弹幕已做静默兜底，不影响腾讯 / B站 / 爱奇艺加载。
- 外部播放器自动检测通过常见路径与系统注册表查询，自定义绿色版路径需在设置页手动指定一次。

---

## 免责声明

- 本项目**仅为一个桌面端播放器与聚合浏览工具**，不提供、不托管、不存储任何影视或直播内容。
- 所有数据均由使用者自行添加的第三方订阅源或个人网盘账号实时获取；按需添加的「内置影视源」模板仅作示例参考，项目维护者不对任何第三方站点的可用性、合法性与内容负责。
- 请仅将本项目用于学习 Electron / React / TypeScript 桌面应用开发，遵守当地法律法规，支持正版内容。
