//! 纯 Rust 业务后端：所有 IPC 通道在 Tauri 进程内直接执行，无外部运行时/辅助进程。

pub mod cms;
pub mod common;
pub mod config;
pub mod html;
pub mod http;
pub mod store;
pub mod util;

pub mod category;
pub mod danmaku;
pub mod detail;
pub mod home;
pub mod library;
pub mod live;
pub mod live_health;
pub mod local_proxy;
pub mod parse;
pub mod player;
pub mod search;
pub mod settings;
pub mod sites;
pub mod sources;
pub mod spider;
pub mod stream_resolve;
pub mod updates;

#[cfg(test)]
mod tests;

use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::AtomicU64;
use std::sync::Arc;
use tokio::sync::Mutex;

/// 应用共享状态（无 sidecar、无 loopback 控制通道）。
#[derive(Clone)]
pub struct AppState {
    pub store: store::Store,
    pub local_proxy: local_proxy::LocalProxy,
    /// 已解析配置缓存：sourceId -> ParsedConfig
    pub parsed_cache: Arc<Mutex<HashMap<String, Value>>>,
    /// 已水合的配置源列表
    pub sources: Arc<Mutex<Vec<Value>>>,
    /// 同步请求令牌，防止过期请求覆盖
    pub pending_syncs: Arc<Mutex<HashMap<String, u64>>>,
    /// 分类树缓存
    pub category_cache: Arc<Mutex<HashMap<String, (i64, Vec<Value>)>>>,
    pub category_generation: Arc<AtomicU64>,
    /// 首页内容位缓存
    pub home_cache: Arc<Mutex<Option<(String, i64, Vec<Value>)>>>,
    /// 直播缓存
    pub live_cache: Arc<Mutex<Option<(i64, Value)>>>,
    pub live_generation: Arc<AtomicU64>,
    /// 搜索取消令牌
    pub search_token: Arc<AtomicU64>,
    /// 播放器扫描缓存
    pub player_scan_cache: Arc<Mutex<Option<(i64, Vec<Value>)>>>,
    /// 直播体检在途探测
    pub health_inflight: Arc<Mutex<HashMap<String, Value>>>,
}

impl Default for AppState {
    fn default() -> Self {
        Self::new()
    }
}

