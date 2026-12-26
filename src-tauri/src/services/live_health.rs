//! 直播线路体检：只读播放列表前 4096 字节即断开，带 TTL 缓存与在途去重。
//! 与 src-main/services/liveHealth.ts 语义对齐。

use crate::services::http::{
    assert_public_http_url, client, is_http_url, is_private_host, match_header_rules, DEFAULT_UA,
};
use crate::services::util::{get, i64_or, jstr, now_ms, obj, set_str, bool_or};
use crate::services::{settings, sources};
use crate::services::AppState;
use futures_util::StreamExt;
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use std::time::Duration;
use url::Url;

const STORE: &str = "live-health";
const MAX_BYTES: usize = 4096;
const OK_TTL: i64 = 30 * 60 * 1000;
const FAIL_TTL: i64 = 5 * 60 * 1000;
const DEFAULT_TIMEOUT: i64 = 6;
const MAX_CONCURRENCY: usize = 8;
const MAX_URLS: usize = 60;

static EXT_M3U_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)#EXTM3U").unwrap());
static BANDWIDTH_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)BANDWIDTH=(\d+)").unwrap());
static RESOLUTION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)RESOLUTION=\d+x(\d+)").unwrap());

fn is_fresh(h: Option<&Value>, now: i64) -> bool {
    let Some(h) = h else { return false };
    let at = get(h, "at").and_then(|v| v.as_i64()).unwrap_or(0);
    if at == 0 {
        return false;
    }
    let ttl = if bool_or(h, "ok", false) { OK_TTL } else { FAIL_TTL };
    now - at < ttl
}

fn apply_headers(
    mut req: reqwest::RequestBuilder,
    headers: &HashMap<String, String>,
) -> reqwest::RequestBuilder {
    let mut has_ua = false;
    for (k, v) in headers {
        if k.eq_ignore_ascii_case("user-agent") {
            has_ua = true;
        }
        if let Ok(name) = reqwest::header::HeaderName::from_bytes(k.as_bytes()) {
            if let Ok(val) = reqwest::header::HeaderValue::from_str(v) {
                req = req.header(name, val);
            }
        }
    }
    if !has_ua {
        req = req.header("User-Agent", DEFAULT_UA);
    }
    req
}

fn extract_max(re: &Regex, text: &str) -> Option<i64> {
    let mut max: Option<i64> = None;
    for caps in re.captures_iter(text) {
        if let Ok(n) = caps[1].parse::<i64>() {
            max = Some(max.map_or(n, |m| m.max(n)));
        }
    }
    max
}

fn outcome(ok: bool, ms: i64, error: Option<String>, height: Option<i64>, bandwidth: Option<i64>) -> Value {
    let mut m = obj();
    m.insert("ok".into(), Value::Bool(ok));
    m.insert("ms".into(), Value::from(ms));
    if let Some(h) = height {
        m.insert("height".into(), Value::from(h));
    }
    if let Some(b) = bandwidth {
        m.insert("bandwidth".into(), Value::from(b));
    }
    if let Some(e) = error {
        set_str(&mut m, "error", e);
    }
    Value::Object(m)
}

async fn probe_one(url: &str, timeout: i64, headers: &HashMap<String, String>) -> Value {
    if let Err(err) = assert_public_http_url(url) {
        return outcome(false, 0, Some(err), None, None);
    }
    let started = now_ms();
    let timeout_secs = timeout.max(1) as u64;
    let mut current = url.to_string();
    let mut resp = None;
    for _hop in 0..=5 {
        let req = apply_headers(
            client().get(&current).timeout(Duration::from_secs(timeout_secs)).header("Accept", "*/*"),
            headers,
        );
        match req.send().await {
            Ok(r) => {
                let status = r.status().as_u16();
                if (300..400).contains(&status) {
                    if let Some(loc) = r.headers().get("location").and_then(|v| v.to_str().ok()) {
                        let final_url = r.url().to_string();
                        match Url::parse(&final_url)
                            .ok()
                            .and_then(|base| base.join(loc).ok())
                            .ok_or_else(|| "无效的重定向地址".to_string())
                            .and_then(|u| assert_public_http_url(u.as_str()))
                        {
                            Ok(next) => {
                                current = next.to_string();
                                continue;
                            }
                            Err(e) => return outcome(false, now_ms() - started, Some(e), None, None),
                        }
                    }
                }
                resp = Some(r);
                break;
            }
            Err(e) => {
                let msg = if e.is_timeout() {
                    format!("超时（{timeout}s）")
                } else {
                    e.to_string()
                };
                return outcome(false, now_ms() - started, Some(msg), None, None);
            }
        }
    }
    let Some(resp) = resp else {
        return outcome(false, now_ms() - started, Some(format!("超时（{timeout}s）")), None, None);
    };

    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return outcome(false, now_ms() - started, Some(format!("HTTP {status}")), None, None);
    }
    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();

    // 只读到够判断为止，然后主动断开 —— 否则会把整条直播流拉完
    let mut text = String::new();
    let mut got = 0usize;
    let mut stream = resp.bytes_stream();
    let mut read_error: Option<String> = None;
    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                text.push_str(&String::from_utf8_lossy(&bytes));
                got += bytes.len();
                if got >= MAX_BYTES {
                    break;
                }
            }
            Err(e) => {
                read_error = Some(if e.is_timeout() {
                    format!("超时（{timeout}s）")
                } else {
                    e.to_string()
                });
                break;
            }
        }
    }
    drop(stream);
    let ms = now_ms() - started;
    if let Some(err) = read_error {
        return outcome(false, ms, Some(err), None, None);
    }

    if !EXT_M3U_RE.is_match(&text) {
        let msg = if content_type.is_empty() {
            "返回的不是 m3u8".to_string()
        } else {
            format!("不是 m3u8（{}）", content_type.split(';').next().unwrap_or("").trim())
        };
        return outcome(false, ms, Some(msg), None, None);
    }

    let bandwidth = extract_max(&BANDWIDTH_RE, &text);
    let height = extract_max(&RESOLUTION_RE, &text);
    outcome(true, ms, None, height, bandwidth)
}

