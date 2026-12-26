//! 影视源汇总、排序、请求头合并与连通性测试（与 TS sites.ts 一致）。

use crate::services::cms::{self, CmsQuery};
use crate::services::config;
use crate::services::html::HtmlDoc;
use crate::services::http::{self, RequestOptions};
use crate::services::settings;
use crate::services::sources;
use crate::services::util::{
    as_array, bool_or, encode_uri_component, get, i64_or, jstr, merge_object, now_ms, obj, set_str,
};
use crate::services::AppState;
use regex::Regex;
use serde_json::{Map, Value};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

const NAME: &str = "sites";
static KW_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\{(wd|kw|key|keyword)\}").unwrap());

fn test_result(ok: bool, ms: i64, message: String, sample: Option<String>) -> Value {
    let mut m = obj();
    m.insert("ok".into(), Value::Bool(ok));
    m.insert("ms".into(), Value::from(ms));
    set_str(&mut m, "message", message);
    if let Some(v) = sample {
        set_str(&mut m, "sample", v);
    }
    Value::Object(m)
}

async fn read_overrides(state: &AppState) -> Map<String, Value> {
    let data = state.store.read(NAME, Value::Object(obj())).await;
    data.as_object().cloned().unwrap_or_else(obj)
}

async fn write_overrides(state: &AppState, map: &Map<String, Value>) -> Result<(), String> {
    state.store.write(NAME, Value::Object(map.clone())).await
}

async fn save_health(state: &AppState, key: &str, ms: i64) {
    let mut map = read_overrides(state).await;
    let existing = map.get(key).cloned().unwrap_or_else(|| Value::Object(obj()));
    let mut ov = obj();
    ov.insert("health".into(), Value::from(ms));
    map.insert(key.to_string(), merge_object(&existing, &Value::Object(ov)));
    let _ = write_overrides(state, &map).await;
}

fn locale_fold(input: &str) -> String {
    input
        .chars()
        .map(|c| {
            let c = if ('\u{FF01}'..='\u{FF5E}').contains(&c) {
                char::from_u32(c as u32 - 0xFEE0).unwrap_or(c)
            } else {
                c
            };
            c.to_lowercase().next().unwrap_or(c)
        })
        .collect()
}

fn cmp_locale(a: &str, b: &str) -> Ordering {
    locale_fold(a).cmp(&locale_fold(b)).then_with(|| a.cmp(b))
}

fn override_order(overrides: &Map<String, Value>, key: &str) -> f64 {
    overrides
        .get(key)
        .and_then(|v| get(v, "order"))
        .and_then(|v| v.as_f64())
        .unwrap_or(f64::MAX)
}

pub async fn get_sites(state: &AppState) -> Result<Vec<Value>, String> {
    let sources = sources::list_sources(state).await?;
    let overrides = read_overrides(state).await;
    let mut seen = HashSet::new();
    let mut out = Vec::new();

    for source in sources {
        if !bool_or(&source, "enabled", false) {
            continue;
        }
        let source_id = get(&source, "id").map(jstr).unwrap_or_default();
        let Some(parsed) = state.parsed_cache.lock().await.get(&source_id).cloned() else { continue };
        for site in as_array(get(&parsed, "sites")) {
            let key = get(&site, "key").map(jstr).unwrap_or_default();
            if !seen.insert(key.clone()) {
                continue;
            }
            let mut merged = site;
            if let Some(ov) = overrides.get(&key).and_then(|v| v.as_object()) {
                if let Some(v) = ov.get("enabled").filter(|v| !v.is_null()) {
                    if let Some(m) = merged.as_object_mut() {
                        m.insert("enabled".into(), v.clone());
                    }
                }
                if let Some(v) = ov.get("name").and_then(|v| v.as_str()).filter(|v| !v.is_empty()) {
                    if let Some(m) = merged.as_object_mut() {
                        set_str(m, "name", v.to_string());
                    }
                }
                if let Some(v) = ov.get("timeout").filter(|v| !v.is_null()) {
                    if let Some(m) = merged.as_object_mut() {
                        m.insert("timeout".into(), v.clone());
                    }
                }
                if let Some(h) = ov.get("header").and_then(|v| v.as_object()) {
                    let base = get(&merged, "header").cloned().unwrap_or_else(|| Value::Object(obj()));
                    let next = merge_object(&base, &Value::Object(h.clone()));
                    if let Some(m) = merged.as_object_mut() {
                        m.insert("header".into(), next);
                    }
                }
                if let Some(v) = ov.get("health").filter(|v| !v.is_null()) {
                    if let Some(m) = merged.as_object_mut() {
                        m.insert("health".into(), v.clone());
                    }
                }
            }
            out.push(merged);
        }
    }

    out.sort_by(|a, b| {
        let ka = get(a, "key").map(jstr).unwrap_or_default();
        let kb = get(b, "key").map(jstr).unwrap_or_default();
        let oa = override_order(&overrides, &ka);
        let ob = override_order(&overrides, &kb);
        if oa != ob {
            return oa.partial_cmp(&ob).unwrap_or(Ordering::Equal);
        }
        cmp_locale(&get(a, "name").map(jstr).unwrap_or_default(), &get(b, "name").map(jstr).unwrap_or_default())
    });
    Ok(out)
}

