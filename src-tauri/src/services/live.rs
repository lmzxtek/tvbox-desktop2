//! 电视直播源解析：M3U / TXT 内容解析、分组归一、内置频道、合并与缓存。
//! 与 src-main/services/live.ts 语义对齐。

use crate::env;
use crate::services::http::{fetch_text, is_http_url, RequestOptions};
use crate::services::util::{as_array, bool_or, get, i64_or, jstr, now_ms, obj, set_opt_str, set_str};
use crate::services::{settings, sources};
use crate::services::AppState;
use futures_util::stream::{self, StreamExt};
use regex::Regex;
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::HashSet;
use std::path::{Component, PathBuf};
use std::sync::atomic::Ordering as AtomicOrdering;
use std::sync::LazyLock;

/// 能直接当播放地址的写法（huya:// 与 douyin:// 是房间号，播放前才换成真地址）
static ADDRESS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(https?|rtmp|rtsp|rtp|udp|file|huya|douyin)://").unwrap());
static DECORATOR_HEAD_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[\s•·・*\-—]+").unwrap());
static DECORATOR_ALL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[「」【】《》\[\]（）()]").unwrap());
static UNGROUPED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(未分组|其他|其它|默认|default|undefined|null)$").unwrap());
static GENRE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)#genre#?").unwrap());
static M3U_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)#EXTM3U|#EXTINF").unwrap());
static ALIAS_GAME_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^游戏").unwrap());
static ALIAS_FILM_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^影视").unwrap());
static ALIAS_MIGU_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^咪咕").unwrap());

pub const BUILTIN_LIVE: &str = "游戏赛事,#genre#\ndanking直播,huya://10188\n";

const BUILTIN_SOURCE_NAME: &str = "内置自定义频道";
const BUILTIN_SOURCE_URL: &str = "builtin://custom";
const TTL: i64 = 10 * 60 * 1000;

fn strip_decorator(raw: &str) -> String {
    let s = DECORATOR_HEAD_RE.replace(raw, "");
    DECORATOR_ALL_RE.replace_all(&s, "").trim().to_string()
}

fn normalize_group(raw: &str) -> String {
    let name = strip_decorator(raw);
    if name.is_empty() || UNGROUPED_RE.is_match(&name) {
        return "其它".to_string();
    }
    if ALIAS_GAME_RE.is_match(&name) {
        return "游戏赛事".to_string();
    }
    if ALIAS_FILM_RE.is_match(&name) {
        return "影视轮播".to_string();
    }
    if ALIAS_MIGU_RE.is_match(&name) {
        return "咪咕移动".to_string();
    }
    name
}

fn channel(name: String, url: String, group: String, logo: Option<String>) -> Value {
    let mut m = obj();
    set_str(&mut m, "name", name);
    set_str(&mut m, "url", url);
    set_str(&mut m, "group", group);
    set_opt_str(&mut m, "logo", logo);
    Value::Object(m)
}

