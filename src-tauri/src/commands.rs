//! 命令层：渲染层 invoke 在 Tauri 进程内直接调用纯 Rust 业务服务，
//! 无 loopback HTTP、无调用令牌、无子进程 / sidecar。

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State, WebviewWindow};

use crate::services::{self, AppState};
use crate::window;

const SEARCH_PROGRESS_EVENT: &str = "search:progress";

/// 应用版本与架构信息（渲染层「关于」用）。
#[tauri::command]
pub fn app_info(_app: AppHandle) -> Value {
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "tauri": env!("CARGO_PKG_VERSION"),
        "platform": format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
        "userData": crate::env::user_data_dir().to_string_lossy(),
        "runtime": {
            "shell": "Tauri v2",
            "shellVersion": env!("CARGO_PKG_VERSION"),
            "webview": "系统 WebView2 (Windows)",
            "backend": "纯 Rust (tokio + reqwest + scraper)",
            "native": "Rust (单进程，无外部运行时)"
        },
        "architecture": [
            {
                "layer": "渲染层",
                "tech": "React 19 · TypeScript · Vite · Zustand",
                "path": "src/renderer/",
                "desc": "UI、状态管理、路由、ArtPlayer 播放器封装"
            },
            {
                "layer": "桥接层",
                "tech": "Tauri IPC (invoke + passthrough)",
                "path": "src/renderer/src/api-bridge.ts · src-tauri/src/commands.rs",
                "desc": "渲染层调用统一走 invoke('passthrough', channel, args)，进程内直接分发到 Rust 业务服务"
            },
            {
                "layer": "Rust 业务与原生层",
                "tech": "Tauri v2 · tokio · reqwest · scraper · hyper",
                "path": "src-tauri/src/",
                "desc": "窗口生命周期、配置源/影视源/搜索/详情/直播/解析/弹幕/本地流代理全部在单进程内完成"
            },
            {
                "layer": "数据层",
                "tech": "JSON 文件（便携 data/ 或系统用户数据目录）",
                "path": "data/",
                "desc": "settings.json / sources.json / sites.json / history.json，实际位置见上方用户数据目录"
            }
        ],
    })
}

#[tauri::command]
pub async fn app_check_update(state: State<'_, AppState>) -> Result<Value, String> {
    services::dispatch(&state, "app:check-update", &json!({})).await
}

#[tauri::command]
pub async fn app_startup_update(state: State<'_, AppState>) -> Result<Value, String> {
    services::dispatch(&state, "app:startup-update", &json!({})).await
}

#[tauri::command]
pub async fn app_dismiss_startup_update(state: State<'_, AppState>) -> Result<(), String> {
    services::dispatch(&state, "app:dismiss-startup-update", &json!({})).await?;
    Ok(())
}

#[tauri::command]
pub fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    window::open_external(&app, &url)
}

#[tauri::command]
pub fn window_get_always_on_top(window: WebviewWindow) -> bool {
    window::is_always_on_top(&window)
}

#[tauri::command]
pub fn window_set_always_on_top(window: WebviewWindow, flag: bool) -> Result<bool, String> {
    window::set_always_on_top(&window, flag)
}

#[tauri::command]
pub fn window_sync_theme(_window: WebviewWindow, resolved: String) -> Result<(), String> {
    let _ = resolved;
    Ok(())
}

/// 通用业务分发：白名单校验后在进程内直接执行 Rust 服务。
#[tauri::command]
pub async fn passthrough(
    state: State<'_, AppState>,
    channel: String,
    args: Option<Value>,
) -> Result<Value, String> {
    if !services::ALLOWED_CHANNELS.contains(&channel.as_str()) {
        return Err(format!("未知业务通道：{channel}"));
    }
    services::dispatch(&state, &channel, &args.unwrap_or_else(|| json!({}))).await
}

/// 流式搜索：每完成一个站点直接通过 Tauri 事件推送进度。
#[tauri::command]
pub async fn search_run(
    app: AppHandle,
    state: State<'_, AppState>,
    wd: String,
    options: Option<Value>,
) -> Result<Value, String> {
    let mut cb = |result: &Value, done: i64, total: i64| {
        let _ = app.emit(
            SEARCH_PROGRESS_EVENT,
            json!({ "wd": wd, "done": done, "total": total, "result": result }),
        );
    };
    services::search::search_all(&state, &wd, &options.unwrap_or_else(|| json!({})), Some(&mut cb)).await
}