pub async fn get_site(state: &AppState, key: &str) -> Result<Option<Value>, String> {
    Ok(get_sites(state).await?.into_iter().find(|s| get(s, "key").map(jstr).unwrap_or_default() == key))
}

pub async fn set_site_enabled(state: &AppState, key: &str, enabled: bool) -> Result<(), String> {
    let mut map = read_overrides(state).await;
    let base = map.get(key).cloned().unwrap_or_else(|| Value::Object(obj()));
    let mut patch = obj();
    patch.insert("enabled".into(), Value::Bool(enabled));
    map.insert(key.to_string(), merge_object(&base, &Value::Object(patch)));
    write_overrides(state, &map).await

}

pub async fn set_sites_enabled(state: &AppState, keys: &[Value], enabled: bool) -> Result<(), String> {
    let mut map = read_overrides(state).await;
    for key in keys {
        let k = jstr(key);
        let base = map.get(&k).cloned().unwrap_or_else(|| Value::Object(obj()));
        let mut patch = obj();
        patch.insert("enabled".into(), Value::Bool(enabled));
        map.insert(k, merge_object(&base, &Value::Object(patch)));
    }
    write_overrides(state, &map).await

}

fn insert_header(map: &mut HashMap<String, String>, key: String, val: String) {
    // 与 HTTP 大小写不敏感头语义对齐，避免 User-Agent / user-agent 重复
    if let Some(existing) = map.keys().find(|k| k.eq_ignore_ascii_case(&key)).cloned() {
        map.remove(&existing);
    }
    map.insert(key, val);
}

pub async fn resolve_header(
    state: &AppState,
    site: &Value,
    url: &str,
) -> Result<HashMap<String, String>, String> {
    let sources = sources::list_sources(state).await?;
    let mut rules = Vec::new();
    for source in sources {
        if !bool_or(&source, "enabled", false) {
            continue;
        }
        let id = get(&source, "id").map(jstr).unwrap_or_default();
        let parsed = state.parsed_cache.lock().await.get(&id).cloned();
        if let Some(parsed) = parsed {
            if let Some(arr) = get(&parsed, "headers").and_then(|v| v.as_array()) {
                rules.extend(arr.iter().cloned());
            }
        }
    }
    let settings = settings::get_settings(state).await;
    let mut header = HashMap::new();
    insert_header(&mut header, "User-Agent".into(), get(&settings, "userAgent").map(jstr).unwrap_or_default());
    for (k, v) in http::match_header_rules(url, &rules) {
        insert_header(&mut header, k, v);
    }
    if let Some(h) = get(site, "header").and_then(|v| v.as_object()) {
        for (k, v) in h {
            insert_header(&mut header, k.clone(), jstr(v));
        }
    }
    Ok(header)
}

