//! 配置源管理：水合、缓存回填、增删改与同步（与 TS sources.ts 一致）。

use crate::services::config;
use crate::services::settings;
use crate::services::util::{as_array, bool_or, get, jstr, merge_object, now_ms, obj, set_str};
use crate::services::AppState;
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::LazyLock;

const NAME: &str = "sources";
static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);
static HTTP_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^https?://").unwrap());

fn kind_of(url: &str) -> &'static str {
    if HTTP_RE.is_match(url) { "url" } else { "file" }
}

fn guess_name(url: &str, kind: &str) -> String {
    if kind == "file" {
        let base = url.rsplit(['\\', '/']).next().unwrap_or("本地配置");
        let base = if base.is_empty() { "本地配置" } else { base };
        return base
            .strip_suffix(".json")
            .or_else(|| {
                // 大小写不敏感地去掉 .json 后缀
                let low = base.to_lowercase();
                low.ends_with(".json").then(|| &base[..base.len() - 5])
            })
            .unwrap_or(base)
            .to_string();
    }
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
        .filter(|h| !h.is_empty())
        .unwrap_or_else(|| "远程配置".to_string())
}

fn set_site_source_name(parsed: &mut Value, name: &str) {
    if let Some(sites) = parsed
        .as_object_mut()
        .and_then(|m| m.get_mut("sites"))
        .and_then(|v| v.as_array_mut())
    {
        for site in sites {
            if let Some(m) = site.as_object_mut() {
                set_str(m, "sourceName", name.to_string());
            }
        }
    }
}

async fn save_sources(state: &AppState, list: Vec<Value>) -> Result<(), String> {
    state.store.write(NAME, Value::Array(list.clone())).await?;
    *state.sources.lock().await = list;
    Ok(())
}

/// 启动时用上次成功的原始配置回填缓存，做到「首屏不等网络」。
pub async fn hydrate(state: &AppState) -> Result<(), String> {
    let list = state.store.read(NAME, Value::Array(Vec::new())).await;
    let raw = as_array(Some(&list));
    // 迁移：移除已下线内置预设（preset://）留下的配置源
    let cleaned: Vec<Value> = raw
        .iter()
        .filter(|item| !get(item, "url").map(jstr).unwrap_or_default().starts_with("preset://"))
        .cloned()
        .collect();
    if cleaned.len() != raw.len() {
        save_sources(state, cleaned.clone()).await?;
    } else {
        *state.sources.lock().await = cleaned.clone();
    }
    for source in &cleaned {
        restore_parsed(state, source);
    }
    Ok(())
}

/// 回填单个源的已解析缓存（同步，锁立即释放）。
pub fn restore_parsed(state: &AppState, source: &Value) {
    let id = get(source, "id").map(jstr).unwrap_or_default();
    if id.is_empty() {
        return;
    }
    let enabled = bool_or(source, "enabled", false);
    let raw = get(source, "raw").filter(|v| !v.is_null());
    let parsed = if enabled {
        match raw {
            Some(raw) => {
                let mut ctx = obj();
                if let Some(v) = get(source, "id") {
                    ctx.insert("sourceId".into(), v.clone());
                }
                if let Some(v) = get(source, "name") {
                    ctx.insert("sourceName".into(), v.clone());
                }
                match config::parse_config(raw, &ctx) {
                    Ok(p) => Some(p),
                    Err(e) => {
                        eprintln!("[sources] 回填 {} 失败: {e}", get(source, "name").map(jstr).unwrap_or_default());
                        None
                    }
                }
            }
            None => None,
        }
    } else {
        None
    };
    if let Ok(mut cache) = state.parsed_cache.try_lock() {
        cache.remove(&id);
        if let Some(p) = parsed {
            cache.insert(id, p);
        }
    }
}

pub async fn list_sources(state: &AppState) -> Result<Vec<Value>, String> {
    hydrate(state).await?;
    Ok(state.sources.lock().await.clone())
}

