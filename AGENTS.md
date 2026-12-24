# TVBox Desktop 开发守则

适用于人工开发与 AI 协作。修改代码前先读相关上下文，遵循「最小完整改动」原则，不加未要求的抽象或兜底开关。

## 1. 架构与安全红线

- **进程边界**：外网请求、凭证读写、网盘转存、本地代理与磁盘 I/O 全部留在 `src/main/`；渲染层只通过 `window.api`（`preload`）受控 IPC 通信。
- **IPC 同步**：新增/修改/删除 IPC 通道时，必须同步更新 `src/shared/ipc.ts`、`src/preload/index.ts`、`src/main/index.ts`，并清理不再使用的处理函数与类型。
- **凭证保护**：严禁在日志、Toast、错误信息、自检输出或提交记录中泄露明文 `Cookie`、`BDUSS`、`STOKEN`、`token` 等网盘凭证。
- **数据目录**：运行期数据落在程序同级 `data/`（便携优先），严禁提交 `data/`、`out/`、`release/`、`dist/` 及临时调试入口（如手动测试播放页）。
- **零原生编译依赖**：不随意引入依赖 `node-gyp` 的原生 C++ 包。

## 2. UI、交互与样式约定

- **复用组件与主题变量**：优先复用 `ConfirmModal`、`Switch`、`EmptyState`、`Poster`、`VodCard` 与 `src/renderer/src/styles/tokens.css` 变量；**禁止使用原生 `window.confirm` / `alert` / `prompt`**。
- **三态外观主题**：新增界面必须同时兼容浅色、深色与跟随系统主题（避免写死纯白/纯黑底色）。
- **弹窗与快捷键**：弹窗需支持点击遮罩与 `Esc` 关闭，破坏性操作确认弹窗默认聚焦「取消」并带 `role="alertdialog"`、`aria-labelledby`。
- **滚动与状态记忆**：需要跨路由保留滚动位置的页面复用 `useScrollMemory`（`useLayoutEffect` 同步保存/恢复，避免卸载高度坍塌覆盖）；列表页注意保留搜索筛选词与分页状态。
- **播放与选集**：长选集（> 40 集）复用 `src/renderer/src/utils/media.ts` 中的 `buildEpisodeGroups` 分组（同步正/倒序）；需在全屏下可见的播放器浮层应挂入 `art.template.$player`（如 `createPortal`）。

## 3. 测试与校验（务实原则）

- **补充自检**：新增或修改功能、交互或关键修复后，必须在 `scripts/selftest.mjs` 补充或更新对应断言。
- **功能/逻辑/UI 改动**：完成后必须运行：
  ```bash
  npm run typecheck && npm run build && npm run selftest
  ```
- **涉及 M3U8 广告过滤**：额外运行 `npm run test:hls-ads`。
- **纯文案 / 注释微调**：可跳过 `selftest`，只做必要的格式或静态检查；删除 IPC/导出/CSS 前后务必跑 `typecheck`（注意跨行调用如 `window.api.foo\n  .bar()`）。

## 4. 文档与发版同步

- **行为变化同步文档**：改动影响用户可见功能、交互流程、安装/卸载行为或常用脚本时，同步更新 `README.md` 与 `CHANGELOG.md`（文案保持与现网一致，不使用过时表述）。
- **发版清单**：
  1. 同步更新 `package.json` 版本号、`README.md` 徽章与安装包文件名、`CHANGELOG.md` 条目。
  2. 涉及安装/卸载逻辑时，确保 `build/installer.nsh` 保留安装目录 `data/`（覆盖升级跳过删除，手动卸载默认保留）。
  3. 发布前重新执行 `npm run build:win` 核对 `release/` 产物，不要直接复用旧版安装包。

## 5. Git 提交规范

- **按功能点拆分提交**：避免把无关功能、清理和发版文档混在一个提交中。
- **提交信息**：使用中文 Conventional Commits，如 `feat(player): ...`、`fix(installer): ...`、`refactor(modal): ...`、`test(selftest): ...`、`chore(release): ...`。
- **保持工作区整洁**：使用 LF 行尾；删除无用文件、死导出、死 CSS 时顺手清理对应引用，不留备份/临时脚本。