fn extinf_pick(attrs: &str, key: &str) -> String {
    let re = Regex::new(&format!(r#"(?i){}="([^"]*)""#, regex::escape(key)))
        .expect("valid extinf attribute regex");
    re.captures(attrs)
        .map(|c| c[1].trim().to_string())
        .unwrap_or_default()
}

fn parse_m3u(text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut pending: Option<(String, String, Option<String>)> = None;
    for raw_line in text.split('\n') {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF") {
            let body = rest.strip_prefix(':').unwrap_or(rest);
            let (attrs, label) = match body.rfind(',') {
                Some(comma) => (&body[..comma], body[comma + 1..].trim().to_string()),
                None => (body, String::new()),
            };
            let tvg_name = extinf_pick(attrs, "tvg-name");
            let name = if !tvg_name.is_empty() { tvg_name } else { label };
            let group = extinf_pick(attrs, "group-title");
            let logo = extinf_pick(attrs, "tvg-logo");
            pending = Some((name, group, if logo.is_empty() { None } else { Some(logo) }));
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Some((p_name, p_group, p_logo)) = pending.take() {
            let name = if p_name.is_empty() { line.to_string() } else { p_name };
            out.push(channel(name, line.to_string(), normalize_group(&p_group), p_logo));
        }
    }
    out.into_iter()
        .filter(|c| {
            !get(c, "url").map(jstr).unwrap_or_default().is_empty()
                && !get(c, "name").map(jstr).unwrap_or_default().is_empty()
        })
        .collect()
}

fn parse_txt(text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    let mut group = "其它".to_string();
    for raw_line in text.split('\n') {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with("//") {
            continue;
        }
        if GENRE_RE.is_match(line) {
            let head = line.split(',').next().unwrap_or("");
            group = normalize_group(head);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        let Some(idx) = line.find(',') else { continue };
        if idx == 0 {
            continue;
        }
        let name = line[..idx].trim().to_string();
        let url = line[idx + 1..].trim();
        if url.is_empty() {
            continue;
        }
        if ADDRESS_RE.is_match(url) {
            out.push(channel(name, url.to_string(), group.clone(), None));
            continue;
        }
        for piece in url.split('#') {
            let one = piece.trim();
            if !one.is_empty() {
                out.push(channel(name.clone(), one.to_string(), group.clone(), None));
            }
        }
    }
    out
}

/// 按内容判断格式：有 #EXTM3U / #EXTINF 就是 m3u，其余当 txt。
/// 返回 RawChannel 对象 {name, url, group, logo?}。
pub fn parse_live_content(text: &str) -> Vec<Value> {
    if M3U_RE.is_match(text) {
        parse_m3u(text)
    } else {
        parse_txt(text)
    }
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_uri_component(s: &str) -> Result<String, String> {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err("本地直播源路径无效".into());
            }
            let hi = hex_val(bytes[i + 1]).ok_or("本地直播源路径无效")?;
            let lo = hex_val(bytes[i + 2]).ok_or("本地直播源路径无效")?;
            out.push(hi * 16 + lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "本地直播源路径无效".into())
}

fn normalize_lexical(p: &PathBuf) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn resolve_path(raw: &str) -> PathBuf {
    let mut pb = PathBuf::from(raw);
    if !pb.is_absolute() {
        if let Ok(cwd) = std::env::current_dir() {
            pb = cwd.join(pb);
        }
    }
    normalize_lexical(&pb)
}

async fn read_source(url: &str, timeout: u64) -> Result<String, String> {
    if is_http_url(url) {
        return fetch_text(url, RequestOptions { timeout: Some(timeout), ..Default::default() }).await;
    }
    // 仅允许读取应用数据目录内的本地直播列表，防止订阅中的路径读取任意系统文件
    let lower = url.to_lowercase();
    let raw = if lower.starts_with("file:///") {
        &url[8..]
    } else if lower.starts_with("file://") {
        &url[7..]
    } else {
        url
    };
    let decoded = decode_uri_component(raw)?;
    let root = normalize_lexical(&env::user_data_dir());
    let resolved = resolve_path(&decoded);
    if !resolved.starts_with(&root) {
        return Err("本地直播源必须位于应用数据目录内".into());
    }
    tokio::fs::read_to_string(&resolved).await.map_err(|e| e.to_string())
}

fn compare_names(a: &str, b: &str) -> Ordering {
    // 近似 JS localeCompare('zh-CN')：按 Unicode 码点稳定排序（拉丁字母在前、汉字在后）
    a.cmp(b)
}

/// 合并同一频道的多条线路：同名频道收成一张卡，卡上列出来自哪些源。
fn merge_channels(raw: Vec<Value>) -> Vec<Value> {
    let mut by_name: Vec<Value> = Vec::new();
    for ch in raw {
        let name = get(&ch, "name").map(jstr).unwrap_or_default();
        let url = get(&ch, "url").map(jstr).unwrap_or_default();
        let source = get(&ch, "source").map(jstr).unwrap_or_default();
        let logo = get(&ch, "logo").and_then(|v| v.as_str()).map(|s| s.to_string());
        if let Some(hit) = by_name.iter_mut().find(|x| get(x, "name").map(jstr).unwrap_or_default() == name) {
            let exists = get(hit, "urls")
                .and_then(|v| v.as_array())
                .map(|arr| arr.iter().any(|u| get(u, "url").map(jstr).unwrap_or_default() == url))
                .unwrap_or(false);
            if !exists {
                let mut line = obj();
                set_str(&mut line, "url", url);
                set_str(&mut line, "source", source);
                if let Some(arr) = hit.as_object_mut().and_then(|m| m.get_mut("urls")).and_then(|v| v.as_array_mut()) {
                    arr.push(Value::Object(line));
                }
            }
            let missing_logo = get(hit, "logo").map(jstr).unwrap_or_default().is_empty();
            if missing_logo {
                if let Some(l) = logo {
                    set_opt_str(hit.as_object_mut().expect("channel object"), "logo", Some(l));
                }
            }
            continue;
        }
        let mut entry = obj();
        set_str(&mut entry, "name", name);
        set_str(&mut entry, "group", get(&ch, "group").map(jstr).unwrap_or_default());
        set_opt_str(&mut entry, "logo", logo);
        let mut line = obj();
        set_str(&mut line, "url", url);
        set_str(&mut line, "source", source);
        entry.insert("urls".into(), Value::Array(vec![Value::Object(line)]));
        by_name.push(Value::Object(entry));
    }

    let mut groups: Vec<(String, Vec<Value>)> = Vec::new();
    for ch in by_name {
        let group = get(&ch, "group").map(jstr).unwrap_or_default();
        if let Some((_, channels)) = groups.iter_mut().find(|(name, _)| *name == group) {
            channels.push(ch);
        } else {
            groups.push((group, vec![ch]));
        }
    }
    for (_, channels) in &mut groups {
        channels.sort_by(|a, b| {
            compare_names(
                &get(a, "name").map(jstr).unwrap_or_default(),
                &get(b, "name").map(jstr).unwrap_or_default(),
            )
        });
    }
    groups.sort_by(|(an, ac), (bn, bc)| {
        if an == "其它" {
            return Ordering::Greater;
        }
        if bn == "其它" {
            return Ordering::Less;
        }
        bc.len().cmp(&ac.len()).then_with(|| compare_names(an, bn))
    });

    groups
        .into_iter()
        .map(|(name, channels)| {
            let mut m = obj();
            set_str(&mut m, "name", name);
            m.insert("channels".into(), Value::Array(channels));
            Value::Object(m)
        })
        .collect()
}

/// 从所有启用配置源里收集 lives，并去重。
fn collect_live_sources(parsed: &[Value]) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for config in parsed {
        for live in as_array(get(config, "lives")) {
            let url = get(&live, "url").map(jstr).unwrap_or_default().trim().to_string();
            if url.is_empty() || !seen.insert(url.clone()) {
                continue;
            }
            let name = get(&live, "name").map(jstr).unwrap_or_default();
            let mut m = obj();
            set_str(&mut m, "name", if name.is_empty() { url.clone() } else { name });
            set_str(&mut m, "url", url);
            out.push(Value::Object(m));
        }
    }
    out
}

pub fn clear_live_cache(state: &AppState) {
    match state.live_cache.try_lock() {
        Ok(mut guard) => *guard = None,
        Err(_) => {
            // 有 load_live 正在持锁：generation 递增已足以让旧结果不写回缓存，
            // 仍排队清一次缓存确保后续读取立即失效。
            let st = state.clone();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                handle.spawn(async move {
                    *st.live_cache.lock().await = None;
                });
            }
        }
    }
    state.live_generation.fetch_add(1, AtomicOrdering::SeqCst);
}

pub async fn load_live(state: &AppState, force: bool) -> Result<Value, String> {
    if !force {
        if let Some((at, result)) = state.live_cache.lock().await.as_ref() {
            if now_ms() - at < TTL {
                return Ok(result.clone());
            }
        }
    }

    let gen = state.live_generation.load(AtomicOrdering::SeqCst);

    let list = sources::list_sources(state).await?;
    let parsed: Vec<Value> = list
        .into_iter()
        .filter(|s| bool_or(s, "enabled", false))
        .filter_map(|s| get(&s, "id").map(jstr).and_then(|id| sources::get_parsed(state, &id)))
        .collect();
    let live_sources = collect_live_sources(&parsed);

    let settings = settings::get_settings(state).await;
    let timeout = i64_or(&settings, "timeout", 20).max(1) as u64;
    let mut stats: Vec<Value> = Vec::new();
    let mut all: Vec<Value> = Vec::new();

    let builtin = parse_live_content(BUILTIN_LIVE);
    let builtin_count = builtin.len();
    for mut ch in builtin {
        if let Some(m) = ch.as_object_mut() {
            set_str(m, "source", BUILTIN_SOURCE_NAME.to_string());
        }
        all.push(ch);
    }
    let mut bs = obj();
    set_str(&mut bs, "name", BUILTIN_SOURCE_NAME.to_string());
    set_str(&mut bs, "url", BUILTIN_SOURCE_URL.to_string());
    bs.insert("channels".into(), Value::from(builtin_count as i64));
    stats.push(Value::Object(bs));

    let outcomes = stream::iter(live_sources)
        .map(|source| async move {
            let name = get(&source, "name").map(jstr).unwrap_or_default();
            let url = get(&source, "url").map(jstr).unwrap_or_default();
            match read_source(&url, timeout).await {
                Ok(text) => {
                    let channels = parse_live_content(&text);
                    if channels.is_empty() {
                        let mut st = source.clone();
                        if let Some(m) = st.as_object_mut() {
                            m.insert("channels".into(), Value::from(0));
                            set_str(m, "error", "没有解析出任何频道，格式可能不兼容".to_string());
                        }
                        (Vec::new(), st)
                    } else {
                        let count = channels.len();
                        let mut tagged = Vec::with_capacity(count);
                        for mut ch in channels {
                            if let Some(m) = ch.as_object_mut() {
                                set_str(m, "source", name.clone());
                            }
                            tagged.push(ch);
                        }
                        let mut st = source.clone();
                        if let Some(m) = st.as_object_mut() {
                            m.insert("channels".into(), Value::from(count as i64));
                        }
                        (tagged, st)
                    }
                }
                Err(err) => {
                    let mut st = source.clone();
                    if let Some(m) = st.as_object_mut() {
                        m.insert("channels".into(), Value::from(0));
                        set_str(m, "error", err);
                    }
                    (Vec::new(), st)
                }
            }
        })
        .buffer_unordered(16)
        .collect::<Vec<_>>()
        .await;

    for (channels, st) in outcomes {
        all.extend(channels);
        stats.push(st);
    }

    let total = all.len();
    let groups = merge_channels(all);
    let mut result = obj();
    result.insert("groups".into(), Value::Array(groups));
    result.insert("total".into(), Value::from(total as i64));
    result.insert("sources".into(), Value::Array(stats));
    let result = Value::Object(result);

    if gen == state.live_generation.load(AtomicOrdering::SeqCst) {
        *state.live_cache.lock().await = Some((now_ms(), result.clone()));
    }
    Ok(result)
}
