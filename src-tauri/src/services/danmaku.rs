//! 弹幕服务（纯 Rust 移植自 src-main/services/danmaku.ts）。
//! 支持腾讯 / B站 / 爱奇艺 / 优酷 / 自定义弹弹play v2 API，以及 XML/JSON/本地文件弹幕。

use crate::services::http::{self, RequestOptions};
use crate::services::settings::get_settings;
use crate::services::util::{
    collapse_ws, decode_xml_entities, get, jstr, now_ms, obj, pool, set_str, strip_html_tags,
};
use crate::services::AppState;
use base64::Engine;
use flate2::read::{GzDecoder, ZlibDecoder};
use futures_util::future::join_all;
use md5::{Digest, Md5};
use percent_encoding::{utf8_percent_encode, AsciiSet, CONTROLS};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::future::Future;
use std::io::Read;
use std::pin::Pin;
use std::sync::LazyLock;
use std::time::Duration;

const REQ_TIMEOUT: u64 = 10;

/// 与 JS encodeURIComponent 一致的转义集合（保留 A-Z a-z 0-9 - _ . ! ~ * ' ( )）。
const JS_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'"')
    .add(b'#')
    .add(b'%')
    .add(b'<')
    .add(b'>')
    .add(b'?')
    .add(b'`')
    .add(b'{')
    .add(b'}');

fn enc(s: &str) -> String {
    utf8_percent_encode(s, JS_ENCODE_SET).to_string()
}

fn source_label(source: &str) -> String {
    match source {
        "dandan" => "自定义弹幕源".to_string(),
        "tencent" => "腾讯视频".to_string(),
        "bilibili" => "哔哩哔哩".to_string(),
        "iqiyi" => "爱奇艺".to_string(),
        "youku" => "优酷".to_string(),
        other => other.to_string(),
    }
}

fn js_number(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        0.0
    } else {
        t.parse::<f64>().unwrap_or(f64::NAN)
    }
}

fn num_str(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        _ => v.to_string(),
    }
}

/* ---------- 通用解析与工具 ---------- */

fn clean_title(raw: &str) -> String {
    static BRACKET: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"[【\[（(][^】\]）)]*[】\]）)]").unwrap());
    static TAGS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
            r"(?i)(?-u:\b)(4K|2160P|1080P|720P|HDR|DV|HQ|高码|原画|国语|粤语|双语|中字|完结|全\d+集)(?-u:\b)",
        )
        .unwrap()
    });
    static UPDATE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"更新至?\d+[集话期]?").unwrap());
    static YEAR: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?-u:\b)(19|20)\d{2}(?-u:\b)$").unwrap());
    let s = BRACKET.replace_all(raw, " ");
    let s = TAGS.replace_all(&s, " ");
    let s = UPDATE.replace_all(&s, " ");
    let s = YEAR.replace_all(&s, "");
    collapse_ws(&s)
}

fn normalize_title(s: &str) -> String {
    clean_title(s)
        .to_lowercase()
        .chars()
        .filter(|c| !(c.is_whitespace()
            || matches!(c,
                '·' | '•' | ':' | '：' | '-' | '_' | '—'
                | '《' | '》' | '"' | '\'' | '.' | ',' | '!' | '?' | '！' | '？')))
        .collect()
}

fn score_title_match(query: &str, candidate: &str) -> i64 {
    let q = normalize_title(query);
    let c = normalize_title(candidate);
    if q.is_empty() || c.is_empty() {
        return 0;
    }
    if q == c {
        return 100;
    }
    let ql = q.chars().count();
    let cl = c.chars().count();
    if c.starts_with(&q) {
        return 85 - (cl - ql).min(20) as i64;
    }
    if q.starts_with(&c) {
        return 75 - (ql - cl).min(20) as i64;
    }
    if c.contains(&q) {
        return 65 - (cl - ql).min(20) as i64;
    }
    if q.contains(&c) && cl >= 2 {
        return 55;
    }
    0
}

fn extract_episode_number(ep_name: Option<&str>, ep_index: Option<i64>) -> i64 {
    static PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        vec![
            Regex::new(r"(?i)第\s*0*(\d{1,4})\s*[集话期回]").unwrap(),
            Regex::new(r"(?i)S\d{1,2}E0*(\d{1,4})").unwrap(),
            Regex::new(r"(?i)(?:EP|E)\s*0*(\d{1,4})(?-u:\b)").unwrap(),
            Regex::new(r"(?i)(?-u:\b)0*(\d{1,4})\s*[集话期](?-u:\b)").unwrap(),
            Regex::new(
                r"(?i)(?:^|[^\d])0*(\d{1,4})(?:\s*\.(?:mp4|mkv|ts|avi|flv))?$",
            )
            .unwrap(),
        ]
    });
    if let Some(text) = ep_name.map(str::trim).filter(|t| !t.is_empty()) {
        for re in PATTERNS.iter() {
            if let Some(caps) = re.captures(text) {
                if let Ok(n) = caps[1].parse::<i64>() {
                    if n > 0 && n < 5000 {
                        return n;
                    }
                }
            }
        }
    }
    match ep_index {
        Some(i) if i >= 0 => i + 1,
        _ => 1,
    }
}

fn hex_from_number(n: f64) -> String {
    let bits = (n as i64) & 0xffffff;
    format!("#{:06x}", bits)
}

fn to_hex_color_str(val: &str) -> String {
    static HEX6: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{6}$").unwrap());
    let s = val.trim();
    if s.is_empty() {
        return "#ffffff".to_string();
    }
    if HEX6.is_match(s) {
        return if s.starts_with('#') {
            s.to_lowercase()
        } else {
            format!("#{}", s.to_lowercase())
        };
    }
    let n = js_number(s);
    if n.is_finite() && n > 0.0 {
        return hex_from_number(n);
    }
    "#ffffff".to_string()
}

fn to_hex_color(val: &Value) -> String {
    match val {
        Value::String(_) => to_hex_color_str(&num_str(val)),
        Value::Number(n) => match n.as_f64() {
            Some(x) if x.is_finite() && x > 0.0 => hex_from_number(x),
            _ => "#ffffff".to_string(),
        },
        _ => "#ffffff".to_string(),
    }
}

fn map_bili_mode(raw: f64) -> i64 {
    if raw == 5.0 {
        1
    } else if raw == 4.0 {
        2
    } else {
        0
    }
}

fn danmaku_item(text: String, time: f64, mode: i64, color: String) -> Value {
    let mut m = obj();
    set_str(&mut m, "text", text);
    m.insert("time".into(), json!(time));
    m.insert("mode".into(), json!(mode));
    set_str(&mut m, "color", color);
    Value::Object(m)
}

fn finalize_danmaku(mut items: Vec<Value>) -> Vec<Value> {
    items.retain(|d| {
        let text = get(d, "text").map(jstr).unwrap_or_default();
        let time = get(d, "time").and_then(|v| v.as_f64()).unwrap_or(f64::NAN);
        !text.is_empty() && time.is_finite() && time >= 0.0
    });
    items.sort_by(|a, b| {
        let ta = get(a, "time").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let tb = get(b, "time").and_then(|v| v.as_f64()).unwrap_or(0.0);
        ta.partial_cmp(&tb).unwrap_or(std::cmp::Ordering::Equal)
    });
    items
}

fn episode_option(id: &str, title: &str, source: &str) -> Value {
    let mut m = obj();
    set_str(&mut m, "id", id.to_string());
    set_str(&mut m, "title", title.to_string());
    set_str(&mut m, "source", source.to_string());
    Value::Object(m)
}

