//! 解析接口（TVBox 的 parses）：直链判定、播放页自取、按战绩排行依次调用解析接口。
//! 与 src-main/services/parse.ts 的 JSON 形状与行为保持一致。

use crate::services::http::{decode_response, parse_loose_json, request, RequestOptions};
use crate::services::util::{bool_or, get, jstr, now_ms, obj, s_or, set_str};
use crate::services::AppState;
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;
use url::Url;

const STATS: &str = "parse-stats";
const CUSTOM: &str = "parses";
const PARSE_TIMEOUT: u64 = 8;
const PARSE_BUDGET: i64 = 24_000;
const MAX_HOPS: usize = 3;
const DIRECT_LABEL: &str = "直接从播放页里取";

static MEDIA_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\.(m3u8|mp4|flv|mkv|ts|mov|avi|webm|m4v|mpd|mp3|m4a)(\?|#|$)").unwrap()
});
static DIRECT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(https?|rtmp|rtsp|file)://").unwrap());
static NATIVE_SCHEME_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(rtmp|rtsp|file):").unwrap());
static NON_MEDIA_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\.(js|mjs|cjs|css|json|xml|html?|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|map|txt|apk|zip)(\?|#|$)",
    )
    .unwrap()
});
static HLS_SCAN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)https?://[^\s'"<>()]+\.m3u8(?:\?[^\s'"<>()]*)?"#).unwrap()
});
static OTHER_SCAN_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)https?://[^\s'"<>()]+\.(?:mp4|flv|mkv|mov|webm|m4v|mpd)(?:\?[^\s'"<>()]*)?"#)
        .unwrap()
});
static TEMPLATE_URL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\{url\}").unwrap());
static TEMPLATE_TRAILING_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)[?&][^=&]*=$").unwrap());
static PLAYER_AAAA_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?is)player_aaaa\s*=\s*(\{.*?\})\s*;?\s*</script>").unwrap()
});

const URL_KEYS: &[&str] = &[
    "url", "playurl", "play_url", "m3u8", "src", "video", "link", "address",
];
const CONTAINER_KEYS: &[&str] = &["data", "result", "info", "content"];

/// 这个地址能不能直接交给播放器：只按「看起来是不是媒体文件」判断。
pub fn is_direct_media(raw: &str) -> bool {
    let url = raw.trim();
    if url.is_empty() {
        return false;
    }
    if NATIVE_SCHEME_RE.is_match(url) {
        return true;
    }
    MEDIA_RE.is_match(url)
}

/// 与 JS encodeURIComponent 对齐：保留 A-Za-z0-9 - _ . ~ ! * ' ( )
fn encode_uri_component(s: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        let c = *b;
        if c.is_ascii_alphanumeric()
            || matches!(c, b'-' | b'_' | b'.' | b'~' | b'!' | b'*' | b'\'' | b'(' | b')')
        {
            out.push(c as char);
        } else {
            let _ = write!(&mut out, "%{c:02X}");
        }
    }
    out
}

/// 把分享页地址接成解析接口的请求地址。
pub fn build_parse_url(template: &str, target: &str) -> Result<String, String> {
    let tpl = template.trim();
    if tpl.is_empty() {
        return Err("解析接口地址为空".into());
    }
    let encoded = encode_uri_component(target);
    if TEMPLATE_URL_RE.is_match(tpl) {
        return Ok(TEMPLATE_URL_RE.replace_all(tpl, encoded.as_str()).into_owned());
    }
    if TEMPLATE_TRAILING_RE.is_match(tpl) {
        return Ok(format!("{tpl}{encoded}"));
    }
    let sep = if tpl.contains('?') { "&" } else { "?" };
    Ok(format!("{tpl}{sep}url={encoded}"))
}

fn unescape_url(raw: &str) -> String {
    let s = raw.replace("\\/", "/");
    let s = s.replace("\\u002f", "/").replace("\\u002F", "/");
    let s = s.replace("\\u0026", "&").replace("\\U0026", "&");
    s.replace("&amp;", "&").trim().to_string()
}

fn looks_like_stream(url: &str) -> bool {
    is_direct_media(url) || !NON_MEDIA_RE.is_match(url)
}

fn as_playable(value: &str) -> Option<String> {
    let url = unescape_url(value);
    if !DIRECT_RE.is_match(&url) || url.chars().any(char::is_whitespace) {
        return None;
    }
    Some(url)
}

fn scan_media_url(text: &str) -> Option<String> {
    let flat = unescape_url(text);
    if let Some(m) = HLS_SCAN_RE.find(&flat) {
        return Some(m.as_str().to_string());
    }
    OTHER_SCAN_RE.find(&flat).map(|m| m.as_str().to_string())
}

