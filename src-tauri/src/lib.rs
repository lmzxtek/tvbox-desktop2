//! TVBox Desktop (Tauri) — 纯 Rust + TypeScript 应用入口。
//!
//! 所有业务逻辑（配置源/影视源/搜索/详情/直播/解析/弹幕/本地流代理）在 Tauri
//! 单进程内由 Rust 直接实现，不依赖 Bun、Node、外部运行时或辅助进程。

mod commands;
mod env;
mod services;
mod window;

use tauri::{Manager, RunEvent};

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .setup(|app| {
            // 必须在任何配置读写之前确定数据目录（安装版回退到用户数据目录）
            crate::env::init(&app.handle());
            let state = services::AppState::new();
            let boot = state.clone();
            tauri::async_runtime::spawn(async move {
                boot.init().await;
            });
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // ── 应用与窗口 ──
            commands::app_info,
            commands::app_check_update,
            commands::app_startup_update,
            commands::app_dismiss_startup_update,
            commands::open_external,
            commands::window_get_always_on_top,
            commands::window_set_always_on_top,
            commands::window_sync_theme,
            // ── 流式搜索 ──
            commands::search_run,
            // ── 通用业务分发（全部在 Rust 进程内执行）──
            commands::passthrough,
        ])
        .build(tauri::generate_context!())
        .expect("error while building TVBox Desktop")
        .run(|app_handle, event| {
            if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit { .. }) {
                if let Some(state) = app_handle.try_state::<services::AppState>() {
                    state.shutdown_on_exit();
                }
            }
        });
}