fn anime_option(
    id: &str,
    title: &str,
    type_desc: Option<&str>,
    source: &str,
    episodes: Vec<Value>,
) -> Value {
    let mut m = obj();
    set_str(&mut m, "id", id.to_string());
    set_str(&mut m, "title", title.to_string());
    if let Some(t) = type_desc.filter(|s| !s.is_empty()) {
        set_str(&mut m, "type", t.to_string());
    }
    set_str(&mut m, "source", source.to_string());
    m.insert("episodes".into(), Value::Array(episodes));
    Value::Object(m)
}

fn parse_xml_danmaku(xml: &str) -> Vec<Value> {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?s)<d\s+p="([^"]+)">(.*?)</d>"#).unwrap());
    let mut out = Vec::new();
    for caps in RE.captures_iter(xml) {
        let parts: Vec<&str> = caps[1].split(',').collect();
        let time = js_number(parts.first().copied().unwrap_or(""));
        let mode = map_bili_mode(js_number(parts.get(1).copied().unwrap_or("")));
        let color = to_hex_color_str(parts.get(3).copied().unwrap_or(""));
        let text = decode_xml_entities(&caps[2]).trim().to_string();
        if !text.is_empty() && time.is_finite() {
            out.push(danmaku_item(text, time, mode, color));
        }
    }
    finalize_danmaku(out)
}

fn parse_json_danmaku(raw: &Value) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(arr) = raw.as_array() {
        for item in arr {
            let Some(r) = item.as_object() else { continue };
            let text_v = r
                .get("text")
                .or_else(|| r.get("m"))
                .or_else(|| r.get("content"))
                .map(num_str)
                .unwrap_or_default();
            let text = text_v.trim().to_string();
            let time_v = r
                .get("time")
                .or_else(|| r.get("t"))
                .map(num_str)
                .unwrap_or_else(|| "0".to_string());
            let time = js_number(&time_v);
            let mode_v = r.get("mode").map(num_str).unwrap_or_default();
            let mode_raw = js_number(&mode_v);
            let mode = if mode_raw == 1.0 {
                1
            } else if mode_raw == 2.0 {
                2
            } else {
                0
            };
            let color = r.get("color").map(to_hex_color).unwrap_or_else(|| "#ffffff".into());
            if !text.is_empty() && time.is_finite() {
                out.push(danmaku_item(text, time, mode, color));
            }
        }
        return finalize_danmaku(out);
    }
    if let Some(comments) = get(raw, "comments").and_then(|v| v.as_array()) {
        for c in comments {
            let Some(r) = c.as_object() else { continue };
            let text_v = r
                .get("m")
                .or_else(|| r.get("text"))
                .map(num_str)
                .unwrap_or_default();
            let text = text_v.trim().to_string();
            let p = r.get("p").map(num_str).unwrap_or_default();
            let parts: Vec<&str> = p.split(',').collect();
            let time = js_number(parts.first().copied().unwrap_or(""));
            let mode = map_bili_mode(js_number(parts.get(1).copied().unwrap_or("")));
            let color = to_hex_color_str(parts.get(2).copied().unwrap_or(""));
            if !text.is_empty() && time.is_finite() {
                out.push(danmaku_item(text, time, mode, color));
            }
        }
        return finalize_danmaku(out);
    }
    Vec::new()
}

fn parse_danmaku_payload(raw_text: &str) -> Vec<Value> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.starts_with('<') {
        return parse_xml_danmaku(trimmed);
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(v) => parse_json_danmaku(&v),
        Err(_) => parse_xml_danmaku(trimmed),
    }
}

fn pick_episode_by_number(episodes: &[Value], target_ep: i64) -> Option<Value> {
    if episodes.is_empty() {
        return None;
    }
    for ep in episodes {
        let title = get(ep, "title").map(jstr).unwrap_or_default();
        if extract_episode_number(Some(&title), Some(-1)) == target_ep {
            return Some(ep.clone());
        }
    }
    if target_ep >= 1 && (target_ep as usize) <= episodes.len() {
        return Some(episodes[(target_ep - 1) as usize].clone());
    }
    Some(episodes[0].clone())
}

/* ---------- 网络小工具 ---------- */

fn options(headers: &[(&str, &str)]) -> RequestOptions {
    let mut opts = RequestOptions {
        timeout: Some(REQ_TIMEOUT),
        ..RequestOptions::default()
    };
    for (k, v) in headers {
        opts.header.insert((*k).to_string(), (*v).to_string());
    }
    opts
}

async fn fetch_json(
    url: &str,
    headers: &[(&str, &str)],
    method: Option<&str>,
    body: Option<String>,
) -> Result<Value, String> {
    let mut opts = options(headers);
    opts.method = method.map(str::to_string);
    opts.body = body;
    http::fetch_json(url, opts).await
}

async fn fetch_text(url: &str, headers: &[(&str, &str)]) -> Result<String, String> {
    http::fetch_text(url, options(headers)).await
}

async fn get_api_base(state: &AppState) -> String {
    let settings = get_settings(state).await;
    normalize_api_base(
        &get(&settings, "danmaku")
            .and_then(|d| get(d, "apiBase"))
            .map(jstr)
            .unwrap_or_default(),
    )
}

fn normalize_api_base(raw: &str) -> String {
    raw.trim().trim_end_matches('/').to_string()
}