fn deep_find_url(node: &Value, depth: usize) -> Option<String> {
    if node.is_null() || depth > 4 {
        return None;
    }
    if let Some(direct) = as_playable(&jstr(node)) {
        return Some(direct);
    }
    match node {
        Value::Array(arr) => {
            for item in arr {
                if let Some(hit) = deep_find_url(item, depth + 1) {
                    return Some(hit);
                }
            }
            None
        }
        Value::Object(map) => {
            for key in URL_KEYS {
                if let Some(v) = map.get(*key) {
                    if let Some(hit) = deep_find_url(v, depth + 1) {
                        return Some(hit);
                    }
                }
            }
            for key in CONTAINER_KEYS {
                if let Some(v) = map.get(*key) {
                    if let Some(hit) = deep_find_url(v, depth + 1) {
                        return Some(hit);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

fn accept_url(value: Option<String>, require_media: bool) -> Option<String> {
    let v = value?;
    if require_media {
        if is_direct_media(&v) { Some(v) } else { None }
    } else if looks_like_stream(&v) {
        Some(v)
    } else {
        None
    }
}

/// 从解析接口的响应里挖出真实播放地址。requireMedia=true 时必须有媒体后缀。
pub fn extract_url(body: &str, require_media: bool) -> Option<String> {
    let text = body.trim();
    if text.is_empty() {
        return None;
    }
    if let Some(hit) = accept_url(as_playable(text), require_media) {
        return Some(hit);
    }
    if let Ok(json) = parse_loose_json(text) {
        if let Some(hit) = accept_url(deep_find_url(&json, 0), require_media) {
            return Some(hit);
        }
    }
    if let Some(scanned) = scan_media_url(text) {
        return Some(scanned);
    }

    static PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        vec![
            Regex::new(r##"(?i)\bvar\s+main\s*=\s*['"]([^'"]+)['"]"##).unwrap(),
            Regex::new(r##"(?i)\bvar\s+url\s*=\s*['"]([^'"]+)['"]"##).unwrap(),
            Regex::new(r##"(?i)"url"\s*:\s*"([^"]+)""##).unwrap(),
            Regex::new(r##"(?i)'url'\s*:\s*'([^']+)'"##).unwrap(),
            Regex::new(r##"(?i)"playUrl"\s*:\s*"([^"]+)""##).unwrap(),
            Regex::new(r##"(?i)<video[^>]+src=["']([^"']+)["']"##).unwrap(),
            Regex::new(r##"(?i)<source[^>]+src=["']([^"']+)["']"##).unwrap(),
            Regex::new(r##"(?i)(?:src|url)\s*=\s*["'](https?:\\?\/\\?\/[^"']+)["']"##).unwrap(),
        ]
    });
    for re in PATTERNS.iter() {
        for caps in re.captures_iter(text) {
            if let Some(m) = caps.get(1) {
                if let Some(url) = accept_url(as_playable(m.as_str()), require_media) {
                    return Some(url);
                }
            }
        }
    }

    if let Some(caps) = PLAYER_AAAA_RE.captures(text) {
        if let Ok(data) = serde_json::from_str::<Value>(&caps[1]) {
            if let Some(hit) = accept_url(deep_find_url(&data, 0), require_media) {
                return Some(hit);
            }
        }
    }
    None
}

/// 判断响应本身是不是一个「去别处」的跳板（meta refresh / location.href 等）。
pub fn extract_redirect(body: &str, base: &str) -> Option<String> {
    let text = body.trim();
    if text.is_empty() {
        return None;
    }
    static PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        vec![
            Regex::new(r#"(?i)<meta[^>]+http-equiv=["']?refresh["']?[^>]*content=["'][^"']*?url=([^"';\s>]+)"#).unwrap(),
            Regex::new(r#"(?i)content=["'][^"']*?url=([^"';\s>]+)["'][^>]*http-equiv=["']?refresh"#).unwrap(),
            Regex::new(r#"(?i)(?:window\.)?location\.href\s*=\s*['"]([^'"]+)['"]"#).unwrap(),
            Regex::new(r#"(?i)(?:window\.)?location\.replace\(\s*['"]([^'"]+)['"]\)"#).unwrap(),
            Regex::new(r#"(?i)(?:window\.)?location\s*=\s*['"]([^'"]+)['"]"#).unwrap(),
        ]
    });
    let base_url = Url::parse(base).ok();
    for re in PATTERNS.iter() {
        let Some(caps) = re.captures(text) else { continue };
        let raw = unescape_url(&caps[1]);
        if !raw.to_lowercase().starts_with("http://") && !raw.to_lowercase().starts_with("https://") {
            continue;
        }
        if let Some(b) = base_url.as_ref() {
            if let Ok(resolved) = b.join(&raw) {
                let s = resolved.to_string();
                if s != base {
                    return Some(s);
                }
            }
        }
    }
    None
}

fn parse_type_of(item: &Value) -> i64 {
    let raw = get(item, "type");
    match raw {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(1.0) as i64,
        Some(Value::String(t)) => {
            let t = t.trim();
            if t.is_empty() {
                0
            } else {
                t.parse::<f64>().unwrap_or(1.0) as i64
            }
        }
        _ => 1,
    }
}

fn flags_of(item: &Value) -> Vec<String> {
    let ext = get(item, "ext");
    let raw = ext.and_then(|e| get(e, "flag"));
    match raw {
        Some(Value::Array(arr)) => arr
            .iter()
            .map(|v| jstr(v).trim().to_string())
            .filter(|s| !s.is_empty())
            .collect(),
        Some(Value::String(s)) => s
            .split(|c| c == ',' || c == '|')
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .collect(),
        _ => Vec::new(),
    }
}

fn empty_stat() -> Map<String, Value> {
    let mut m = obj();
    m.insert("ok".into(), Value::from(0));
    m.insert("fail".into(), Value::from(0));
    m.insert("lastOk".into(), Value::from(0));
    m.insert("lastMs".into(), Value::from(0));
    m
}

async fn config_parses(state: &AppState) -> Vec<Value> {
    let sources = state.sources.lock().await.clone();
    let cache = state.parsed_cache.lock().await;
    let mut out = Vec::new();
    for source in &sources {
        if !bool_or(source, "enabled", false) {
            continue;
        }
        let id = s_or(source, "id");
        if let Some(parsed) = cache.get(&id) {
            if let Some(arr) = get(parsed, "parses").and_then(|v| v.as_array()) {
                out.extend(arr.iter().cloned());
            }
        }
    }
    out
}

/// 配置里带的 + 本地自定义列表，去重后带上战绩。
async fn list_parses(state: &AppState) -> Vec<Value> {
    let stats = state.store.read(STATS, Value::Object(obj())).await;
    let custom = state.store.read(CUSTOM, Value::Array(Vec::new())).await;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();

    let mut push = |item: &Value, origin: &str, out: &mut Vec<Value>| {
        let url = s_or(item, "url").trim().to_string();
        if url.is_empty() || !seen.insert(url.clone()) {
            return;
        }
        let name = s_or(item, "name").trim().to_string();
        let mut m = obj();
        set_str(&mut m, "name", if name.is_empty() { url.clone() } else { name });
        m.insert("type".into(), Value::from(parse_type_of(item)));
        set_str(&mut m, "url", url.clone());
        if let Some(ext) = get(item, "ext") {
            if !ext.is_null() {
                m.insert("ext".into(), ext.clone());
            }
        }
        set_str(&mut m, "origin", origin.to_string());
        m.insert(
            "flags".into(),
            Value::Array(flags_of(item).into_iter().map(Value::String).collect()),
        );
        let stat = get(&stats, &url)
            .and_then(|v| v.as_object())
            .cloned()
            .unwrap_or_else(empty_stat);
        m.insert("stat".into(), Value::Object(stat));
        out.push(Value::Object(m));
    };

    for item in config_parses(state).await {
        push(&item, "config", &mut out);
    }
    if let Value::Array(arr) = custom {
        for item in arr {
            push(&item, "custom", &mut out);
        }
    }
    out
}

fn score_of(stat: &Value) -> f64 {
    let ok = get(stat, "ok").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let fail = get(stat, "fail").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let last_ms = get(stat, "lastMs").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let rate = (ok + 1.0) / (ok + fail + 2.0);
    let speed = if last_ms > 0.0 {
        0.0_f64.max(1.0 - last_ms.min(8000.0) / 8000.0)
    } else {
        0.5
    };
    rate * 2.0 + speed
}

fn order_parses(list: Vec<Value>, flag: Option<&str>, prefer: Option<&str>) -> Vec<Value> {
    let tier = |p: &Value| -> i64 {
        let name = s_or(p, "name");
        let url = s_or(p, "url");
        if let Some(pref) = prefer {
            if !pref.is_empty() && (name == pref || url == pref) {
                return 0;
            }
        }
        let flags: Vec<String> = get(p, "flags")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().map(jstr).collect())
            .unwrap_or_default();
        if !flags.is_empty() {
            if let Some(f) = flag {
                let low = f.to_lowercase();
                if flags.iter().any(|x| x.to_lowercase() == low) {
                    return 1;
                }
            }
            return 3;
        }
        2
    };
    let kind = |p: &Value| -> i64 {
        if parse_type_of(p) == 0 { 1 } else { 0 }
    };
    let mut out = list;
    out.sort_by(|a, b| {
        let t = tier(a).cmp(&tier(b));
        if t != std::cmp::Ordering::Equal {
            return t;
        }
        let k = kind(a).cmp(&kind(b));
        if k != std::cmp::Ordering::Equal {
            return k;
        }
        let sa = score_of(get(a, "stat").unwrap_or(&Value::Null));
        let sb = score_of(get(b, "stat").unwrap_or(&Value::Null));
        sb.partial_cmp(&sa).unwrap_or(std::cmp::Ordering::Equal)
    });
    out
}

fn headers_of(item: &Value) -> std::collections::HashMap<String, String> {
    let mut out = std::collections::HashMap::new();
    if let Some(h) = get(item, "ext").and_then(|e| get(e, "header")).and_then(|v| v.as_object()) {
        for (k, v) in h {
            if let Value::String(s) = v {
                out.insert(k.clone(), s.clone());
            }
        }
    }
    if !out.contains_key("Referer") {
        out.insert("Referer".into(), s_or(item, "url"));
    }
    out
}

fn attempt(name: &str, ok: bool, ms: i64, url: Option<String>, error: Option<String>) -> Value {
    let mut m = obj();
    set_str(&mut m, "name", name.to_string());
    m.insert("ok".into(), Value::Bool(ok));
    m.insert("ms".into(), Value::from(ms));
    if let Some(u) = url {
        set_str(&mut m, "url", u);
    }
    if let Some(e) = error {
        set_str(&mut m, "error", e);
    }
    Value::Object(m)
}

/// 从一个地址出发，跟着跳转、逐跳找播放地址。
async fn walk(
    start: &str,
    headers: std::collections::HashMap<String, String>,
    label: &str,
    strict: bool,
) -> Value {
    let started = now_ms();
    let mut current = start.to_string();
    for _hop in 0..MAX_HOPS {
        let api = current.clone();
        let res = match request(
            &api,
            RequestOptions {
                header: headers.clone(),
                timeout: Some(PARSE_TIMEOUT),
                ..Default::default()
            },
        )
        .await
        {
            Ok(r) => r,
            Err(e) => {
                return attempt(label, false, now_ms() - started, None, Some(e));
            }
        };
        let ms = now_ms() - started;
        if !res.final_url.is_empty() && res.final_url != api && is_direct_media(&res.final_url) {
            return attempt(label, true, ms, Some(res.final_url), None);
        }
        let text = decode_response(&res, None);
        if let Some(found) = extract_url(&text, strict) {
            if found != api {
                return attempt(label, true, ms, Some(found), None);
            }
        }
        let base = if res.final_url.is_empty() { &api } else { &res.final_url };
        let Some(next) = extract_redirect(&text, base) else { break };
        if next == api {
            break;
        }
        current = next;
    }
    let error = if current == start {
        "没有拿到可识别的播放地址"
    } else {
        "跟着跳转找了几跳，还是没拿到播放地址"
    };
    attempt(label, false, now_ms() - started, None, Some(error.to_string()))
}

/// 先自己读一遍播放页，很多分享页地址就明文写在里面。
async fn try_direct(target: &str) -> Value {
    let mut headers = std::collections::HashMap::new();
    if let Ok(parsed) = Url::parse(target) {
        headers.insert(
            "Referer".into(),
            format!("{}://{}/", parsed.scheme(), parsed.host_str().unwrap_or("")),
        );
    }
    walk(target, headers, DIRECT_LABEL, true).await
}

async fn try_parse(item: &Value, target: &str) -> Value {
    let url = s_or(item, "url");
    let name = s_or(item, "name");
    match build_parse_url(&url, target) {
        Ok(api) => walk(&api, headers_of(item), &name, false).await,
        Err(e) => attempt(&name, false, 0, None, Some(e)),
    }
}

async fn record_stat(state: &AppState, url: &str, a: &Value) {
    let mut stats = state.store.read(STATS, Value::Object(obj())).await;
    let Some(map) = stats.as_object_mut() else { return };
    let mut cur = map.get(url).and_then(|v| v.as_object()).cloned().unwrap_or_else(empty_stat);
    let ok = get(a, "ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let ms = get(a, "ms").and_then(|v| v.as_i64()).unwrap_or(0);
    if ok {
        let prev = cur.get("ok").and_then(|v| v.as_i64()).unwrap_or(0);
        cur.insert("ok".into(), Value::from(prev + 1));
        cur.insert("lastOk".into(), Value::from(now_ms()));
        cur.insert("lastMs".into(), Value::from(ms));
    } else {
        let prev = cur.get("fail").and_then(|v| v.as_i64()).unwrap_or(0);
        cur.insert("fail".into(), Value::from(prev + 1));
        if let Some(err) = get(a, "error") {
            cur.insert("lastError".into(), err.clone());
        }
    }
    map.insert(url.to_string(), Value::Object(cur));
    let _ = state.store.write(STATS, stats).await;
}

/// 把一个播放地址变成「真的能播的地址」。
pub async fn resolve_play_url(
    state: &AppState,
    raw_url: &str,
    options: &Value,
) -> Result<Value, String> {
    let url = raw_url.trim();
    if url.is_empty() {
        return Err("没有播放地址".into());
    }
    if is_direct_media(url) {
        let mut res = obj();
        res.insert("ok".into(), Value::Bool(true));
        set_str(&mut res, "url", url.to_string());
        res.insert("direct".into(), Value::Bool(true));
        res.insert("ms".into(), Value::from(0));
        res.insert("attempts".into(), Value::Array(Vec::new()));
        return Ok(Value::Object(res));
    }

    let list = list_parses(state).await;
    let started = now_ms();
    let mut attempts: Vec<Value> = Vec::new();

    let direct = try_direct(url).await;
    attempts.push(direct.clone());
    if get(&direct, "ok").and_then(|v| v.as_bool()).unwrap_or(false) {
        let hit = s_or(&direct, "url");
        if !hit.is_empty() {
            let mut res = obj();
            res.insert("ok".into(), Value::Bool(true));
            set_str(&mut res, "url", hit);
            res.insert("direct".into(), Value::Bool(false));
            set_str(&mut res, "parseName", s_or(&direct, "name"));
            res.insert("ms".into(), Value::from(now_ms() - started));
            res.insert("attempts".into(), Value::Array(attempts));
            return Ok(Value::Object(res));
        }
    }

    if list.is_empty() {
        let mut res = obj();
        res.insert("ok".into(), Value::Bool(false));
        set_str(&mut res, "url", String::new());
        res.insert("direct".into(), Value::Bool(false));
        res.insert("ms".into(), Value::from(now_ms() - started));
        res.insert("attempts".into(), Value::Array(attempts));
        set_str(
            &mut res,
            "error",
            "这个地址是网页而不是直链，播放页里也没找到播放地址，而配置里一条解析接口都没有".into(),
        );
        return Ok(Value::Object(res));
    }

    let flag = get(options, "flag").map(jstr).filter(|s| !s.is_empty());
    let prefer = get(options, "prefer").map(jstr).filter(|s| !s.is_empty());
    let ordered = order_parses(list, flag.as_deref(), prefer.as_deref());

    for item in ordered {
        if now_ms() - started > PARSE_BUDGET {
            attempts.push(attempt(
                &s_or(&item, "name"),
                false,
                0,
                None,
                Some("整体超时，没轮到这条".into()),
            ));
            continue;
        }
        let a = try_parse(&item, url).await;
        attempts.push(a.clone());
        record_stat(state, &s_or(&item, "url"), &a).await;
        if get(&a, "ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            let hit = s_or(&a, "url");
            if !hit.is_empty() {
                let mut res = obj();
                res.insert("ok".into(), Value::Bool(true));
                set_str(&mut res, "url", hit);
                res.insert("direct".into(), Value::Bool(false));
                set_str(&mut res, "parseName", s_or(&a, "name"));
                res.insert("ms".into(), Value::from(now_ms() - started));
                res.insert("attempts".into(), Value::Array(attempts));
                return Ok(Value::Object(res));
            }
        }
    }

    let reason = attempts
        .iter()
        .find_map(|a| get(a, "error").map(jstr).filter(|s| !s.is_empty()))
        .unwrap_or_else(|| "未知原因".into());
    let count = attempts.len();
    let mut res = obj();
    res.insert("ok".into(), Value::Bool(false));
    set_str(&mut res, "url", String::new());
    res.insert("direct".into(), Value::Bool(false));
    res.insert("ms".into(), Value::from(now_ms() - started));
    res.insert("attempts".into(), Value::Array(attempts));
    set_str(&mut res, "error", format!("{count} 条路子都没能换出地址（{reason}）"));
    Ok(Value::Object(res))
}
