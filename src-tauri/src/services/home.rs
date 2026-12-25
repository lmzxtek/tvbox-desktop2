//! 首页内容位：按 settings.homeSites[0] 生成一个推荐更新内容位，失败不抛异常。
//! 与 src-main/services/home.ts 语义对齐。

use crate::services::cms::{build_cms_browse_url, build_cms_url, is_cms_ok, CmsQuery};
use crate::services::common::cms_item_to_vod;
use crate::services::config::is_spider_site;
use crate::services::http::{fetch_text, parse_loose_json, RequestOptions};
use crate::services::settings::get_settings;
use crate::services::sites::{get_sites, resolve_header};
use crate::services::spider;
use crate::services::util::{as_array, get, i64_or, jstr, now_ms, obj, pool, set_str};
use crate::services::AppState;
use serde_json::Value;

const LIMIT: i64 = 24;
const TTL: i64 = 10 * 60 * 1000;
const ERROR_TTL: i64 = 60 * 1000;

fn str_or(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(other) => jstr(other).trim().to_string(),
    }
}

async fn req_options(state: &AppState, site: &Value, url: &str) -> RequestOptions {
    let settings = get_settings(state).await;
    let timeout = i64_or(site, "timeout", i64_or(&settings, "timeout", 20)).max(1) as u64;
    let header = resolve_header(state, site, url).await.unwrap_or_default();
    RequestOptions { header, timeout: Some(timeout), ..Default::default() }
}

pub fn clear_home_cache(state: &AppState) {
    if let Ok(mut cache) = state.home_cache.try_lock() {
        *cache = None;
    }
}

fn is_home_supported(site: &Value) -> bool {
    (matches!(get(site, "type").and_then(|v| v.as_i64()), Some(3) | Some(4))
        || is_spider_site(site))
        && crate::services::util::bool_or(site, "enabled", true)
        && str_or(get(site, "unsupported")).is_empty()
        && !str_or(get(site, "api")).is_empty()
}

struct Plan {
    key: String,
    title: String,
    origin: &'static str,
    site: Value,
    type_id: Option<String>,
}

async fn build_plan(state: &AppState) -> Vec<Plan> {
    let settings = get_settings(state).await;
    let selected_key = as_array(get(&settings, "homeSites"))
        .into_iter()
        .next()
        .map(|v| str_or(Some(&v)))
        .unwrap_or_default();
    if selected_key.is_empty() {
        return Vec::new();
    }
    let sites = get_sites(state).await.unwrap_or_default();
    let Some(site) = sites
        .into_iter()
        .filter(|s| crate::services::util::bool_or(s, "enabled", true))
        .find(|s| str_or(get(s, "key")) == selected_key)
    else {
        return Vec::new();
    };
    if !is_home_supported(&site) {
        return Vec::new();
    }
    vec![Plan {
        key: format!("{}::latest", str_or(get(&site, "key"))),
        title: format!("{} · 推荐更新", str_or(get(&site, "name"))),
        origin: "config",
        site,
        type_id: None,
    }]
}

fn base_section(plan: &Plan) -> Value {
    let mut m = obj();
    set_str(&mut m, "key", plan.key.clone());
    set_str(&mut m, "title", plan.title.clone());
    set_str(&mut m, "origin", plan.origin.to_string());
    set_str(&mut m, "siteKey", str_or(get(&plan.site, "key")));
    set_str(&mut m, "siteName", str_or(get(&plan.site, "name")));
    Value::Object(m)
}

fn with_error(base: &Value, msg: &str) -> Value {
    let mut m = base.as_object().cloned().unwrap_or_default();
    m.insert("items".into(), Value::Array(Vec::new()));
    set_str(&mut m, "error", msg.to_string());
    Value::Object(m)
}

fn with_items(base: &Value, items: Vec<Value>) -> Value {
    let mut m = base.as_object().cloned().unwrap_or_default();
    m.insert("items".into(), Value::Array(items));
    Value::Object(m)
}

async fn load_section(state: &AppState, plan: &Plan) -> Value {
    let base = base_section(plan);
    let outcome: Result<Vec<Value>, String> = if is_spider_site(&plan.site) {
        let loaded = if let Some(type_id) = &plan.type_id {
            spider::category_content(state, &plan.site, type_id, 1).await.map(|r| as_array(get(&r, "list")))
        } else {
            spider::home_content(state, &plan.site).await.map(|r| as_array(get(&r, "list")))
        };
        loaded.map(|list| list.into_iter().take(LIMIT.max(0) as usize).collect())
    } else {
        let api = str_or(get(&plan.site, "api"));
        let url = if let Some(type_id) = &plan.type_id {
            build_cms_browse_url(&api, "detail", &[type_id.clone()], 1)
        } else {
            build_cms_url(&api, &CmsQuery { ac: Some("detail".into()), pg: Some("1".into()), ..Default::default() })
        };
        async {
            let options = req_options(state, &plan.site, &url).await;
            let text = fetch_text(&url, options).await?;
            let payload = parse_loose_json(&text)?;
            if !is_cms_ok(&payload) {
                let msg = str_or(get(&payload, "msg"));
                return Err(format!("接口返回异常：{}", if msg.is_empty() { "code 非成功".into() } else { msg }));
            }
            let items: Vec<Value> = as_array(get(&payload, "list"))
                .into_iter()
                .take(LIMIT.max(0) as usize)
                .map(|item| cms_item_to_vod(&item, &plan.site))
                .collect();
            Ok(items)
        }
        .await
    };
    match outcome {
        Ok(items) if items.is_empty() => with_error(&base, "这一个内容位没有返回数据"),
        Ok(items) => with_items(&base, items),
        Err(e) => with_error(&base, &e),
    }
}

pub async fn list_home_sections(state: &AppState, force: bool) -> Result<Vec<Value>, String> {
    let plans = build_plan(state).await;
    if plans.is_empty() {
        let mut cache = state.home_cache.lock().await;
        *cache = None;
        return Ok(Vec::new());
    }
    let sig = plans.iter().map(|p| p.key.as_str()).collect::<Vec<_>>().join("|");

    if !force {
        let cache = state.home_cache.lock().await;
        if let Some((cached_sig, at, sections)) = &*cache {
            if cached_sig == &sig {
                let age = now_ms() - *at;
                let limit = if sections.iter().any(|s| get(s, "error").is_some()) { ERROR_TTL } else { TTL };
                if age < limit {
                    return Ok(sections.clone());
                }
            }
        }
    }

    let settings = get_settings(state).await;
    let concurrency = i64_or(&settings, "concurrency", 8).clamp(1, 32) as usize;
    let filled: Vec<Value> = pool(plans, concurrency, |plan, _| {
        let state = state.clone();
        async move { load_section(&state, &plan).await }
    })
    .await;
    let mut cache = state.home_cache.lock().await;
    *cache = Some((sig, now_ms(), filled.clone()));
    Ok(filled)
}