pub fn get_parsed(state: &AppState, id: &str) -> Option<Value> {
    state.parsed_cache.try_lock().ok().and_then(|g| g.get(id).cloned())
}

pub async fn add_source(state: &AppState, input: &Map<String, Value>) -> Result<Value, String> {
    let url = input.get("url").map(jstr).unwrap_or_default().trim().to_string();
    if url.is_empty() {
        return Err("地址不能为空".into());
    }
    let kind = match input.get("kind").and_then(|v| v.as_str()) {
        Some("url") => "url",
        Some("file") => "file",
        _ => kind_of(&url),
    };
    hydrate(state).await?;
    {
        let list = state.sources.lock().await;
        if list.iter().any(|item| get(item, "url").map(jstr).unwrap_or_default() == url) {
            return Err("该配置源已存在".into());
        }
    }
    let name = input
        .get("name")
        .map(jstr)
        .unwrap_or_default()
        .trim()
        .to_string();
    let name = if name.is_empty() { guess_name(&url, kind) } else { name };

    let mut m = obj();
    set_str(&mut m, "id", uuid::Uuid::new_v4().to_string());
    set_str(&mut m, "name", name);
    set_str(&mut m, "url", url);
    set_str(&mut m, "kind", kind.to_string());
    m.insert("enabled".into(), Value::Bool(true));
    m.insert("lastSync".into(), Value::from(0));
    m.insert("siteCount".into(), Value::from(0));
    m.insert("liveCount".into(), Value::from(0));
    m.insert("parseCount".into(), Value::from(0));
    let source = Value::Object(m);

    let mut list = state.sources.lock().await.clone();
    list.push(source.clone());
    save_sources(state, list).await?;
    crate::services::clear_derived_caches(state);
    Ok(source)
}

pub async fn update_source(state: &AppState, id: &str, patch: &Value) -> Result<Value, String> {
    hydrate(state).await?;
    let list = state.sources.lock().await.clone();
    let Some(pos) = list.iter().position(|item| get(item, "id").map(jstr).unwrap_or_default() == id) else {
        return Err("配置源不存在".into());
    };
    let current = &list[pos];
    let next = merge_object(current, patch);
    let url_changed = get(&next, "url").map(jstr).unwrap_or_default() != get(current, "url").map(jstr).unwrap_or_default();
    let enabled_changed = bool_or(&next, "enabled", true) != bool_or(current, "enabled", true);

    let mut next = next;
    if url_changed {
        let url = get(&next, "url").map(jstr).unwrap_or_default();
        if let Some(m) = next.as_object_mut() {
            set_str(m, "kind", kind_of(&url).to_string());
            m.insert("lastSync".into(), Value::from(0));
            m.insert("siteCount".into(), Value::from(0));
            m.insert("liveCount".into(), Value::from(0));
            m.insert("parseCount".into(), Value::from(0));
            for k in ["raw", "notice", "error"] {
                m.remove(k);
            }
        }
    }
    if url_changed || enabled_changed {
        state.pending_syncs.lock().await.remove(id);
        restore_parsed(state, &next);
    } else if get(&next, "name").map(jstr).unwrap_or_default() != get(current, "name").map(jstr).unwrap_or_default() {
        let name = get(&next, "name").map(jstr).unwrap_or_default();
        if let Ok(mut cache) = state.parsed_cache.try_lock() {
            if let Some(parsed) = cache.get_mut(id) {
                set_site_source_name(parsed, &name);
            }
        }
    }
    let mut list = list;
    list[pos] = next.clone();
    save_sources(state, list).await?;
    crate::services::clear_derived_caches(state);
    Ok(next)
}

pub async fn remove_source(state: &AppState, id: &str) -> Result<(), String> {
    hydrate(state).await?;
    let list = state.sources.lock().await.clone();
    let next: Vec<Value> = list
        .into_iter()
        .filter(|item| get(item, "id").map(jstr).unwrap_or_default() != id)
        .collect();
    save_sources(state, next).await?;
    state.parsed_cache.lock().await.remove(id);
    state.pending_syncs.lock().await.remove(id);
    crate::services::clear_derived_caches(state);
    Ok(())
}

