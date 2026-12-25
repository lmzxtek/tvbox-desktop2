//! 窗口管理：置顶切换、外部链接打开。

use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

/// 设置窗口置顶，返回最终状态。
pub fn set_always_on_top(window: &WebviewWindow, flag: bool) -> Result<bool, String> {
    window
        .set_always_on_top(flag)
        .map_err(|e| e.to_string())?;
    Ok(window.is_always_on_top().unwrap_or(false))
}

/// 获取窗口置顶状态。
pub fn is_always_on_top(window: &WebviewWindow) -> bool {
    window.is_always_on_top().unwrap_or(false)
}

/// 把 http/https 链接交给系统浏览器打开。
pub fn open_external(app: &AppHandle, url: &str) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("仅支持打开 http/https 链接".into());
    }
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|e| e.to_string())
}
