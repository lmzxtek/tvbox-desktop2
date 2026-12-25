//! 配置解析与订阅格式适配：兼容 TVBox / LibreTV / LunaTV / NextTV / 裸数组。

use crate::services::http::{fetch_json, RequestOptions};
use crate::services::util::{as_array, bool_or, get, jstr, num_or, obj, set_opt_str, set_str};
use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::LazyLock;

pub fn is_t4(site: &Value) -> bool {
    matches!(get(site, "type"), Some(Value::String(s)) if s == "t4")
}

pub fn site_type_num(site: &Value) -> Option<i64> {
    match get(site, "type") {
        Some(Value::Number(n)) => n.as_i64(),
        Some(Value::String(s)) => s.parse::<i64>().ok(),
        _ => None,
    }
}

pub fn is_spider_site(site: &Value) -> bool {
    is_t4(site)
}

pub fn is_cms_site(site: &Value) -> bool {
    matches!(site_type_num(site), Some(3) | Some(4))
}

fn pick_url(item: &Value) -> String {
    for k in ["url", "api", "apiUrl", "baseUrl"] {
        let v = get(item, k).map(jstr).unwrap_or_default();
        if !v.trim().is_empty() {
            return v.trim().to_string();
        }
    }
    String::new()
}

fn pick_name(item: &Value) -> String {
    for k in ["name", "title", "siteName"] {
        let v = get(item, k).map(jstr).unwrap_or_default();
        if !v.trim().is_empty() {
            return v.trim().to_string();
        }
    }
    String::new()
}

fn pick_key(item: &Value, fallback: Option<&str>) -> String {
    for k in ["key", "id"] {
        let v = get(item, k).map(jstr).unwrap_or_default();
        if !v.trim().is_empty() {
            return v.trim().to_string();
        }
    }
    fallback.unwrap_or("").to_string()
}

fn is_enabled_allow(item: &Value) -> bool {
    match item {
        Value::String(_) => true,
        Value::Object(_) => {
            bool_or(item, "enabled", true)
                && !bool_or(item, "disabled", false)
                && get(item, "status").and_then(|v| v.as_i64()) != Some(0)
        }
        _ => false,
    }
}