/// 同一 URL 的在途探测去重：切频道/切分组并发调用时只发一次网络请求。
async fn probe_dedup(
    state: &AppState,
    url: &str,
    timeout: i64,
    headers: &HashMap<String, String>,
) -> Value {
    let key = url.to_string();
    loop {
        {
            let mut g = state.health_inflight.lock().await;
            if let Some(existing) = g.get(&key) {
                if !existing.is_null() {
                    return existing.clone();
                }
            } else {
                g.insert(key.clone(), Value::Null);
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let result = probe_one(url, timeout, headers).await;
    {
        let mut g = state.health_inflight.lock().await;
        g.insert(key.clone(), result.clone());
        g.remove(&key);
    }
    result
}

pub async fn get_health(state: &AppState) -> Result<Value, String> {
    let v = state.store.read(STORE, Value::Object(obj())).await;
    if v.is_object() {
        Ok(v)
    } else {
        Ok(Value::Object(obj()))
    }
}

pub async fn clear_health(state: &AppState) -> Result<Value, String> {
    state.store.write(STORE, Value::Object(obj())).await?;
    Ok(Value::Object(obj()))
}

pub async fn probe_lines(state: &AppState, urls: &[Value], options: &Value) -> Result<Value, String> {
    let settings = settings::get_settings(state).await;
    let mut store = get_health(state).await?;
    let mut store_map = store.as_object_mut().cloned().unwrap_or_default();
    let now = now_ms();

    let mut unique = Vec::new();
    let mut seen = HashSet::new();
    for u in urls {
        let t = jstr(u).trim().to_string();
        if !t.is_empty() && seen.insert(t.clone()) {
            unique.push(t);
        }
    }
    let targets: Vec<String> = unique
        .into_iter()
        .filter(|u| {
            if !is_http_url(u) {
                return false;
            }
            let host = Url::parse(u).ok().and_then(|p| p.host_str().map(|s| s.to_string())).unwrap_or_default();
            !is_private_host(&host)
        })
        .collect();
    let force = bool_or(options, "force", false);
    let todo: Vec<String> = targets
        .into_iter()
        .filter(|u| force || !is_fresh(store_map.get(u), now))
        .take(MAX_URLS)
        .collect();

    if !todo.is_empty() {
        let timeout = get(options, "timeout")
            .and_then(|v| v.as_f64())
            .map(|x| x as i64)
            .unwrap_or_else(|| i64_or(&settings, "timeout", 20).min(DEFAULT_TIMEOUT * 2));
        let mut rules = Vec::new();
        for source in sources::list_sources(state).await? {
            if bool_or(&source, "enabled", false) {
                if let Some(id) = get(&source, "id").map(jstr) {
                    if let Some(parsed) = sources::get_parsed(state, &id) {
                        if let Some(headers) = get(&parsed, "headers").and_then(|v| v.as_array()) {
                            rules.extend(headers.iter().cloned());
                        }
                    }
                }
            }
        }

        let ua = get(&settings, "userAgent").map(jstr).unwrap_or_default();
        let ua = if ua.is_empty() { DEFAULT_UA.to_string() } else { ua };
        let outcomes = crate::services::util::pool(todo.clone(), MAX_CONCURRENCY, |url: String, _| {
            let mut header = HashMap::new();
            header.insert("User-Agent".to_string(), ua.clone());
            for (k, v) in match_header_rules(&url, &rules) {
                header.insert(k, v);
            }
            let st = state.clone();
            async move { probe_dedup(&st, &url, timeout, &header).await }
        })
        .await;

        for (i, o) in outcomes.iter().enumerate() {
            let mut h = obj();
            h.insert("ok".into(), get(o, "ok").cloned().unwrap_or(Value::Bool(false)));
            h.insert("ms".into(), get(o, "ms").cloned().unwrap_or(Value::from(0)));
            h.insert("at".into(), Value::from(now_ms()));
            if let Some(v) = get(o, "height").filter(|v| !v.is_null() && *v != &Value::from(0)) {
                h.insert("height".into(), v.clone());
            }
            if let Some(v) = get(o, "bandwidth").filter(|v| !v.is_null() && *v != &Value::from(0)) {
                h.insert("bandwidth".into(), v.clone());
            }
            if let Some(v) = get(o, "error").filter(|v| !v.is_null()) {
                h.insert("error".into(), v.clone());
            }
            store_map.insert(todo[i].clone(), Value::Object(h));
        }
        store = Value::Object(store_map.clone());
        state.store.write(STORE, store.clone()).await?;
    } else {
        store = Value::Object(store_map);
    }

    Ok(store)
}