pub async fn test_site(state: &AppState, key: &str) -> Result<Value, String> {
    let Some(site) = get_site(state, key).await? else {
        return Ok(test_result(false, 0, "站点不存在".into(), None));
    };
    let unsupported = get(&site, "unsupported").map(jstr).unwrap_or_default();
    if !unsupported.is_empty() {
        return Ok(test_result(false, 0, unsupported, None));
    }
    let api = get(&site, "api").map(jstr).unwrap_or_default();
    if api.trim().is_empty() {
        return Ok(test_result(false, 0, "站点未配置接口地址".into(), None));
    }
    let settings = settings::get_settings(state).await;
    let timeout = get(&site, "timeout")
        .filter(|v| !v.is_null())
        .and_then(|v| v.as_f64())
        .unwrap_or_else(|| crate::services::util::num_or(&settings, "timeout", 20.0))
        .max(1.0) as u64;
    let start = now_ms();
    let elapsed = || (now_ms() - start).max(0);

    if config::is_spider_site(&site) {
        match crate::services::spider::test_site(state, &site).await {
            Ok(res) => {
                save_health(state, key, if bool_or(&res, "ok", false) { i64_or(&res, "ms", elapsed()) } else { -1 }).await;
                return Ok(res);
            }
            Err(e) => {
                save_health(state, key, -1).await;
                return Ok(test_result(false, elapsed(), e, None));
            }
        }
    }

    let site_type = config::site_type_num(&site);
    if matches!(site_type, Some(3) | Some(4)) {
        let url = cms::build_cms_url(&api, &CmsQuery {
            ac: Some("detail".into()),
            pg: Some("1".into()),
            ..Default::default()
        });
        let header = resolve_header(state, &site, &url).await?;
        let text = match http::fetch_text(&url, RequestOptions {
            header,
            timeout: Some(timeout),
            ..Default::default()
        }).await {
            Ok(t) => t,
            Err(e) => {
                save_health(state, key, -1).await;
                return Ok(test_result(false, elapsed(), e, None));
            }
        };
        let payload = match http::parse_loose_json(&text) {
            Ok(v) => v,
            Err(e) => {
                save_health(state, key, -1).await;
                return Ok(test_result(false, elapsed(), e, None));
            }
        };
        if !cms::is_cms_ok(&payload) {
            let msg = get(&payload, "msg").map(jstr).unwrap_or_default();
            let msg = if msg.is_empty() { "code 非成功".to_string() } else { msg };
            return Ok(test_result(false, elapsed(), format!("接口返回异常：{msg}"), None));
        }
        let list = as_array(get(&payload, "list"));
        let count = list.len();
        if count == 0 {
            return Ok(test_result(false, elapsed(), "接口连通但未返回数据".into(), None));
        }
        let sample = list.first().and_then(|x| get(x, "vod_name")).map(jstr).unwrap_or_default();
        let ms = elapsed();
        save_health(state, key, ms).await;
        return Ok(test_result(true, ms, format!("正常，返回 {count} 条"), Some(sample)));
    }

    if site_type == Some(1) {
        let (selector, template) = {
            let rules = get(&site, "rules");
            let selector = rules.and_then(|r| get(r, "list")).map(jstr).unwrap_or_default().trim().to_string();
            let template = rules
                .and_then(|r| get(r, "search"))
                .map(jstr)
                .filter(|v| !v.trim().is_empty())
                .unwrap_or_else(|| api.clone());
            (selector, template.trim().to_string())
        };
        let target = KW_RE.replace_all(&template, encode_uri_component("测试")).into_owned();
        if !http::is_http_url(&target) {
            return Ok(test_result(false, 0, "网页规则站需要一个 http(s) 地址，当前地址不可请求".into(), None));
        }
        let header = resolve_header(state, &site, &target).await?;
        let text = match http::fetch_text(&target, RequestOptions {
            header,
            timeout: Some(timeout),
            ..Default::default()
        }).await {
            Ok(t) => t,
            Err(e) => {
                save_health(state, key, -1).await;
                return Ok(test_result(false, elapsed(), e, None));
            }
        };
        let len = text.encode_utf16().count();
        if len < 50 {
            return Ok(test_result(false, elapsed(), "页面内容过短，可能被拦截".into(), None));
        }
        if !selector.is_empty() {
            let count = {
                let doc = HtmlDoc::parse(&text, &target);
                doc.select(&selector).len()
            };
            if count == 0 {
                return Ok(test_result(
                    false,
                    elapsed(),
                    format!("页面可访问，但列表选择器「{selector}」没有匹配到节点，规则可能已失效"),
                    None,
                ));
            }
            let ms = elapsed();
            save_health(state, key, ms).await;
            return Ok(test_result(true, ms, format!("正常，匹配到 {count} 个列表节点"), None));
        }
        let ms = elapsed();
        save_health(state, key, ms).await;
        return Ok(test_result(true, ms, format!("正常，页面 {len} 字节"), None));
    }

    let msg = if unsupported.is_empty() { "该类型暂不支持测试".to_string() } else { unsupported };
    Ok(test_result(false, 0, msg, None))
}
