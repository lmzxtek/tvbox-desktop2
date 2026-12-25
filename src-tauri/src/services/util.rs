//! 通用工具：JSON 访问、时间、并发池、字符串归一化。

use futures_util::stream::{self, StreamExt};
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn obj() -> Map<String, Value> {
    Map::new()
}

pub fn get<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    v.as_object().and_then(|m| m.get(key))
}

pub fn jstr(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        _ => v.to_string(),
    }
}

pub fn s(v: Option<&Value>) -> String {
    v.map(jstr).unwrap_or_default()
}

pub fn s_or(v: &Value, key: &str) -> String {
    get(v, key).map(jstr).unwrap_or_default()
}

/// 兼容 JS 的 Number(x) || fallback：0 / NaN 视为缺省。
pub fn num_or(v: &Value, key: &str, fallback: f64) -> f64 {
    match get(v, key) {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(x) if x != 0.0 && x.is_finite() => x,
            _ => fallback,
        },
        Some(Value::String(t)) => t.trim().parse::<f64>().ok().filter(|x| *x != 0.0).unwrap_or(fallback),
        _ => fallback,
    }
}

pub fn i64_or(v: &Value, key: &str, fallback: i64) -> i64 {
    match get(v, key) {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(fallback),
        Some(Value::String(t)) => t.trim().parse::<i64>().unwrap_or(fallback),
        _ => fallback,
    }
}

pub fn bool_or(v: &Value, key: &str, fallback: bool) -> bool {
    match get(v, key) {
        None | Some(Value::Null) => fallback,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|x| x != 0.0).unwrap_or(fallback),
        Some(Value::String(t)) => {
            let low = t.trim().to_lowercase();
            if low == "true" || low == "yes" || low == "1" {
                true
            } else if low == "false" || low == "no" || low == "0" {
                false
            } else {
                low.parse::<f64>().map(|x| x != 0.0).unwrap_or(fallback)
            }
        }
        _ => fallback,
    }
}

pub fn as_array(v: Option<&Value>) -> Vec<Value> {
    match v {
        Some(Value::Array(a)) => a.clone(),
        Some(Value::Null) | None => Vec::new(),
        Some(other) => vec![other.clone()],
    }
}

pub fn set_str(m: &mut Map<String, Value>, key: &str, val: String) {
    m.insert(key.to_string(), Value::String(val));
}

pub fn set_opt_str(m: &mut Map<String, Value>, key: &str, val: Option<String>) {
    if let Some(v) = val {
        if !v.is_empty() {
            m.insert(key.to_string(), Value::String(v));
        }
    }
}

pub fn encode_uri_component(s: &str) -> String {
    percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string()
}

/// 并发池：按固定并发数消费任务，结果按输入顺序落位。
pub async fn pool<T, F, Fut, R>(items: Vec<T>, limit: usize, run: F) -> Vec<R>
where
    T: Send,
    F: Fn(T, usize) -> Fut + Send + Sync,
    Fut: std::future::Future<Output = R> + Send,
    R: Send,
{
    let len = items.len();
    if len == 0 {
        return Vec::new();
    }
    let concurrency = limit.max(1).min(len);
    let run = &run;
    let mut results = stream::iter(items.into_iter().enumerate())
        .map(move |(i, item)| {
            let fut = run(item, i);
            async move { (i, fut.await) }
        })
        .buffer_unordered(concurrency)
        .collect::<Vec<_>>()
        .await;
    results.sort_by_key(|(i, _)| *i);
    results.into_iter().map(|(_, r)| r).collect()
}

pub fn strip_html_tags(s: &str) -> String {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<[^>]+>").unwrap());
    RE.replace_all(s, "").trim().to_string()
}

pub fn collapse_ws(s: &str) -> String {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());
    RE.replace_all(s, " ").trim().to_string()
}

pub fn decode_xml_entities(s: &str) -> String {
    let s = s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'");
    static DEC: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"&#(\d+);").unwrap());
    let s = DEC.replace_all(&s, |caps: &regex::Captures| {
        caps[1].parse::<u32>().ok().and_then(char::from_u32).map(|c| c.to_string()).unwrap_or_default()
    });
    s.replace("&amp;", "&")
}

/// 合并对象（浅合并，用于 settings patch / header 合并）。
pub fn merge_object(base: &Value, patch: &Value) -> Value {
    match (base.as_object(), patch.as_object()) {
        (Some(b), Some(p)) => {
            let mut m = b.clone();
            for (k, v) in p {
                m.insert(k.clone(), v.clone());
            }
            Value::Object(m)
        }
        _ => patch.clone(),
    }
}