/// 把任意订阅数据探测并适配成 TVBox 标准结构。
/// 返回 (sites_raw, lives_raw, name, notice, format)。
pub fn adapt_subscription_data(input: &Value) -> Result<(Vec<Value>, Vec<Value>, String, String, &'static str), String> {
    let err = |msg: &str| format!("订阅格式错误：{msg}");
    if let Value::String(text) = input {
        let parsed = serde_json::from_str::<Value>(text).map_err(|_| err("订阅内容不是有效的 JSON"))?;
        return adapt_subscription_data(&parsed);
    }
    // JS 里数组也是 object，裸数组走第 5 步兜底
    let raw = match input {
        Value::Object(m) => m.clone(),
        Value::Array(_) => Map::new(),
        _ => return Err(err("订阅内容不是有效的 JSON 对象")),
    };

    let name = raw.get("name").map(jstr).unwrap_or_default();
    let notice = raw.get("notice").map(jstr).unwrap_or_default();

    // 1. TVBox 标准
    if let Some(Value::Array(sites)) = raw.get("sites") {
        let lives = match raw.get("lives") { Some(Value::Array(a)) => a.clone(), _ => Vec::new() };
        return Ok((sites.clone(), lives, name, notice, "tvbox"));
    }

    // 2. LibreTV
    if let Some(Value::Array(sources)) = raw.get("sources") {
        let mut sites_raw = Vec::new();
        for item in sources.iter().filter(|x| is_enabled_allow(x)) {
            let url = pick_url(item);
            if url.is_empty() { continue; }
            let mut m = obj();
            set_str(&mut m, "name", pick_name(item));
            set_str(&mut m, "key", pick_key(item, Some(&url)));
            set_str(&mut m, "api", url);
            m.insert("type".into(), Value::from(3));
            if let Some(detail) = get(item, "detail") { m.insert("detail".into(), detail.clone()); }
            sites_raw.push(Value::Object(m));
        }
        if sites_raw.is_empty() {
            return Err(err("LibreTV 订阅未包含任何可用点播源"));
        }
        let mut lives_raw = Vec::new();
        if let Some(Value::Array(ls)) = raw.get("liveSources") {
            for item in ls.iter().filter(|x| is_enabled_allow(x)) {
                let url = pick_url(item);
                if url.is_empty() { continue; }
                let mut m = obj();
                set_str(&mut m, "name", pick_name(item));
                set_str(&mut m, "url", url);
                set_opt_str(&mut m, "epg", get(item, "epg").map(jstr).filter(|x| !x.is_empty()));
                lives_raw.push(Value::Object(m));
            }
        }
        return Ok((sites_raw, lives_raw, name, notice, "libretv"));
    }

    // 3. LunaTV / DecoTV
    if let Some(Value::Object(api_site)) = raw.get("api_site") {
        let mut sites_raw = Vec::new();
        for (key, item) in api_site {
            if !is_enabled_allow(item) { continue; }
            let url = get(item, "api").or_else(|| get(item, "url")).map(jstr).unwrap_or_default();
            let url = url.trim().to_string();
            if url.is_empty() { continue; }
            let mut m = obj();
            let name = pick_name(item);
            set_str(&mut m, "name", if name.is_empty() { key.clone() } else { name });
            set_str(&mut m, "key", pick_key(item, Some(key)));
            set_str(&mut m, "api", url);
            m.insert("type".into(), Value::from(3));
            set_opt_str(&mut m, "detail", get(item, "detail").map(jstr).filter(|x| !x.is_empty()));
            sites_raw.push(Value::Object(m));
        }
        if sites_raw.is_empty() {
            return Err(err("LunaTV 订阅未包含任何可用点播源"));
        }
        return Ok((sites_raw, Vec::new(), name, notice, "lunatv"));
    }

    // 4. NextTV
    if let Some(Value::Array(vs)) = raw.get("videoSources") {
        let mut sites_raw = Vec::new();
        for item in vs.iter().filter(|x| is_enabled_allow(x)) {
            let url = pick_url(item);
            if url.is_empty() { continue; }
            let mut m = obj();
            set_str(&mut m, "name", pick_name(item));
            set_str(&mut m, "key", pick_key(item, Some(&url)));
            set_str(&mut m, "api", url);
            m.insert("type".into(), Value::from(3));
            sites_raw.push(Value::Object(m));
        }
        if sites_raw.is_empty() {
            return Err(err("NextTV 订阅未包含任何可用点播源"));
        }
        return Ok((sites_raw, Vec::new(), name, String::new(), "nexttv"));
    }

    // 5. 裸数组兜底
    if let Value::Array(arr) = input {
        let mut sites_raw = Vec::new();
        for item in arr.iter().filter(|x| is_enabled_allow(x)) {
            let url = match item {
                Value::String(s) => s.trim().to_string(),
                other => pick_url(other),
            };
            if url.is_empty() { continue; }
            let mut m = obj();
            if let Value::String(_) = item {
                set_str(&mut m, "key", url.clone());
            } else {
                set_str(&mut m, "name", pick_name(item));
                set_str(&mut m, "key", pick_key(item, Some(&url)));
            }
            set_str(&mut m, "api", url);
            m.insert("type".into(), Value::from(3));
            sites_raw.push(Value::Object(m));
        }
        if sites_raw.is_empty() {
            return Err(err("裸数组订阅未包含任何可用源"));
        }
        return Ok((sites_raw, Vec::new(), String::new(), String::new(), "array"));
    }

    Err(err("未识别的订阅格式：需要 sites、sources、api_site、videoSources 或源数组"))
}

static STRING_TYPE_MAP: LazyLock<Vec<(&'static str, Value)>> = LazyLock::new(|| {
    vec![
        ("cms", Value::from(3)), ("maccms", Value::from(3)), ("apple", Value::from(3)),
        ("apples", Value::from(3)), ("苹果cms", Value::from(3)),
        ("api", Value::from(4)), ("json", Value::from(4)),
        ("html", Value::from(1)), ("web", Value::from(1)), ("rule", Value::from(1)),
        ("rules", Value::from(1)), ("page", Value::from(1)),
        ("spider", Value::from(0)), ("jar", Value::from(0)), ("aggregate", Value::from(0)),
        ("other", Value::from(2)), ("t4", Value::String("t4".into())),
    ]
});

fn short_hash_js(input: &str) -> String {
    // JS 版 shortHash 按 UTF-16 code unit 迭代
    let mut h: u32 = 0x811c9dc5;
    for unit in input.encode_utf16() {
        h ^= unit as u32;
        h = h.wrapping_mul(0x01000193);
    }
    format!("{:x}", h)
}