pub async fn sync_source(state: &AppState, id: &str, only_enabled: bool) -> Result<Option<Value>, String> {
    hydrate(state).await?;
    let source = {
        let list = state.sources.lock().await;
        list.iter()
            .find(|item| get(item, "id").map(jstr).unwrap_or_default() == id)
            .cloned()
    };
    let Some(source) = source else { return Ok(None) };
    if only_enabled && !bool_or(&source, "enabled", false) {
        return Ok(None);
    }
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    state.pending_syncs.lock().await.insert(id.to_string(), token);

    let settings = settings::get_settings(state).await;
    let timeout = crate::services::util::num_or(&settings, "timeout", 20.0).max(1.0) as u64;
    if state.pending_syncs.lock().await.get(id) != Some(&token) {
        return Ok(None);
    }
    let source_map = source.as_object().cloned().unwrap_or_else(obj);
    let load_res = config::load_config_source(&source_map, timeout).await;
    let error = load_res.as_ref().err().cloned();

    // 网络请求结束后，用当前列表提交；删除、换地址或切换启用状态会使请求失效。
    if state.pending_syncs.lock().await.get(id) != Some(&token) {
        return Ok(None);
    }
    state.pending_syncs.lock().await.remove(id);
    let list = state.sources.lock().await.clone();
    let Some(pos) = list.iter().position(|item| get(item, "id").map(jstr).unwrap_or_default() == id) else {
        return Ok(None);
    };
    let mut next = list[pos].clone();
    if let Some(m) = next.as_object_mut() {
        if let Some(err) = &error {
            set_str(m, "error", err.clone());
        } else {
            m.remove("error");
        }
    }
    if let Ok(parsed) = load_res {
        let mut parsed = parsed;
        let raw = get(&parsed, "raw").cloned().unwrap_or(Value::Null);
        let parsed_name = get(&parsed, "name").map(jstr).unwrap_or_default();
        let mut next_name = get(&next, "name").map(jstr).unwrap_or_default();
        if next_name.is_empty() {
            next_name = parsed_name;
        }
        let enabled = bool_or(&next, "enabled", false);
        if let Some(m) = next.as_object_mut() {
            m.insert("raw".into(), raw);
            m.insert("lastSync".into(), Value::from(now_ms()));
            set_str(m, "name", next_name.clone());
            match get(&parsed, "notice").filter(|v| !v.is_null()) {
                Some(notice) if !jstr(notice).is_empty() => {
                    m.insert("notice".into(), notice.clone());
                }
                _ => {
                    m.remove("notice");
                }
            }
            m.insert("siteCount".into(), Value::from(as_array(get(&parsed, "sites")).len() as i64));
            m.insert("liveCount".into(), Value::from(as_array(get(&parsed, "lives")).len() as i64));
            m.insert("parseCount".into(), Value::from(as_array(get(&parsed, "parses")).len() as i64));
        }
        if enabled {
            set_site_source_name(&mut parsed, &next_name);
            state.parsed_cache.lock().await.insert(id.to_string(), parsed);
        }
    }
    let mut list = list;
    list[pos] = next.clone();
    save_sources(state, list).await?;
    crate::services::clear_derived_caches(state);
    Ok(Some(next))
}

pub async fn sync_all(state: &AppState, only_enabled: bool) -> Result<Vec<Value>, String> {
    let list = list_sources(state).await?;
    let targets: Vec<Value> = list
        .into_iter()
        .filter(|s| !only_enabled || bool_or(s, "enabled", false))
        .collect();
    let mut results = Vec::new();
    // 顺序同步即可：站点数量有限，避免同时打太多源触发风控
    for source in targets {
        let id = get(&source, "id").map(jstr).unwrap_or_default();
        if let Some(res) = sync_source(state, &id, only_enabled).await? {
            results.push(res);
        }
    }
    Ok(results)
}