fn md5_hex(s: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(s.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn input_str(input: &Map<String, Value>, key: &str) -> String {
    input.get(key).map(jstr).unwrap_or_default()
}

fn input_opt_str(input: &Map<String, Value>, key: &str) -> Option<String> {
    input.get(key).map(jstr)
}

fn input_i64(input: &Map<String, Value>, key: &str) -> Option<i64> {
    input.get(key).and_then(|v| match v {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    })
}

fn load_result(
    ok: bool,
    source: &str,
    meta: &Map<String, Value>,
    include_ids: bool,
    items: Vec<Value>,
    error: Option<&str>,
) -> Value {
    let mut m = obj();
    m.insert("ok".into(), Value::Bool(ok));
    set_str(&mut m, "source", source.to_string());
    for k in ["title", "episodeTitle"] {
        if let Some(v) = meta.get(k) {
            m.insert(k.into(), v.clone());
        }
    }
    if include_ids {
        for k in ["animeId", "episodeId"] {
            if let Some(v) = meta.get(k) {
                m.insert(k.into(), v.clone());
            }
        }
    }
    m.insert("items".into(), Value::Array(items));
    if let Some(e) = error {
        set_str(&mut m, "error", e.to_string());
    }
    Value::Object(m)
}

/* ---------- 1. 腾讯视频直连 ---------- */

#[derive(Clone)]
struct TencentTab {
    begin: Option<f64>,
    end: Option<f64>,
    page_context: String,
}

async fn tencent_get_page(cid: &str, page_context: &str) -> Result<(Vec<TencentTab>, Vec<Value>), String> {
    let body = json!({
        "page_params": {
            "req_from": "web_vsite",
            "page_id": "vsite_episode_list",
            "page_type": "detail_operation",
            "id_type": "1",
            "page_size": "",
            "cid": cid,
            "vid": "",
            "lid": "",
            "page_num": "",
            "page_context": page_context,
            "detail_page_type": "1"
        },
        "has_cache": 1
    });
    let headers = [
        ("Content-Type", "application/json"),
        ("Origin", "https://v.qq.com"),
        ("Referer", &format!("https://v.qq.com/x/cover/{cid}.html")),
    ];
    let res = fetch_json(
        "https://pbaccess.video.qq.com/trpc.universal_backend_service.page_server_rpc.PageServer/GetPageData?video_appid=3000010&vplatform=2",
        &headers,
        Some("POST"),
        Some(body.to_string()),
    )
    .await?;
    let mod_data = get(&res, "data")
        .and_then(|d| get(d, "module_list_datas"))
        .and_then(|v| v.as_array())
        .and_then(|a| a.first())
        .and_then(|d| get(d, "module_datas"))
        .and_then(|v| v.as_array())
        .and_then(|a| a.first());

    let mut tabs = Vec::new();
    if let Some(mod_data) = mod_data {
        if let Some(tabs_raw) = get(mod_data, "module_params").and_then(|p| get(p, "tabs")).and_then(|t| t.as_str()) {
            if let Ok(parsed) = serde_json::from_str::<Value>(tabs_raw) {
                if let Some(arr) = parsed.as_array() {
                    for t in arr {
                        tabs.push(TencentTab {
                            begin: get(t, "begin").and_then(|v| v.as_f64()),
                            end: get(t, "end").and_then(|v| v.as_f64()),
                            page_context: get(t, "page_context").map(jstr).unwrap_or_default(),
                        });
                    }
                }
            }
        }
    }

    let raw_list = mod_data
        .and_then(|m| get(m, "item_data_lists"))
        .and_then(|d| get(d, "item_datas"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut episodes = Vec::new();
    for item in raw_list {
        let Some(p) = get(&item, "item_params") else { continue };
        let vid = get(p, "vid").map(jstr).unwrap_or_default().trim().to_string();
        if vid.is_empty() {
            continue;
        }
        if get(p, "is_trailer").map(jstr).unwrap_or_default() == "1" {
            continue;
        }
        let title = get(p, "title")
            .or_else(|| get(p, "c_title"))
            .or_else(|| get(p, "union_title"))
            .map(jstr)
            .unwrap_or_else(|| vid.clone())
            .trim()
            .to_string();
        let title = if title.chars().all(|c| c.is_ascii_digit()) && !title.is_empty() {
            format!("第{title}集")
        } else {
            title
        };
        episodes.push(episode_option(&vid, &title, "tencent"));
    }
    Ok((tabs, episodes))
}

async fn tencent_search(keyword: &str, target_ep: Option<i64>) -> Result<Vec<Value>, String> {
    let body = json!({
        "version": "25042201",
        "clientType": 1,
        "filterValue": "",
        "uuid": "00000000-0000-0000-0000-000000000000",
        "retry": 0,
        "query": keyword,
        "pagenum": 0,
        "isPrefetch": true,
        "pagesize": 10,
        "queryFrom": 0,
        "searchDatakey": "",
        "transInfo": "",
        "isneedQc": true,
        "preQid": "",
        "adClientInfo": "",
        "extraInfo": { "isNewMarkLabel": "1", "multi_terminal_pc": "1", "themeType": "1" }
    });
    let headers = [
        ("Content-Type", "application/json"),
        ("Origin", "https://v.qq.com"),
        ("Referer", "https://v.qq.com/"),
    ];
    let res = fetch_json(
        "https://pbaccess.video.qq.com/trpc.videosearch.mobile_search.MultiTerminalSearch/MbSearch?vplatform=2",
        &headers,
        Some("POST"),
        Some(body.to_string()),
    )
    .await?;
    let items = get(&res, "data")
        .and_then(|d| get(d, "normalList"))
        .and_then(|d| get(d, "itemList"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut candidates: Vec<(String, String, String)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for it in items {
        let doc = get(&it, "doc");
        let vi = get(&it, "videoInfo");
        let cid = doc.and_then(|d| get(d, "id")).map(jstr).unwrap_or_default().trim().to_string();
        let title = strip_html_tags(&vi.and_then(|v| get(v, "title")).map(jstr).unwrap_or_default());
        let year = vi
            .and_then(|v| get(v, "year"))
            .map(jstr)
            .unwrap_or_default()
            .trim()
            .to_string();
        if cid.is_empty() || title.is_empty() || !seen.insert(cid.clone()) {
            continue;
        }
        if year.is_empty() || year == "0" {
            continue;
        }
        candidates.push((cid, title, year));
        if candidates.len() >= 3 {
            break;
        }
    }

    let mut out = Vec::new();
    for (cid, title, year) in candidates {
        let first = match tencent_get_page(&cid, "").await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let (mut tabs, mut episodes) = first;
        if tabs.len() > 1 {
            if let Some(ep) = target_ep.filter(|n| *n > 0) {
                let hit = tabs.iter().find(|t| match (t.begin, t.end) {
                    (Some(b), Some(e)) => ep as f64 >= b && ep as f64 <= e,
                    _ => false,
                });
                if let Some(ctx) = hit.map(|t| t.page_context.as_str()).filter(|s| !s.is_empty()) {
                    let cid_owned = cid.clone();
                    if let Ok(page) = tencent_get_page(&cid_owned, ctx).await {
                        if !page.1.is_empty() {
                            episodes = page.1;
                        }
                    }
                }
            } else {
                let extra: Vec<TencentTab> = tabs
                    .drain(1..)
                    .take(7)
                    .filter(|t| !t.page_context.is_empty())
                    .collect();
                let cid_arc = std::sync::Arc::new(cid.clone());
                let pages = pool(extra, 4, |t, _| {
                    let cid = cid_arc.clone();
                    async move { tencent_get_page(&cid, &t.page_context).await }
                })
                .await;
                let mut seen_ep = std::collections::HashSet::new();
                let mut merged = Vec::new();
                for e in episodes.into_iter().chain(pages.into_iter().filter_map(|p| p.ok()).flat_map(|p| p.1)) {
                    let id = get(&e, "id").map(jstr).unwrap_or_default();
                    if seen_ep.insert(id) {
                        merged.push(e);
                    }
                }
                episodes = merged;
            }
        }
        if !episodes.is_empty() {
            out.push(anime_option(&cid, &title, Some(&format!("腾讯 · {year}")), "tencent", episodes));
        }
    }
    Ok(out)
}

async fn tencent_fetch_danmaku(vid: &str) -> Vec<Value> {
    let enc_vid = enc(vid);
    let base = match fetch_json(
        &format!("https://dm.video.qq.com/barrage/base/{enc_vid}"),
        &[("Referer", "https://v.qq.com/")],
        None,
        None,
    )
    .await
    {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    let seg_names: Vec<String> = get(&base, "segment_index")
        .and_then(|v| v.as_object())
        .map(|m| {
            m.values()
                .filter_map(|s| get(s, "segment_name").and_then(|x| x.as_str()))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if seg_names.is_empty() {
        return Vec::new();
    }
    let enc_vid = std::sync::Arc::new(enc_vid);
    let chunks = pool(seg_names, 6, |name, _| {
        let enc_vid = enc_vid.clone();
        async move {
            let url = format!(
                "https://dm.video.qq.com/barrage/segment/{}/{}",
                enc_vid,
                enc(&name)
            );
            let seg = match fetch_json(&url, &[("Referer", "https://v.qq.com/")], None, None).await {
                Ok(v) => v,
                Err(_) => return Vec::new(),
            };
            let mut items = Vec::new();
            let list = get(&seg, "barrage_list").and_then(|v| v.as_array()).cloned().unwrap_or_default();
            for d in list {
                let text = get(&d, "content").map(jstr).unwrap_or_default().trim().to_string();
                let ms = js_number(&get(&d, "time_offset").map(jstr).unwrap_or_default());
                if text.is_empty() || !ms.is_finite() {
                    continue;
                }
                let mut color = "#ffffff".to_string();
                if let Some(style) = get(&d, "content_style").and_then(|v| v.as_str()) {
                    if let Ok(st) = serde_json::from_str::<Value>(style) {
                        if let Some(c) = get(&st, "color") {
                            color = to_hex_color(c);
                        }
                    }
                }
                items.push(danmaku_item(text, ms / 1000.0, 0, color));
            }
            items
        }
    })
    .await;
    finalize_danmaku(chunks.into_iter().flatten().collect())
}

/* ---------- 2. 哔哩哔哩直连 ---------- */

async fn bilibili_search(keyword: &str) -> Result<Vec<Value>, String> {
    let types = ["media_bangumi", "media_ft"];
    let searches = pool(types.to_vec(), 2, |t, _| {
        let kw = keyword.to_string();
        async move {
            let url = format!(
                "https://api.bilibili.com/x/web-interface/search/type?search_type={t}&keyword={}",
                enc(&kw)
            );
            fetch_json(
                &url,
                &[("Referer", "https://www.bilibili.com/"), ("Cookie", "buvid3=infoc")],
                None,
                None,
            )
            .await
            .unwrap_or(Value::Null)
        }
    })
    .await;
    let mut seen = std::collections::HashSet::new();
    let mut picked: Vec<(i64, String, String)> = Vec::new();
    for s in searches {
        let raw = get(&s, "data")
            .and_then(|d| get(d, "result"))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        for item in raw {
            let season_id = get(&item, "season_id").and_then(|v| v.as_i64()).unwrap_or(0);
            if season_id == 0 || !seen.insert(season_id) {
                continue;
            }
            let title = strip_html_tags(&get(&item, "title").map(jstr).unwrap_or_default());
            let type_name = get(&item, "season_type_name")
                .map(jstr)
                .unwrap_or_default()
                .trim()
                .to_string();
            picked.push((
                season_id,
                title,
                if type_name.is_empty() { "番剧".to_string() } else { type_name },
            ));
            if picked.len() >= 3 {
                break;
            }
        }
        if picked.len() >= 3 {
            break;
        }
    }

    let mut out = Vec::new();
    for (season_id, title, type_name) in picked {
        let url = format!("https://api.bilibili.com/pgc/view/web/season?season_id={season_id}");
        let season = match fetch_json(&url, &[("Referer", "https://www.bilibili.com/")], None, None).await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let eps = get(&season, "result")
            .and_then(|r| get(r, "episodes"))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let episodes: Vec<Value> = eps
            .iter()
            .filter(|e| get(e, "cid").is_some() && get(e, "cid") != Some(&Value::Null))
            .map(|e| {
                let cid = get(e, "cid").map(jstr).unwrap_or_default();
                let t = get(e, "title").map(jstr).unwrap_or_default().trim().to_string();
                let long_title = get(e, "long_title").map(jstr).unwrap_or_default();
                let label = if !t.is_empty() && t.chars().all(|c| c.is_ascii_digit()) {
                    if long_title.is_empty() {
                        format!("第{t}集")
                    } else {
                        format!("第{t}集 {long_title}")
                    }
                } else if !t.is_empty() {
                    t
                } else if !long_title.is_empty() {
                    long_title
                } else {
                    cid.clone()
                };
                episode_option(&cid, &label, "bilibili")
            })
            .collect();
        if !episodes.is_empty() {
            out.push(anime_option(
                &season_id.to_string(),
                &title,
                Some(&format!("B站 · {type_name}")),
                "bilibili",
                episodes,
            ));
        }
    }
    Ok(out)
}

async fn bilibili_fetch_danmaku(cid: &str) -> Result<Vec<Value>, String> {
    let url = format!("https://comment.bilibili.com/{}.xml", enc(cid));
    let text = fetch_text(&url, &[("Referer", "https://www.bilibili.com/")])
        .await
        .map_err(|e| format!("B站弹幕 {e}"))?;
    Ok(parse_xml_danmaku(&text))
}

/* ---------- 3. 爱奇艺直连 ---------- */

fn iqiyi_episode_from_value(e: &Value, use_short_title: bool) -> Option<Value> {
    let tvid = get(e, "tvId").map(jstr).unwrap_or_default().trim().to_string();
    if tvid.is_empty() {
        return None;
    }
    let order = get(e, "order").map(jstr).unwrap_or_default().trim().to_string();
    let title_source = if use_short_title {
        get(e, "shortTitle")
            .or_else(|| get(e, "name"))
    } else {
        get(e, "itemTitle")
    }
    .map(jstr)
    .unwrap_or_default()
    .trim()
    .to_string();
    let title = if !order.is_empty() && order != "0" {
        format!("第{order}集")
    } else if !title_source.is_empty() {
        title_source
    } else {
        tvid.clone()
    };
    Some(episode_option(&tvid, &title, "iqiyi"))
}

async fn iqiyi_search(keyword: &str, target_ep: Option<i64>) -> Result<Vec<Value>, String> {
    let url = format!(
        "https://search.video.iqiyi.com/o?if=html5&key={}&pageNum=1&pageSize=6",
        enc(keyword)
    );
    let res = fetch_json(&url, &[("Referer", "https://www.iqiyi.com/")], None, None).await?;
    let docs = get(&res, "data")
        .and_then(|d| get(d, "docinfos"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for d in docs {
        let Some(info) = get(&d, "albumDocInfo") else { continue };
        let aid = get(info, "albumId").map(jstr).unwrap_or_default().trim().to_string();
        let title = strip_html_tags(&get(info, "albumTitle").map(jstr).unwrap_or_default());
        if aid.is_empty() || title.is_empty() || !seen.insert(aid.clone()) {
            continue;
        }
        let mut episodes: Vec<Value> = Vec::new();
        let page = match target_ep.filter(|n| *n > 100) {
            Some(n) => (n + 99) / 100,
            None => 1,
        };
        let ep_url = format!(
            "https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid={}&page={page}&size=100",
            enc(&aid)
        );
        if let Ok(ep_res) = fetch_json(&ep_url, &[("Referer", "https://www.iqiyi.com/")], None, None).await {
            let list = get(&ep_res, "data")
                .and_then(|d| get(d, "epsodelist"))
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            episodes = list.iter().filter_map(|e| iqiyi_episode_from_value(e, true)).collect();
        }
        if episodes.is_empty() {
            if let Some(videos) = get(info, "videoinfos").and_then(|v| v.as_array()) {
                episodes = videos.iter().filter_map(|e| iqiyi_episode_from_value(e, false)).collect();
            }
        }
        if !episodes.is_empty() {
            let year: String = get(info, "releaseDate")
                .map(jstr)
                .unwrap_or_default()
                .chars()
                .take(4)
                .collect();
            let type_desc = if year.is_empty() {
                "爱奇艺".to_string()
            } else {
                format!("爱奇艺 · {year}")
            };
            out.push(anime_option(&aid, &title, Some(&type_desc), "iqiyi", episodes));
        }
        if out.len() >= 3 {
            break;
        }
    }
    Ok(out)
}

fn parse_iqiyi_bullet_xml(xml: &str) -> Vec<Value> {
    static BLOCK: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?s)<bulletInfo>(.*?)</bulletInfo>").unwrap());
    static CONTENT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?s)<content>(.*?)</content>").unwrap());
    static SHOW_TIME: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"<showTime>(\d+(?:\.\d+)?)</showTime>").unwrap());
    static COLOR: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"<color>([0-9a-fA-F]{6})</color>").unwrap());
    let mut out = Vec::new();
    for caps in BLOCK.captures_iter(xml) {
        let block = &caps[1];
        let Some(content) = CONTENT.captures(block).map(|c| c[1].to_string()) else { continue };
        let Some(show_time) = SHOW_TIME.captures(block).map(|c| c[1].to_string()) else { continue };
        let color = COLOR
            .captures(block)
            .map(|c| format!("#{}", &c[1]))
            .unwrap_or_else(|| "#ffffff".to_string());
        let text = decode_xml_entities(&content).trim().to_string();
        let time = js_number(&show_time);
        if !text.is_empty() && time.is_finite() {
            out.push(danmaku_item(text, time, 0, color));
        }
    }
    out
}

async fn iqiyi_fetch_part(id: &str, s1: &str, s2: &str, part: i64) -> Vec<Value> {
    let url = format!("https://cmts.iqiyi.com/bullet/{s1}/{s2}/{id}_300_{part}.z");
    let res = match http::request(&url, options(&[("Referer", "https://www.iqiyi.com/")])).await {
        Ok(v) => v,
        Err(_) => return Vec::new(),
    };
    if !res.ok || res.buffer.is_empty() {
        return Vec::new();
    }
    let mut xml = String::new();
    let mut gz = GzDecoder::new(&res.buffer[..]);
    let ok = gz.read_to_string(&mut xml).is_ok();
    if !ok {
        xml.clear();
        let mut zlib = ZlibDecoder::new(&res.buffer[..]);
        if zlib.read_to_string(&mut xml).is_err() {
            return Vec::new();
        }
    }
    parse_iqiyi_bullet_xml(&xml)
}

async fn iqiyi_fetch_danmaku(tv_id: &str) -> Vec<Value> {
    let id = tv_id.trim();
    let chars: Vec<char> = id.chars().collect();
    if chars.len() < 4 {
        return Vec::new();
    }
    let s1: String = chars[chars.len() - 4..chars.len() - 2].iter().collect();
    let s2: String = chars[chars.len() - 2..].iter().collect();
    let id = id.to_string();
    let mut items: Vec<Value> = Vec::new();
    let mut empty_streak = 0;
    let mut batch_start = 1;
    while batch_start <= 24 {
        let parts: Vec<i64> = (batch_start..batch_start + 4).filter(|p| *p <= 24).collect();
        let s1_owned = s1.clone();
        let s2_owned = s2.clone();
        let id_owned = id.clone();
        let batch = pool(parts, 4, |part, _| {
            let s1 = s1_owned.clone();
            let s2 = s2_owned.clone();
            let id = id_owned.clone();
            async move { iqiyi_fetch_part(&id, &s1, &s2, part).await }
        })
        .await;
        let got_any = batch.iter().any(|c| !c.is_empty());
        for chunk in batch {
            items.extend(chunk);
        }
        if !got_any {
            empty_streak += 1;
            if empty_streak >= 1 {
                break;
            }
        } else {
            empty_streak = 0;
        }
        batch_start += 4;
    }
    finalize_danmaku(items)
}

/* ---------- 4. 优酷直连 ---------- */

/// 优酷风控接口需要读取多个 Set-Cookie 头，单独走带 SSRF 校验的 client 请求。
async fn youku_request(
    url: &str,
    headers: &[(&str, &str)],
    method: Option<&str>,
    body: Option<String>,
    timeout_secs: u64,
) -> Result<(Vec<u8>, Vec<String>, Vec<String>), String> {
    http::assert_public_http_url(url)?;
    let m = reqwest::Method::from_bytes(
        method.unwrap_or("GET").as_bytes(),
    )
    .map_err(|e| e.to_string())?;
    let mut req = http::client()
        .request(m, url)
        .timeout(Duration::from_secs(timeout_secs));
    let mut has_ua = false;
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("user-agent") {
            has_ua = true;
        }
        if let (Ok(name), Ok(val)) = (
            reqwest::header::HeaderName::from_bytes(k.as_bytes()),
            reqwest::header::HeaderValue::from_str(v),
        ) {
            req = req.header(name, val);
        }
    }
    if !has_ua {
        req = req.header("User-Agent", http::DEFAULT_UA);
    }
    if let Some(b) = body {
        req = req.body(b);
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let raw_cookies: Vec<String> = resp
        .headers()
        .get_all("set-cookie")
        .iter()
        .filter_map(|v| v.to_str().ok().map(str::to_string))
        .collect();
    let pairs: Vec<String> = raw_cookies
        .iter()
        .map(|c| c.split(';').next().unwrap_or("").trim().to_string())
        .filter(|c| !c.is_empty())
        .collect();
    let buf = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
    if !(200..300).contains(&status) {
        return Err(format!("HTTP {status}"));
    }
    Ok((buf, pairs, raw_cookies))
}

async fn youku_search(keyword: &str) -> Result<Vec<Value>, String> {
    let url = format!(
        "https://search.youku.com/api/search?keyword={}&pg=1&pz=5",
        enc(keyword)
    );
    let res = fetch_json(&url, &[("Referer", "https://so.youku.com/")], None, None).await?;
    let mut shows: Vec<(String, String)> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let list = get(&res, "pageComponentList")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    for c in list {
        let Some(d) = get(&c, "commonData") else { continue };
        let show_id = get(d, "showId").map(jstr).unwrap_or_default().trim().to_string();
        let title = get(d, "titleDTO")
            .and_then(|t| get(t, "displayName"))
            .map(jstr)
            .unwrap_or_default();
        let title = strip_html_tags(&title);
        if show_id.is_empty() || title.is_empty() || !seen.insert(show_id.clone()) {
            continue;
        }
        shows.push((show_id, title));
        if shows.len() >= 2 {
            break;
        }
    }
    let mut out = Vec::new();
    for (show_id, title) in shows {
        let ep_url = format!(
            "https://openapi.youku.com/v2/shows/videos.json?client_id=53e6cc67237fc59a&show_id={}&count=100&page=1",
            enc(&show_id)
        );
        let ep_res = match fetch_json(&ep_url, &[], None, None).await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let videos = get(&ep_res, "videos")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let episodes: Vec<Value> = videos
            .iter()
            .enumerate()
            .filter_map(|(i, v)| {
                let id = get(v, "id").map(jstr).unwrap_or_default().trim().to_string();
                if id.is_empty() {
                    return None;
                }
                let title = get(v, "title")
                    .map(jstr)
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let title = if title.is_empty() {
                    let seq = get(v, "seq").map(jstr).unwrap_or_default();
                    let seq = if seq.is_empty() { (i + 1).to_string() } else { seq };
                    format!("第{seq}集")
                } else {
                    title
                };
                Some(episode_option(&id, &title, "youku"))
            })
            .collect();
        if !episodes.is_empty() {
            out.push(anime_option(&show_id, &title, Some("优酷"), "youku", episodes));
        }
    }
    Ok(out)
}

async fn youku_fetch_danmaku(vid: &str) -> Vec<Value> {
    match youku_fetch_danmaku_inner(vid).await {
        Ok(items) => items,
        Err(_) => Vec::new(),
    }
}

async fn youku_fetch_danmaku_inner(vid: &str) -> Result<Vec<Value>, String> {
    static CNA_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|;\s*)cna=([^;]+)").unwrap());
    static TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"_m_h5_tk=([^_;]+)").unwrap());

    let (_, _, cna_cookies) = youku_request("https://log.mmstat.com/eg.js", &[], None, None, 5).await?;
    let cna = cna_cookies
        .iter()
        .find_map(|c| CNA_RE.captures(c).map(|m| m[1].to_string()))
        .unwrap_or_else(|| "0".to_string());

    let app_key = "24679788";
    let api = "mopen.youku.danmu.list";
    let init_url = format!(
        "https://acs.youku.com/h5/{api}/1.0/?jsv=2.7.0&appKey={app_key}&t={}&api={api}&v=1.0&type=originaljson&dataType=json&data=%7B%7D",
        now_ms()
    );
    let (_, init_cookies, _) = youku_request(
        &init_url,
        &[
            ("Referer", "https://v.youku.com/"),
            ("Cookie", &format!("cna={cna}")),
        ],
        None,
        None,
        6,
    )
    .await?;
    let mut cookie_parts = vec![format!("cna={cna}")];
    cookie_parts.extend(init_cookies);
    let cookie_str = cookie_parts.join("; ");
    let token = TOKEN_RE
        .captures(&cookie_str)
        .map(|c| c[1].to_string())
        .ok_or_else(|| "missing _m_h5_tk".to_string())?;

    let mut out: Vec<Value> = Vec::new();
    for mat in 0..15 {
        let ctime = now_ms();
        let msg = json!({
            "ctime": ctime,
            "ctype": 10004,
            "cver": "v1.0",
            "guid": cna,
            "mat": mat,
            "mcount": 1,
            "pid": 0,
            "sver": "3.1.0",
            "type": 1,
            "vid": vid
        });
        let msg_enc = base64::engine::general_purpose::STANDARD.encode(msg.to_string());
        let sign = md5_hex(&format!("{msg_enc}MkmCflSGuxKZSWut"));
        // 保持与 TS 对象展开一致的字段顺序（签名与 h5Sign 依赖原始字符串）
        let data = format!(
            "{{\"ctime\":{ctime},\"ctype\":10004,\"cver\":\"v1.0\",\"guid\":{},\"mat\":{mat},\"mcount\":1,\"pid\":0,\"sver\":\"3.1.0\",\"type\":1,\"vid\":{},\"msg\":{},\"sign\":{}}}",
            serde_json::to_string(&cna).map_err(|e| e.to_string())?,
            serde_json::to_string(vid).map_err(|e| e.to_string())?,
            serde_json::to_string(&msg_enc).map_err(|e| e.to_string())?,
            serde_json::to_string(&sign).map_err(|e| e.to_string())?,
        );
        let t = now_ms();
        let h5_sign = md5_hex(&format!("{token}&{t}&{app_key}&{data}"));
        let url = format!(
            "https://acs.youku.com/h5/{api}/1.0/?jsv=2.7.0&appKey={app_key}&t={t}&sign={h5_sign}&api={api}&v=1.0&type=originaljson&dataType=json"
        );
        let body = format!("data={}", enc(&data));
        let (buf, _, _) = youku_request(
            &url,
            &[
                ("Content-Type", "application/x-www-form-urlencoded"),
                ("Cookie", &cookie_str),
                ("Origin", "https://v.youku.com"),
                ("Referer", "https://v.youku.com/"),
            ],
            Some("POST"),
            Some(body),
            6,
        )
        .await?;
        let dm_json: Value = serde_json::from_slice(&buf).map_err(|e| e.to_string())?;
        let result_str = get(&dm_json, "data")
            .and_then(|d| get(d, "result"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if result_str.is_empty() {
            break;
        }
        let inner: Value = serde_json::from_str(result_str).map_err(|e| e.to_string())?;
        if get(&inner, "code").map(jstr).unwrap_or_default() == "-1" {
            break;
        }
        let list = get(&inner, "data")
            .and_then(|d| get(d, "result"))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if list.is_empty() && mat > 2 {
            break;
        }
        for item in list {
            let text = get(&item, "content").map(jstr).unwrap_or_default().trim().to_string();
            let ms = js_number(&get(&item, "playat").map(jstr).unwrap_or_default());
            if !text.is_empty() && ms.is_finite() {
                out.push(danmaku_item(text, ms / 1000.0, 0, "#ffffff".to_string()));
            }
        }
    }
    Ok(finalize_danmaku(out))
}

/* ---------- 5. 自定义弹幕 API（弹弹play v2 / danmu_api） ---------- */

async fn custom_api_search(api_base: &str, keyword: &str) -> Result<Vec<Value>, String> {
    let base = normalize_api_base(api_base);
    if base.is_empty() {
        return Ok(Vec::new());
    }
    let res = fetch_json(
        &format!("{base}/api/v2/search/anime?keyword={}", enc(keyword)),
        &[],
        None,
        None,
    )
    .await?;
    let animes = get(&res, "animes")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mut out = Vec::new();
    for a in animes.iter().take(5) {
        let anime_id = get(a, "animeId").map(jstr).unwrap_or_default().trim().to_string();
        let anime_title = get(a, "animeTitle").map(jstr).unwrap_or_default().trim().to_string();
        if anime_id.is_empty() || anime_title.is_empty() {
            continue;
        }
        let url = format!("{base}/api/v2/bangumi/{}", enc(&anime_id));
        let bangumi = match fetch_json(&url, &[], None, None).await {
            Ok(v) => v,
            Err(_) => continue,
        };
        let episodes: Vec<Value> = get(&bangumi, "bangumi")
            .and_then(|b| get(b, "episodes"))
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter_map(|e| {
                let id = get(e, "episodeId").map(jstr).unwrap_or_default().trim().to_string();
                if id.is_empty() {
                    return None;
                }
                let title = get(e, "episodeTitle").map(jstr).unwrap_or_default();
                let title = if title.is_empty() { id.clone() } else { title };
                Some(episode_option(&id, &title, "dandan"))
            })
            .collect();
        if !episodes.is_empty() {
            let type_desc = get(a, "typeDescription")
                .or_else(|| get(a, "type"))
                .map(jstr)
                .unwrap_or_default();
            let type_desc = if type_desc.is_empty() {
                "自定义源".to_string()
            } else {
                type_desc
            };
            out.push(anime_option(&anime_id, &anime_title, Some(&type_desc), "dandan", episodes));
        }
    }
    Ok(out)
}

async fn custom_api_fetch_danmaku(api_base: &str, episode_id: &str) -> Result<Vec<Value>, String> {
    let base = normalize_api_base(api_base);
    if base.is_empty() {
        return Err("未配置自定义弹幕接口地址".to_string());
    }
    http::assert_public_http_url(&base)?;
    let url = format!(
        "{base}/api/v2/comment/{}?withRelated=true&format=json",
        enc(episode_id)
    );
    let res = http::request(&url, options(&[])).await?;
    if !res.ok {
        return Err(format!("自定义弹幕源 HTTP {}", res.status));
    }
    let text = http::decode_response(&res, None);
    Ok(parse_danmaku_payload(&text))
}

async fn fetch_by_source(source: &str, episode_id: &str, api_base: &str) -> Result<Vec<Value>, String> {
    match source {
        "tencent" => Ok(tencent_fetch_danmaku(episode_id).await),
        "bilibili" => bilibili_fetch_danmaku(episode_id).await,
        "iqiyi" => Ok(iqiyi_fetch_danmaku(episode_id).await),
        "youku" => Ok(youku_fetch_danmaku(episode_id).await),
        "dandan" => custom_api_fetch_danmaku(api_base, episode_id).await,
        other => Err(format!("未知弹幕源：{other}")),
    }
}

type AnimeTask = Pin<Box<dyn Future<Output = Vec<Value>> + Send>>;

fn search_tasks(q: &str, api_base: &str, target_ep: Option<i64>) -> Vec<AnimeTask> {
    let mut tasks: Vec<AnimeTask> = vec![
        Box::pin({
            let q = q.to_string();
            async move { tencent_search(&q, target_ep).await.unwrap_or_default() }
        }),
        Box::pin({
            let q = q.to_string();
            async move { bilibili_search(&q).await.unwrap_or_default() }
        }),
        Box::pin({
            let q = q.to_string();
            async move { iqiyi_search(&q, target_ep).await.unwrap_or_default() }
        }),
        Box::pin({
            let q = q.to_string();
            async move { youku_search(&q).await.unwrap_or_default() }
        }),
    ];
    if !api_base.is_empty() {
        let api_owned = api_base.to_string();
        let q = q.to_string();
        tasks.insert(
            0,
            Box::pin(async move { custom_api_search(&api_owned, &q).await.unwrap_or_default() }),
        );
    }
    tasks
}

/* ---------- 对外服务接口 ---------- */

pub async fn search_danmaku(state: &AppState, keyword: &str) -> Result<Vec<Value>, String> {
    let q = clean_title(keyword);
    let q = if q.is_empty() { keyword.trim() } else { &q };
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let api_base = get_api_base(state).await;
    let tasks = search_tasks(q, &api_base, None);
    let mut results: Vec<Value> = join_all(tasks).await.into_iter().flatten().collect();
    results.sort_by(|a, b| {
        let sa = score_title_match(q, &get(a, "title").map(jstr).unwrap_or_default());
        let sb = score_title_match(q, &get(b, "title").map(jstr).unwrap_or_default());
        sb.cmp(&sa)
    });
    Ok(results)
}

pub async fn load_danmaku_episode(
    state: &AppState,
    input: &Map<String, Value>,
) -> Result<Value, String> {
    let source = input_str(input, "source");
    let episode_id = input_str(input, "episodeId");
    let label = source_label(&source);
    let api_base = get_api_base(state).await;
    match fetch_by_source(&source, &episode_id, &api_base).await {
        Ok(items) if !items.is_empty() => Ok(load_result(true, &label, input, true, items, None)),
        Ok(_) => Ok(load_result(
            false,
            &label,
            input,
            true,
            Vec::new(),
            Some("该集暂无弹幕"),
        )),
        Err(e) => Ok(load_result(false, &label, input, false, Vec::new(), Some(&e))),
    }
}

pub async fn match_and_load_danmaku(
    state: &AppState,
    input: &Map<String, Value>,
) -> Result<Value, String> {
    let raw_title = input_str(input, "title");
    let raw_title = raw_title.trim();
    if raw_title.is_empty() {
        let mut m = obj();
        m.insert("ok".into(), Value::Bool(false));
        set_str(&mut m, "source", String::new());
        m.insert("items".into(), Value::Array(Vec::new()));
        set_str(&mut m, "error", "缺少影片标题".to_string());
        return Ok(Value::Object(m));
    }
    let cleaned = clean_title(raw_title);
    let q = if cleaned.is_empty() { raw_title } else { &cleaned };
    let target_ep = extract_episode_number(
        input_opt_str(input, "epName").as_deref(),
        input_i64(input, "epIndex"),
    );
    let api_base = get_api_base(state).await;

    // 已锁定某一弹幕剧目时，换集直接沿用
    let anime_id = input_opt_str(input, "animeId").filter(|s| !s.is_empty());
    let locked_source = input_opt_str(input, "source").filter(|s| !s.is_empty());
    if let (Some(aid), Some(source)) = (anime_id, locked_source) {
        let mut anime_list: Vec<Value> = Vec::new();
        let mut episodes: Vec<Value> = Vec::new();
        let locked_ok = match source.as_str() {
            "tencent" => {
                let mut ok = false;
                if let Ok(first) = tencent_get_page(&aid, "").await {
                    let (tabs, mut eps) = first;
                    if tabs.len() > 1 {
                        let hit = tabs.iter().find(|t| match (t.begin, t.end) {
                            (Some(b), Some(e)) => target_ep as f64 >= b && target_ep as f64 <= e,
                            _ => false,
                        });
                        if let Some(ctx) = hit.map(|t| t.page_context.as_str()).filter(|s| !s.is_empty()) {
                            let aid_owned = aid.clone();
                            if let Ok(page) = tencent_get_page(&aid_owned, ctx).await {
                                if !page.1.is_empty() {
                                    eps = page.1;
                                }
                            }
                        }
                    }
                    if !eps.is_empty() {
                        episodes = eps;
                        anime_list.push(anime_option(&aid, q, None, "tencent", Vec::new()));
                        ok = true;
                    }
                }
                ok
            }
            "dandan" if !api_base.is_empty() => {
                let url = format!("{api_base}/api/v2/bangumi/{}", enc(&aid));
                let mut ok = false;
                if let Ok(bangumi) = fetch_json(&url, &[], None, None).await {
                    episodes = get(&bangumi, "bangumi")
                        .and_then(|b| get(b, "episodes"))
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default()
                        .iter()
                        .filter_map(|e| {
                            let id = get(e, "episodeId").map(jstr).unwrap_or_default().trim().to_string();
                            if id.is_empty() {
                                return None;
                            }
                            let t = get(e, "episodeTitle").map(jstr).unwrap_or_default();
                            let t = if t.is_empty() { id.clone() } else { t };
                            Some(episode_option(&id, &t, "dandan"))
                        })
                        .collect();
                    if !episodes.is_empty() {
                        anime_list.push(anime_option(&aid, q, None, "dandan", Vec::new()));
                        ok = true;
                    }
                }
                ok
            }
            "bilibili" => {
                let url = format!("https://api.bilibili.com/pgc/view/web/season?season_id={}", enc(&aid));
                let mut ok = false;
                if let Ok(season) = fetch_json(&url, &[("Referer", "https://www.bilibili.com/")], None, None).await {
                    episodes = get(&season, "result")
                        .and_then(|r| get(r, "episodes"))
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default()
                        .iter()
                        .filter_map(|e| {
                            let id = get(e, "cid").map(jstr).unwrap_or_default().trim().to_string();
                            if id.is_empty() {
                                return None;
                            }
                            let t = get(e, "title").map(jstr).unwrap_or_default();
                            let t = if t.is_empty() { id.clone() } else { t };
                            Some(episode_option(&id, &t, "bilibili"))
                        })
                        .collect();
                    if !episodes.is_empty() {
                        anime_list.push(anime_option(&aid, q, None, "bilibili", Vec::new()));
                        ok = true;
                    }
                }
                ok
            }
            "iqiyi" => {
                let page = if target_ep > 100 { (target_ep + 99) / 100 } else { 1 };
                let url = format!(
                    "https://pcw-api.iqiyi.com/albums/album/avlistinfo?aid={}&page={page}&size=100",
                    enc(&aid)
                );
                let mut ok = false;
                if let Ok(ep_res) = fetch_json(&url, &[("Referer", "https://www.iqiyi.com/")], None, None).await {
                    episodes = get(&ep_res, "data")
                        .and_then(|d| get(d, "epsodelist"))
                        .and_then(|v| v.as_array())
                        .cloned()
                        .unwrap_or_default()
                        .iter()
                        .filter_map(|e| {
                            let id = get(e, "tvId").map(jstr).unwrap_or_default().trim().to_string();
                            if id.is_empty() {
                                return None;
                            }
                            let order = get(e, "order").map(jstr).unwrap_or_default().trim().to_string();
                            let t = if !order.is_empty() && order != "0" {
                                format!("第{order}集")
                            } else {
                                get(e, "name").map(jstr).unwrap_or_else(|| id.clone())
                            };
                            Some(episode_option(&id, &t, "iqiyi"))
                        })
                        .collect();
                    if !episodes.is_empty() {
                        anime_list.push(anime_option(&aid, q, None, "iqiyi", Vec::new()));
                        ok = true;
                    }
                }
                ok
            }
            _ => false,
        };
        if locked_ok && !anime_list.is_empty() {
            if let Some(ep) = pick_episode_by_number(&episodes, target_ep) {
                let ep_id = get(&ep, "id").map(jstr).unwrap_or_default();
                let ep_title = get(&ep, "title").map(jstr).unwrap_or_default();
                let mut meta = obj();
                set_str(&mut meta, "title", q.to_string());
                set_str(&mut meta, "episodeTitle", ep_title);
                set_str(&mut meta, "animeId", aid.clone());
                set_str(&mut meta, "episodeId", ep_id.clone());
                let res = load_danmaku_episode_by_source(state, &source, &ep_id, &meta, &api_base).await;
                if get(&res, "ok").and_then(|v| v.as_bool()).unwrap_or(false) {
                    return Ok(res);
                }
            }
        }
    }

    // 常规自动匹配
    let tasks = search_tasks(q, &api_base, Some(target_ep));
    let all: Vec<Value> = join_all(tasks).await.into_iter().flatten().collect();
    let mut ranked: Vec<(Value, i64)> = all
        .into_iter()
        .map(|a| {
            let score = score_title_match(q, &get(&a, "title").map(jstr).unwrap_or_default())
                + if get(&a, "source").map(jstr).unwrap_or_default() == "dandan" {
                    5
                } else {
                    0
                };
            (a, score)
        })
        .filter(|(_, score)| *score >= 50)
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1));

    for (anime, _) in ranked.iter().take(5) {
        let episodes = get(anime, "episodes")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let Some(ep) = pick_episode_by_number(&episodes, target_ep) else { continue };
        let source = get(anime, "source").map(jstr).unwrap_or_default();
        let anime_id = get(anime, "id").map(jstr).unwrap_or_default();
        let ep_id = get(&ep, "id").map(jstr).unwrap_or_default();
        let ep_title = get(&ep, "title").map(jstr).unwrap_or_default();
        let title = get(anime, "title").map(jstr).unwrap_or_default();
        let mut meta = obj();
        set_str(&mut meta, "title", title);
        set_str(&mut meta, "episodeTitle", ep_title);
        set_str(&mut meta, "animeId", anime_id);
        set_str(&mut meta, "episodeId", ep_id.clone());
        let res = load_danmaku_episode_by_source(state, &source, &ep_id, &meta, &api_base).await;
        if get(&res, "ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            return Ok(res);
        }
    }

    let mut m = obj();
    m.insert("ok".into(), Value::Bool(false));
    set_str(&mut m, "source", String::new());
    m.insert("items".into(), Value::Array(Vec::new()));
    set_str(&mut m, "error", "未自动匹配到弹幕，可点击弹幕按钮手动搜索".to_string());
    Ok(Value::Object(m))
}

async fn load_danmaku_episode_by_source(
    _state: &AppState,
    source: &str,
    episode_id: &str,
    meta: &Map<String, Value>,
    api_base: &str,
) -> Value {
    let label = source_label(source);
    match fetch_by_source(source, episode_id, api_base).await {
        Ok(items) if !items.is_empty() => load_result(true, &label, meta, true, items, None),
        Ok(_) => load_result(false, &label, meta, true, Vec::new(), Some("该集暂无弹幕")),
        Err(e) => load_result(false, &label, meta, false, Vec::new(), Some(&e)),
    }
}

pub async fn load_danmaku_from_url(state: &AppState, url: &str) -> Result<Value, String> {
    let _ = state;
    let target = url.trim();
    if http::assert_public_http_url(target).is_err() {
        return Ok(load_result(
            false,
            "链接",
            &obj(),
            false,
            Vec::new(),
            Some("请输入有效的公网 http/https 弹幕链接"),
        ));
    }
    let mut meta = obj();
    set_str(&mut meta, "title", target.to_string());
    match fetch_text(target, &[]).await {
        Ok(text) => {
            let items = parse_danmaku_payload(&text);
            if items.is_empty() {
                Ok(load_result(false, "链接", &obj(), false, Vec::new(), Some("未解析到有效弹幕")))
            } else {
                Ok(load_result(true, "链接", &meta, false, items, None))
            }
        }
        Err(e) => Ok(load_result(false, "链接", &obj(), false, Vec::new(), Some(&e))),
    }
}

pub async fn load_danmaku_from_file(_state: &AppState, file_path: &str) -> Result<Value, String> {
    match tokio::fs::read_to_string(file_path).await {
        Ok(content) => {
            let items = parse_danmaku_payload(&content);
            let name = file_path
                .rsplit(|c| c == '\\' || c == '/')
                .next()
                .unwrap_or(file_path);
            let mut meta = obj();
            set_str(&mut meta, "title", name.to_string());
            if items.is_empty() {
                Ok(load_result(false, "本地文件", &obj(), false, Vec::new(), Some("文件中未解析到有效弹幕")))
            } else {
                Ok(load_result(true, "本地文件", &meta, false, items, None))
            }
        }
        Err(e) => Ok(load_result(false, "本地文件", &obj(), false, Vec::new(), Some(&e.to_string()))),
    }
}

fn test_result(ok: bool, ms: i64, message: &str) -> Value {
    let mut m = obj();
    m.insert("ok".into(), Value::Bool(ok));
    m.insert("ms".into(), Value::from(ms));
    set_str(&mut m, "message", message.to_string());
    Value::Object(m)
}

pub async fn test_danmaku_source(
    state: &AppState,
    api_base_override: Option<&str>,
) -> Result<Value, String> {
    let started = now_ms();
    let settings = get_settings(state).await;
    let configured = get(&settings, "danmaku")
        .and_then(|d| get(d, "apiBase"))
        .map(jstr)
        .unwrap_or_default();
    let api_base = normalize_api_base(api_base_override.unwrap_or(&configured));

    if !api_base.is_empty() {
        return match custom_api_search(&api_base, "斗破苍穹").await {
            Ok(list) => {
                let message = if list.is_empty() {
                    "自定义弹幕源连通正常（示例词未命中）".to_string()
                } else {
                    format!("自定义弹幕源连通正常（命中 {} 部剧目）", list.len())
                };
                Ok(test_result(true, now_ms() - started, &message))
            }
            Err(e) => Ok(test_result(
                false,
                now_ms() - started,
                &format!("自定义弹幕源连接失败：{e}"),
            )),
        };
    }

    let checks = join_all(vec![
        Box::pin(async { if tencent_search("斗破苍穹年番", Some(1)).await.map(|l| !l.is_empty()).unwrap_or(false) { "腾讯✓" } else { "腾讯✗" } })
            as Pin<Box<dyn Future<Output = &'static str> + Send>>,
        Box::pin(async { if bilibili_search("凡人修仙传").await.map(|l| !l.is_empty()).unwrap_or(false) { "B站✓" } else { "B站✗" } }),
        Box::pin(async { if iqiyi_search("狂飙", Some(1)).await.map(|l| !l.is_empty()).unwrap_or(false) { "爱奇艺✓" } else { "爱奇艺✗" } }),
    ])
    .await;
    let ok_count = checks.iter().filter(|c| c.ends_with('✓')).count();
    Ok(test_result(
        ok_count > 0,
        now_ms() - started,
        &format!("内置弹幕源检测：{}", checks.join(" · ")),
    ))
}