fn parse_ext_object(raw_ext: Option<&Value>) -> Option<Map<String, Value>> {
    match raw_ext {
        Some(Value::Object(m)) => Some(m.clone()),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.starts_with('{') {
                serde_json::from_str::<Value>(t).ok().and_then(|v| v.as_object().cloned())
            } else {
                None
            }
        }
        _ => None,
    }
}

fn normalize_api(raw: &str) -> String {
    let api = raw.trim();
    if api.is_empty() { return String::new(); }
    static HTTP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^https?://").unwrap());
    static SCHEME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(proxy|file|assets|clan|to)`?://").unwrap());
    static CSP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^csp_|\.js$").unwrap());
    static BARE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[\w.-]+\.[a-z]{2,}").unwrap());
    if HTTP.is_match(api) || SCHEME.is_match(api) || CSP.is_match(api) {
        return api.to_string();
    }
    if BARE.is_match(api) {
        return format!("https://{api}");
    }
    api.to_string()
}

fn resolve_spider_classification(raw_type: Option<&Value>, api: &str, rules: Option<&Value>) -> (Value, Option<String>) {
    let api_lower = api.trim().to_lowercase();
    let type_key = match raw_type {
        Some(Value::String(s)) => s.trim().to_lowercase(),
        _ => String::new(),
    };
    static UNSUPPORTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(csp_|netdisk_spider|netdisk|pan|js_spider|js)$").unwrap());
    static JS_API: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.js(\?|$)").unwrap());
    if UNSUPPORTED.is_match(&type_key) || api_lower.starts_with("csp_") || JS_API.is_match(&api_lower) {
        return (Value::from(2), Some("该站点依赖网盘蜘蛛或外置 JS 规则，当前版本已移除此功能".into()));
    }
    if type_key == "t4" {
        return (Value::String("t4".into()), None);
    }
    if let Some(Value::Number(n)) = raw_type {
        if let Some(i) = n.as_i64() {
            if (0..=4).contains(&i) {
                return (Value::from(i), None);
            }
        }
    }
    if !type_key.is_empty() {
        for (k, v) in STRING_TYPE_MAP.iter() {
            if *k == type_key {
                return (v.clone(), None);
            }
        }
        if let Ok(num) = type_key.parse::<i64>() {
            if (0..=4).contains(&num) {
                return (Value::from(num), None);
            }
        }
        return (Value::from(2), None);
    }
    if let Some(r) = rules {
        if get(r, "list").is_some() || get(r, "search").is_some() {
            return (Value::from(1), None);
        }
    }
    static CMS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)provide/vod|api\.php|/vod/").unwrap());
    if CMS.is_match(api) {
        return (Value::from(3), None);
    }
    if !api.is_empty() {
        return (Value::from(4), None);
    }
    (Value::from(2), None)
}

fn normalize_rules(raw: Option<&Value>) -> Option<Value> {
    let r = raw?.as_object()?;
    let pick = |keys: &[&str]| -> Option<String> {
        for k in keys {
            if let Some(Value::String(s)) = r.get(*k) {
                if !s.trim().is_empty() {
                    return Some(s.trim().to_string());
                }
            }
        }
        None
    };
    let pairs = [
        ("list", pick(&["list", "vodList", "listRule"])),
        ("name", pick(&["name", "vodName", "title"])),
        ("link", pick(&["link", "vodLink", "href"])),
        ("pic", pick(&["pic", "vodPic", "image"])),
        ("remarks", pick(&["remarks", "vodRemarks", "note"])),
        ("search", pick(&["search", "searchUrl"])),
        ("detailName", pick(&["detailName"])),
        ("detailContent", pick(&["detailContent", "content"])),
        ("playList", pick(&["playList", "playFrom"])),
        ("playItem", pick(&["playItem", "playUrl"])),
    ];
    let mut m = obj();
    for (k, v) in pairs {
        if let Some(v) = v { set_str(&mut m, k, v); }
    }
    if m.is_empty() { None } else { Some(Value::Object(m)) }
}

pub fn normalize_site(input: &Value, ctx: &Map<String, Value>) -> Option<Value> {
    if !input.is_object() { return None; }
    let name = get(input, "name").or_else(|| get(input, "title")).map(jstr).unwrap_or_default();
    let name = name.trim().to_string();
    let api_raw = get(input, "api")
        .or_else(|| get(input, "url"))
        .or_else(|| get(input, "ext").and_then(|e| get(e, "api")))
        .map(jstr).unwrap_or_default();
    let api = normalize_api(&api_raw);
    if name.is_empty() && api.is_empty() {
        return None;
    }
    let ext_obj = parse_ext_object(get(input, "ext"));
    let rules = normalize_rules(get(input, "rules").or_else(|| ext_obj.as_ref().and_then(|m| m.get("rules")).map(|v| v)));
    let key = get(input, "key")
        .or_else(|| get(input, "id"))
        .map(jstr).unwrap_or_default();
    let key = if key.trim().is_empty() {
        format!("csp_{}", short_hash_js(&format!("{name}|{api}")))
    } else {
        key.trim().to_string()
    };
    let (site_type, unsupported) = resolve_spider_classification(
        get(input, "type"), &api, rules.as_ref()
    );

    let mut header = obj();
    if let Some(defaults) = ctx.get("defaults") {
        if let Some(h) = get(defaults, "header").and_then(|x| x.as_object()) {
            for (k, v) in h { header.insert(k.clone(), v.clone()); }
        }
    }
    if let Some(h) = get(input, "header").and_then(|x| x.as_object()) {
        for (k, v) in h { header.insert(k.clone(), v.clone()); }
    }
    let default_timeout = ctx.get("defaults")
        .and_then(|d| get(d, "timeout"))
        .and_then(|v| v.as_f64())
        .map(|v| v as i64)
        .filter(|v| *v > 0);
    let timeout = get(input, "timeout")
        .and_then(|v| v.as_i64())
        .filter(|v| *v > 0)
        .or(default_timeout);

    let mut site = obj();
    let display_name = if name.is_empty() { key.clone() } else { name };
    set_str(&mut site, "key", key);
    set_str(&mut site, "name", display_name);
    site.insert("type".into(), site_type.clone());
    set_str(&mut site, "api", api.clone());
    if let Some(Value::String(s)) = get(input, "ext") {
        set_str(&mut site, "ext", s.clone());
    } else if let Some(e) = get(input, "ext") {
        if !e.is_null() {
            site.insert("ext".into(), Value::String(e.to_string()));
        }
    }
    if let Some(Value::String(jar)) = get(input, "jar") {
        set_str(&mut site, "jar", jar.clone());
    }
    let searchable = bool_or(input, "searchable", true);
    let quick = bool_or(input, "quickSearch", searchable);
    site.insert("searchable".into(), Value::Bool(searchable));
    site.insert("quickSearch".into(), Value::Bool(quick));
    let site_val = Value::Object(site.clone());
    site.insert("filterable".into(), Value::Bool(bool_or(input, "filterable", is_cms_site(&site_val) || is_t4(&site_val))));
    let pt = num_or(input, "playerType", 1.0) as i64;
    site.insert("playerType".into(), Value::from(if pt == 0 { 1 } else { pt }));
    if let Some(Value::Array(cats)) = get(input, "categories") {
        site.insert("categories".into(), Value::Array(cats.iter().cloned().map(|v| Value::String(jstr(&v))).collect()));
    }
    if let Some(style) = get(input, "style").and_then(|x| x.as_object()) {
        let mut sm = obj();
        if let Some(t) = style.get("type") { sm.insert("type".into(), t.clone()); }
        if let Some(r) = style.get("ratio").and_then(|v| v.as_f64()).filter(|v| *v != 0.0) {
            sm.insert("ratio".into(), Value::from(r));
        }
        site.insert("style".into(), Value::Object(sm));
    }
    if !header.is_empty() {
        site.insert("header".into(), Value::Object(header));
    }
    if let Some(t) = timeout {
        site.insert("timeout".into(), Value::from(t));
    }
    set_str(&mut site, "sourceId", ctx.get("sourceId").map(jstr).unwrap_or_default());
    set_str(&mut site, "sourceName", ctx.get("sourceName").map(jstr).unwrap_or_default());
    site.insert("enabled".into(), Value::Bool(bool_or(input, "enabled", true)));
    if let Some(r) = rules {
        site.insert("rules".into(), r);
    }

    static SCHEME_PREFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(proxy|assets|file|clan|to):").unwrap());
    let reason = if let Some(u) = unsupported {
        Some(u)
    } else if is_t4(&site_val) {
        if !api.to_lowercase().starts_with("http://") && !api.to_lowercase().starts_with("https://") {
            Some("T4 站点需要 http(s):// 接口地址".to_string())
        } else { None }
    } else if api.is_empty() || SCHEME_PREFIX.is_match(&api) {
        Some("该站点依赖内置 Spider 或本地资源，桌面端无法直接请求".to_string())
    } else if site_type_num(&site_val) == Some(0) {
        Some("需要配套 Spider（jar/dex），桌面端无法运行".to_string())
    } else if site_type_num(&site_val) == Some(2) {
        Some("未知站点类型，暂不支持".to_string())
    } else {
        None
    };
    if let Some(reason) = reason {
        set_str(&mut site, "unsupported", reason);
        site.insert("searchable".into(), Value::Bool(false));
        site.insert("quickSearch".into(), Value::Bool(false));
    }
    Some(Value::Object(site))
}

fn normalize_parses(raw: Option<&Value>) -> Vec<Value> {
    let Some(Value::Array(arr)) = raw else { return Vec::new() };
    arr.iter().filter_map(|item| {
        let url = get(item, "url").map(jstr).unwrap_or_default();
        let url = url.trim().to_string();
        if url.is_empty() { return None; }
        let mut m = obj();
        let parsed_name = get(item, "name").map(jstr).unwrap_or_default();
        set_str(&mut m, "name", if parsed_name.trim().is_empty() { "未命名解析".to_string() } else { parsed_name });
        let t = num_or(item, "type", 1.0) as i64;
        m.insert("type".into(), Value::from(if t == 0 { 1 } else { t }));
        set_str(&mut m, "url", url);
        if let Some(ext) = get(item, "ext") {
            if !ext.is_null() { m.insert("ext".into(), ext.clone()); }
        }
        Some(Value::Object(m))
    }).collect()
}

fn normalize_lives(raw: Option<&Value>) -> Vec<Value> {
    let Some(Value::Array(arr)) = raw else { return Vec::new() };
    static SCHEME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(proxy|assets|clan|file|to):").unwrap());
    let mut out = Vec::new();
    for item in arr {
        match item {
            Value::String(s) => {
                let mut m = obj();
                set_str(&mut m, "name", "直播源".into());
                m.insert("type".into(), Value::from(0));
                set_str(&mut m, "url", s.clone());
                out.push(Value::Object(m));
            }
            other => {
                let url = get(other, "url").map(jstr).unwrap_or_default();
                let url = url.trim().to_string();
                if url.is_empty() || SCHEME.is_match(&url) { continue; }
                let mut m = obj();
                let live_name = get(other, "name").map(jstr).unwrap_or_default();
                set_str(&mut m, "name", if live_name.trim().is_empty() { "直播源".into() } else { live_name });
                if let Some(t) = get(other, "type") { m.insert("type".into(), t.clone()); }
                else { m.insert("type".into(), Value::from(0)); }
                set_str(&mut m, "url", url);
                if let Some(epg) = get(other, "epg").map(jstr).filter(|s| !s.is_empty()) {
                    set_str(&mut m, "epg", epg);
                }
                out.push(Value::Object(m));
            }
        }
    }
    out
}

fn normalize_header_rules(raw: Option<&Value>) -> Vec<Value> {
    let Some(Value::Array(arr)) = raw else { return Vec::new() };
    arr.iter().filter_map(|item| {
        let host = get(item, "host").map(jstr).unwrap_or_default();
        let header = get(item, "header")?.as_object()?;
        if host.is_empty() { return None; }
        let mut m = obj();
        set_str(&mut m, "host", host);
        m.insert("header".into(), Value::Object(header.clone()));
        Some(Value::Object(m))
    }).collect()
}

/// 把任意一份配置 JSON 归一化成内部 ParsedConfig。
pub fn parse_config(raw_input: &Value, ctx: &Map<String, Value>) -> Result<Value, String> {
    let (adapted_sites, adapted_lives, adapted_name, adapted_notice, _) = adapt_subscription_data(raw_input)?;
    let root = raw_input.as_object();
    let mut raw = match root {
        Some(m) => m.clone(),
        None => obj(),
    };
    raw.insert("sites".into(), Value::Array(adapted_sites));
    raw.insert("lives".into(), Value::Array(adapted_lives));
    let raw_val = Value::Object(raw.clone());
    let ext = get(&raw_val, "tvboxDesktop").cloned().unwrap_or_else(|| Value::Object(obj()));
    let settings = get(&raw_val, "settings").cloned().unwrap_or_else(|| Value::Object(obj()));

    let mut defaults = obj();
    let t = get(&ext, "timeout").or_else(|| get(&settings, "timeout"))
        .or_else(|| ctx.get("defaults").and_then(|d| get(d, "timeout")))
        .and_then(|v| v.as_i64()).filter(|v| *v > 0);
    if let Some(timeout) = t { defaults.insert("timeout".into(), Value::from(timeout)); }
    let mut header = obj();
    if let Some(h) = ctx.get("defaults").and_then(|d| get(d, "header")).and_then(|x| x.as_object()) {
        for (k, v) in h { header.insert(k.clone(), v.clone()); }
    }
    if let Some(h) = get(&raw_val, "header").and_then(|x| x.as_object()) {
        for (k, v) in h { header.insert(k.clone(), v.clone()); }
    }
    if !header.is_empty() { defaults.insert("header".into(), Value::Object(header)); }
    let mut site_ctx = ctx.clone();
    site_ctx.insert("defaults".into(), Value::Object(defaults));

    let mut seen = HashSet::new();
    let mut sites = Vec::new();
    for item in as_array(get(&raw_val, "sites")) {
        if let Some(site) = normalize_site(&item, &site_ctx) {
            let key = get(&site, "key").map(jstr).unwrap_or_default();
            if seen.insert(key) { sites.push(site); }
        }
    }

    let mut out = obj();
    let cfg_name = get(&raw_val, "name").or_else(|| get(&ext, "name"))
        .map(jstr).unwrap_or_default();
    let final_name = if !cfg_name.is_empty() {
        cfg_name
    } else if !adapted_name.is_empty() {
        adapted_name
    } else {
        let ctx_name = ctx.get("sourceName").map(jstr).unwrap_or_default();
        if ctx_name.is_empty() { "未命名配置".into() } else { ctx_name }
    };
    set_str(&mut out, "name", final_name);
    let notice = get(&raw_val, "notice").map(jstr).unwrap_or(adapted_notice);
    set_opt_str(&mut out, "notice", Some(notice).filter(|x| !x.is_empty()));
    out.insert("sites".into(), Value::Array(sites));
    out.insert("parses".into(), Value::Array(normalize_parses(get(&raw_val, "parses"))));
    out.insert("lives".into(), Value::Array(normalize_lives(get(&raw_val, "lives"))));
    out.insert("flags".into(), Value::Array(as_array(get(&raw_val, "flags")).into_iter().map(|v| Value::String(jstr(&v))).collect()));
    out.insert("headers".into(), Value::Array(normalize_header_rules(
        get(&raw_val, "headers").or_else(|| get(&settings, "headers"))
    )));
    for key in ["theme", "externalPlayer", "home"] {
        if let Some(v) = get(&raw_val, key).or_else(|| get(&ext, key)) {
            if !v.is_null() { out.insert(key.into(), v.clone()); }
        }
    }
    out.insert("raw".into(), raw_input.clone());
    Ok(Value::Object(out))
}

pub async fn load_config_source(
    source: &Map<String, Value>,
    timeout: u64,
) -> Result<Value, String> {
    let url = source.get("url").map(jstr).unwrap_or_default();
    let kind = source.get("kind").map(jstr).unwrap_or_default();
    let json: Value = if kind == "file" {
        let text = tokio::fs::read_to_string(&url).await.map_err(|e| e.to_string())?;
        let text = text.trim_start_matches('\u{feff}');
        serde_json::from_str(text).map_err(|e| format!("本地配置文件 JSON 无效：{e}"))?
    } else {
        fetch_json(&url, RequestOptions { timeout: Some(timeout), ..Default::default() }).await?
    };
    let mut ctx = obj();
    if let Some(id) = source.get("id") { ctx.insert("sourceId".into(), id.clone()); }
    if let Some(name) = source.get("name") { ctx.insert("sourceName".into(), name.clone()); }
    let mut defaults = obj();
    defaults.insert("timeout".into(), Value::from(timeout));
    ctx.insert("defaults".into(), Value::Object(defaults));
    parse_config(&json, &ctx)
}
