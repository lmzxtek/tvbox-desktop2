//! 蜘蛛适配层：仅保留远程 T4 接口协议，不执行任何 JS 代码。
//! 与 src-main/services/spider.ts + src-main/services/spiders/t4.ts 语义对齐。

use crate::services::common::{cms_item_to_vod, parse_lines};
use crate::services::config::is_spider_site;
use crate::services::http::{fetch_json, RequestOptions};
use crate::services::settings::get_settings;
use crate::services::util::{as_array, get, i64_or, jstr, num_or, obj, set_str};
use crate::services::AppState;
use serde_json::Value;
use std::collections::HashMap;
use url::Url;

fn str_or(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(other) => jstr(other),
    }
}

/// 组装 T4 请求地址：设置 ac/t/pg/wd/ids（覆盖同名旧参数），
/// 并在接口未带 ext 时补上 site.ext。
fn build_t4_url(site: &Value, params: &[(&str, &str)]) -> Result<String, String> {
    let api = get(site, "api").map(jstr).unwrap_or_default();
    let mut u = Url::parse(&api).map_err(|_| format!("无效的 T4 接口地址：{api}"))?;
    let has_ext = u.query_pairs().any(|(k, _)| k == "ext");
    let mut existing: Vec<(String, String)> = u.query_pairs().into_owned().collect();
    existing.retain(|(k, _)| !params.iter().any(|(pk, _)| *pk == k.as_str()));
    u.set_query(None);
    {
        let mut q = u.query_pairs_mut();
        for (k, v) in params {
            if !v.is_empty() {
                q.append_pair(k, v);
            }
        }
        for (k, v) in &existing {
            q.append_pair(k, v);
        }
        let ext = get(site, "ext").map(jstr).unwrap_or_default();
        if !ext.is_empty() && !has_ext {
            q.append_pair("ext", &ext);
        }
    }
    Ok(u.to_string())
}

async fn options_for(state: &AppState, site: &Value) -> RequestOptions {
    let settings = get_settings(state).await;
    let timeout = i64_or(site, "timeout", i64_or(&settings, "timeout", 20)).max(1) as u64;
    let mut header: HashMap<String, String> = HashMap::new();
    if let Some(h) = get(site, "header").and_then(|v| v.as_object()) {
        for (k, v) in h {
            header.insert(k.clone(), jstr(v));
        }
    }
    if !header.keys().any(|k| k.eq_ignore_ascii_case("user-agent")) {
        let ua = get(&settings, "userAgent").map(jstr).unwrap_or_default();
        if !ua.is_empty() {
            header.insert("User-Agent".into(), ua);
        }
    }
    RequestOptions { header, timeout: Some(timeout), ..Default::default() }
}

fn ensure_t4(site: &Value) -> Result<(), String> {
    if !is_spider_site(site) {
        return Err(format!("不支持的蜘蛛站点类型：{}", get(site, "type").map(jstr).unwrap_or_default()));
    }
    Ok(())
}

/// 返回 {classes, list}
pub async fn home_content(state: &AppState, site: &Value) -> Result<Value, String> {
    ensure_t4(site)?;
    let url = build_t4_url(site, &[("ac", "list")])?;
    let options = options_for(state, site).await;
    let data = fetch_json(&url, options).await?;

    let mut classes = Vec::new();
    for c in as_array(get(&data, "class")) {
        let mut m = obj();
        set_str(&mut m, "id", str_or(get(&c, "type_id").or_else(|| get(&c, "id"))));
        set_str(&mut m, "name", str_or(get(&c, "type_name").or_else(|| get(&c, "name"))));
        let pid = str_or(get(&c, "type_pid"));
        set_str(&mut m, "pid", if pid.is_empty() { "0".into() } else { pid });
        classes.push(Value::Object(m));
    }
    let list: Vec<Value> = as_array(get(&data, "list"))
        .iter()
        .map(|item| cms_item_to_vod(item, site))
        .collect();

    let mut out = obj();
    out.insert("classes".into(), Value::Array(classes));
    out.insert("list".into(), Value::Array(list));
    Ok(Value::Object(out))
}