impl AppState {
    pub fn new() -> Self {
        Self {
            store: store::Store::new(),
            local_proxy: local_proxy::LocalProxy::default(),
            parsed_cache: Arc::new(Mutex::new(HashMap::new())),
            sources: Arc::new(Mutex::new(Vec::new())),
            pending_syncs: Arc::new(Mutex::new(HashMap::new())),
            category_cache: Arc::new(Mutex::new(HashMap::new())),
            category_generation: Arc::new(AtomicU64::new(0)),
            home_cache: Arc::new(Mutex::new(None)),
            live_cache: Arc::new(Mutex::new(None)),
            live_generation: Arc::new(AtomicU64::new(0)),
            search_token: Arc::new(AtomicU64::new(0)),
            player_scan_cache: Arc::new(Mutex::new(None)),
            health_inflight: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn init(&self) {
        let _ = sources::hydrate(self).await;
        let _ = self.local_proxy.start().await;
    }

    /// 退出事件在同步上下文调用：立即同步落盘，并异步关闭本地代理监听。
    pub fn shutdown_on_exit(&self) {
        self.store.flush_all_sync();
        let proxy = self.local_proxy.clone();
        tauri::async_runtime::spawn(async move {
            proxy.stop().await;
        });
    }
}

pub fn clear_derived_caches(state: &AppState) {
    category::clear_category_cache(state);
    home::clear_home_cache(state);
    live::clear_live_cache(state);
}

/// 允许经 passthrough 转发的业务通道白名单（与 src/shared/ipc.ts 的 PASSTHROUGH_CHANNELS 完全一致）。
pub const ALLOWED_CHANNELS: &[&str] = &[
    "settings:get", "settings:set",
    "sources:list", "sources:add", "sources:update", "sources:remove", "sources:sync", "sources:sync-all",
    "sites:list", "sites:set-enabled", "sites:set-all-enabled", "sites:test",
    "search:run", "search:cancel",
    "detail:get", "category:list", "category:browse", "home:sections",
    "live:load", "live:resolve", "live:health", "live:probe", "live:clear-health",
    "library:get", "library:toggle-favorite", "library:remove-favorite", "library:clear-favorites",
    "library:record", "library:remove-history-group", "library:clear-history",
    "player:detect", "player:open",
    "parse:resolve", "parse:proxy-hls",
    "danmaku:match", "danmaku:search", "danmaku:load", "danmaku:load-url", "danmaku:load-file", "danmaku:test",
    "app:check-update", "app:startup-update", "app:dismiss-startup-update",
];

/// 同步分发（搜索流式通道由 commands::search_run 单独处理）。
pub async fn dispatch(
    state: &AppState,
    channel: &str,
    args: &Value,
) -> Result<Value, String> {
    let a = args.as_object().cloned().unwrap_or_default();
    let arg = |k: &str| a.get(k).cloned().unwrap_or(Value::Null);
    let str_of = |k: &str| util::s(Some(&arg(k)));
    match channel {
        // ── 设置 ──
        "settings:get" => Ok(settings::get_settings(state).await),
        "settings:set" => Ok(settings::save_settings(state, &arg("patch")).await),

        // ── 配置源 ──
        "sources:list" => sources::list_sources(state).await.map(Value::Array),
        "sources:add" => sources::add_source(state, arg("input").as_object().unwrap_or(&a)).await,
        "sources:update" => sources::update_source(state, &str_of("id"), &arg("patch")).await,
        "sources:remove" => sources::remove_source(state, &str_of("id")).await.map(|_| Value::Null),
        "sources:sync" => sources::sync_source(state, &str_of("id"), false).await.map(|v| v.unwrap_or(Value::Null)),
        "sources:sync-all" => sources::sync_all(state, true).await.map(Value::Array),

        // ── 影视源 ──
        "sites:list" => sites::get_sites(state).await.map(Value::Array),
        "sites:set-enabled" => sites::set_site_enabled(state, &str_of("key"), util::bool_or(args, "enabled", false)).await.map(|_| Value::Null),
        "sites:set-all-enabled" => sites::set_sites_enabled(state, &util::as_array(Some(&arg("keys"))), util::bool_or(args, "enabled", false)).await.map(|_| Value::Null),
        "sites:test" => sites::test_site(state, &str_of("key")).await,

        // ── 搜索 ──
        "search:run" => search::search_all(state, &str_of("wd"), &arg("options"), None).await,
        "search:cancel" => { search::cancel_search(state); Ok(Value::Object(util::obj())) }

        // ── 详情/分类/首页 ──
        "detail:get" => detail::get_vod_detail(state, &str_of("siteKey"), &str_of("vodId")).await,
        "category:list" => category::list_categories(state).await.map(Value::Array),
        "category:browse" => category::browse_category(state, &str_of("bucket"), &str_of("sub"), util::i64_or(args, "page", 1)).await,
        "home:sections" => home::list_home_sections(state, util::bool_or(args, "force", false)).await.map(Value::Array),

        // ── 直播 ──
        "live:load" => live::load_live(state, util::bool_or(args, "force", false)).await,
        "live:resolve" => stream_resolve::resolve_room_url(&str_of("url")).await,
        "live:health" => live_health::get_health(state).await,
        "live:probe" => live_health::probe_lines(state, &util::as_array(Some(&arg("urls"))), &arg("options")).await,
        "live:clear-health" => live_health::clear_health(state).await,

        // ── 收藏/历史 ──
        "library:get" => library::get_library(state).await,
        "library:toggle-favorite" => library::toggle_favorite(state, arg("input").as_object().unwrap_or(&a)).await,
        "library:remove-favorite" => library::remove_favorite(state, &str_of("key")).await.map(|_| Value::Null),
        "library:clear-favorites" => library::clear_favorites(state).await.map(|_| Value::Null),
        "library:record" => library::record_history(state, arg("input").as_object().unwrap_or(&a)).await.map(|_| Value::Null),
        "library:remove-history-group" => library::remove_history_group(state, &str_of("key")).await.map(|_| Value::Null),
        "library:clear-history" => library::clear_history(state).await.map(|_| Value::Null),

        // ── 外部播放器 ──
        "player:detect" => player::detect_players(state).await.map(Value::Array),
        "player:open" => player::open_in_player(state, &str_of("url"), &str_of("title"), &arg("options")).await,

        // ── 解析/HLS 代理 ──
        "parse:resolve" => parse::resolve_play_url(state, &str_of("url"), &arg("options")).await,
        "parse:proxy-hls" => local_proxy::register_hls_proxy(state, &str_of("url"), arg("referer").as_str()).await.map(Value::String),

        // ── 弹幕 ──
        "danmaku:match" => danmaku::match_and_load_danmaku(state, arg("input").as_object().unwrap_or(&a)).await,
        "danmaku:search" => danmaku::search_danmaku(state, &str_of("keyword")).await.map(Value::Array),
        "danmaku:load" => danmaku::load_danmaku_episode(state, arg("input").as_object().unwrap_or(&a)).await,
        "danmaku:load-url" => danmaku::load_danmaku_from_url(state, &str_of("url")).await,
        "danmaku:load-file" => danmaku::load_danmaku_from_file(state, &str_of("filePath")).await,
        "danmaku:test" => danmaku::test_danmaku_source(state, arg("apiBase").as_str()).await,

        // ── 更新 ──
        "app:check-update" => updates::check_for_update(env!("CARGO_PKG_VERSION")).await,
        "app:startup-update" => updates::startup_update(state, env!("CARGO_PKG_VERSION")).await,
        "app:dismiss-startup-update" => updates::dismiss_startup_update(state, env!("CARGO_PKG_VERSION")).await.map(|_| Value::Null),

        _ => Err(format!("未知业务通道：{channel}")),
    }
}