/// 返回 {page, pageCount, list}
pub async fn category_content(
    state: &AppState,
    site: &Value,
    type_id: &str,
    page: i64,
) -> Result<Value, String> {
    ensure_t4(site)?;
    let pg = page.to_string();
    let url = build_t4_url(site, &[("ac", "detail"), ("t", type_id), ("pg", &pg)])?;
    let options = options_for(state, site).await;
    let data = fetch_json(&url, options).await?;
    let list: Vec<Value> = as_array(get(&data, "list"))
        .iter()
        .map(|item| cms_item_to_vod(item, site))
        .collect();
    let reported = num_or(&data, "pagecount", 0.0);
    let page_count = if reported > 0.0 {
        reported as i64
    } else if !list.is_empty() {
        page + 1
    } else {
        page
    };
    let mut out = obj();
    out.insert("page".into(), Value::from(page));
    out.insert("pageCount".into(), Value::from(page_count));
    out.insert("list".into(), Value::Array(list));
    Ok(Value::Object(out))
}

pub async fn search_content(
    state: &AppState,
    site: &Value,
    wd: &str,
    limit: i64,
) -> Result<Vec<Value>, String> {
    ensure_t4(site)?;
    let url = build_t4_url(site, &[("wd", wd), ("pg", "1")])?;
    let options = options_for(state, site).await;
    let data = fetch_json(&url, options).await?;
    let list: Vec<Value> = as_array(get(&data, "list"))
        .iter()
        .take(limit.max(0) as usize)
        .map(|item| cms_item_to_vod(item, site))
        .collect();
    Ok(list)
}

pub async fn detail_content(state: &AppState, site: &Value, vod_id: &str) -> Result<Value, String> {
    ensure_t4(site)?;
    let url = build_t4_url(site, &[("ac", "detail"), ("ids", vod_id)])?;
    let options = options_for(state, site).await;
    let data = fetch_json(&url, options).await?;
    let raw = match get(&data, "list") {
        Some(Value::Array(arr)) => arr.first().cloned(),
        _ => Some(data.clone()),
    };
    let Some(raw) = raw.filter(|v| v.is_object()) else {
        return Err("T4 详情接口未返回影片信息".into());
    };
    let mut base = cms_item_to_vod(&raw, site).as_object().cloned().unwrap_or_default();
    set_str(
        &mut base,
        "vod_content",
        str_or(get(&raw, "vod_content")),
    );
    let lines = parse_lines(
        &str_or(get(&raw, "vod_play_from")),
        &str_or(get(&raw, "vod_play_url")),
        &str_or(get(&raw, "vod_play_note")),
    );
    base.insert("lines".into(), Value::Array(lines));
    Ok(Value::Object(base))
}

/// 返回 TestResult: {ok, ms, message, sample?}
pub async fn test_site(state: &AppState, site: &Value) -> Result<Value, String> {
    let start = crate::services::util::now_ms();
    match home_content(state, site).await {
        Ok(home) => {
            let ms = crate::services::util::now_ms() - start;
            let list = as_array(get(&home, "list"));
            let classes = as_array(get(&home, "classes"));
            let host = get(site, "api")
                .and_then(|v| v.as_str())
                .and_then(|u| Url::parse(u).ok())
                .and_then(|u| u.host_str().map(|h| h.to_string()))
                .unwrap_or_default();
            let mut out = obj();
            if list.is_empty() && classes.is_empty() {
                out.insert("ok".into(), Value::Bool(false));
                out.insert("ms".into(), Value::from(ms));
                set_str(&mut out, "message", format!("页面可访问({host})，但未解析出片单或分类"));
            } else {
                out.insert("ok".into(), Value::Bool(true));
                out.insert("ms".into(), Value::from(ms));
                set_str(&mut out, "message", format!("正常({host}) · {} 条片单 / {} 个分类", list.len(), classes.len()));
                if let Some(sample) = list.first().and_then(|v| get(v, "vod_name")).map(jstr).filter(|x| !x.is_empty()) {
                    set_str(&mut out, "sample", sample);
                }
            }
            Ok(Value::Object(out))
        }
        Err(e) => {
            let mut out = obj();
            out.insert("ok".into(), Value::Bool(false));
            out.insert("ms".into(), Value::from(crate::services::util::now_ms() - start));
            set_str(&mut out, "message", e);
            Ok(Value::Object(out))
        }
    }
}
