//! 统一网络层：SSRF 防护、手动逐跳重定向校验、编码嗅探、header 通配规则。

use crate::services::util::{get, jstr, now_ms};
use encoding_rs::Encoding;
use regex::Regex;
use reqwest::redirect::Policy;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;
use url::Url;

pub const DEFAULT_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(120))
        .connect_timeout(Duration::from_secs(15))
        .user_agent(DEFAULT_UA)
        .build()
        .expect("failed to build http client")
});

pub fn client() -> &'static reqwest::Client {
    &CLIENT
}

#[derive(Clone)]
pub struct RequestOptions {
    pub header: HashMap<String, String>,
    pub timeout: Option<u64>,
    pub method: Option<String>,
    pub body: Option<String>,
    pub encoding: Option<String>,
        pub allow_http_error: bool,
        pub follow_redirects: bool,
    }

    impl Default for RequestOptions {
        fn default() -> Self {
            Self {
                header: HashMap::new(),
                timeout: None,
                method: None,
                body: None,
                encoding: None,
                allow_http_error: false,
                follow_redirects: true,
            }
        }
    }


pub struct RawResponse {
    pub ok: bool,
    pub status: u16,
    pub final_url: String,
    pub headers: HashMap<String, String>,
    pub buffer: Vec<u8>,
}

/// 判断主机名是否为内网/回环/链路本地地址，用于阻断 SSRF。
pub fn is_private_host(hostname: &str) -> bool {
    let h = hostname.trim().trim_matches(|c| c == '[' || c == ']').to_lowercase();
    if h == "localhost" || h.ends_with(".localhost") || h.ends_with(".local") || h == "0.0.0.0" {
        return true;
    }
    if h == "::1" || h == "::" || h.starts_with("fe8") || h.starts_with("fe9")
        || h.starts_with("fea") || h.starts_with("feb") || h.starts_with("fc") || h.starts_with("fd")
    {
        return true;
    }
    // IPv4-mapped IPv6 (::ffff:127.0.0.1)
    if let Some(rest) = h.strip_prefix("::ffff:") {
        return is_private_host(rest);
    }
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() != 4 {
        return false;
    }
    let octets: Option<Vec<u8>> = parts.iter().map(|p| p.parse::<u8>().ok()).collect();
    let Some(v) = octets else { return false };
    v[0] == 10
        || v[0] == 127
        || (v[0] == 169 && v[1] == 254)
        || (v[0] == 172 && (16..=31).contains(&v[1]))
        || (v[0] == 192 && v[1] == 168)
        || (v[0] == 100 && (64..=127).contains(&v[1]))
        || (v[0] == 0)
}

/// 校验 URL 为公网 http(s)，阻止 file:// 与内网/回环 SSRF。
pub fn assert_public_http_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw).map_err(|_| "无效的 URL".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("仅支持 http/https 协议".into());
    }
    let host = parsed.host_str().unwrap_or("");
    if is_private_host(host) {
        return Err("不允许访问内网或回环地址".into());
    }
    Ok(parsed)
}

pub fn is_http_url(raw: &str) -> bool {
    let t = raw.trim().to_lowercase();
    t.starts_with("http://") || t.starts_with("https://")
}

fn detect_encoding(buf: &[u8], content_type: &str, forced: Option<&str>) -> String {
    if let Some(f) = forced {
        return f.to_lowercase();
    }
    static CT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?i)charset=["']?([\w-]+)"#).unwrap());
    if let Some(c) = CT.captures(content_type) {
        return c[1].to_lowercase();
    }
    let head_len = buf.len().min(4096);
    let head = String::from_utf8_lossy(&buf[..head_len]);
    static META: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)<meta[^>]+charset=["']?([\w-]+)"#).unwrap());
    static XML: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)<\?xml[^>]+encoding=["']([\w-]+)["']"#).unwrap());
    if let Some(c) = META.captures(&head) {
        return c[1].to_lowercase();
    }
    if let Some(c) = XML.captures(&head) {
        return c[1].to_lowercase();
    }
    "utf-8".to_string()
}

pub fn decode_response(res: &RawResponse, forced: Option<&str>) -> String {
    let ct = res.headers.get("content-type").cloned().unwrap_or_default();
    let enc = detect_encoding(&res.buffer, &ct, forced);
    if enc == "utf-8" || enc == "utf8" {
        return String::from_utf8_lossy(&res.buffer).into_owned();
    }
    if let Some(encoding) = Encoding::for_label(enc.as_bytes()) {
        let (cow, _, _) = encoding.decode(&res.buffer);
        return cow.into_owned();
    }
    String::from_utf8_lossy(&res.buffer).into_owned()
}

/// 发送网络请求，手动跟随重定向并逐跳校验公网地址。
pub async fn request(url: &str, options: RequestOptions) -> Result<RawResponse, String> {
    let start = now_ms();
    let timeout_secs = options.timeout.unwrap_or(20).max(1);
    let mut current = assert_public_http_url(url)?.to_string();
    let method = reqwest::Method::from_bytes(options.method.as_deref().unwrap_or("GET").as_bytes())
        .map_err(|e| e.to_string())?;

    for _hop in 0..=5 {
        let mut req = client()
            .request(method.clone(), &current)
            .timeout(Duration::from_secs(timeout_secs));
        let mut has_ua = false;
        for (k, v) in &options.header {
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
        if let Some(body) = &options.body {
            req = req.body(body.clone());
        }
        let resp = req.send().await.map_err(|e| {
            if e.is_timeout() {
                format!("请求超时（{timeout_secs}s）")
            } else {
                format!("网络请求失败：{e}")
            }
        })?;
        let status = resp.status().as_u16();
        let final_url = resp.url().to_string();
        let mut headers = HashMap::new();
        for (k, v) in resp.headers() {
            if let Ok(val) = v.to_str() {
                headers.insert(k.as_str().to_lowercase(), val.to_string());
            }
        }
        if (300..400).contains(&status) && options.follow_redirects {
            if let Some(loc) = headers.get("location") {
                let base = Url::parse(&final_url).map_err(|_| "无效的重定向地址".to_string())?;
                let joined = base.join(loc).map_err(|_| "无效的重定向地址".to_string())?;
                let next = assert_public_http_url(joined.as_str())?.to_string();
                current = next;
                continue;
            }
        }
        let buffer = resp.bytes().await.map_err(|e| format!("读取响应失败：{e}"))?.to_vec();
        let ok = (200..300).contains(&status);
        if !ok && !options.allow_http_error {
            return Err(format!("HTTP {status}"));
        }
        return Ok(RawResponse { ok, status, final_url, headers, buffer });
    }
    Err(format!("请求超时（{}s）", (now_ms() - start) / 1000))
}

pub async fn fetch_text(url: &str, options: RequestOptions) -> Result<String, String> {
    let res = request(url, options.clone()).await?;
    Ok(decode_response(&res, options.encoding.as_deref()))
}

pub async fn fetch_json(url: &str, options: RequestOptions) -> Result<Value, String> {
    let text = fetch_text(url, options).await?;
    parse_loose_json(&text)
}

pub fn parse_loose_json(text: &str) -> Result<Value, String> {
    let cleaned = text.trim_start_matches('\u{feff}').trim();
    if let Ok(v) = serde_json::from_str::<Value>(cleaned) {
        return Ok(v);
    }
    if let (Some(start), Some(end)) = (cleaned.find('{'), cleaned.rfind('}')) {
        if end > start {
            return serde_json::from_str(&cleaned[start..=end]).map_err(|e| format!("返回内容不是合法 JSON：{e}"));
        }
    }
    Err("返回内容不是合法 JSON".into())
}

/// 线性 glob 匹配（仅 * 为通配），避免正则回溯 DoS。
fn match_glob(input: &str, pattern: &str) -> bool {
    let low = input.to_lowercase();
    let lowered = pattern.to_lowercase();
    let parts: Vec<&str> = lowered.split('*').collect();
    if !low.starts_with(parts[0]) {
        return false;
    }
    let mut pos = parts[0].len();
    for (i, part) in parts.iter().enumerate().skip(1) {
        if i == parts.len() - 1 {
            return low.ends_with(part) && low.len() - part.len() >= pos;
        }
        let Some(idx) = low[pos..].find(part) else { return false };
        pos += idx + part.len();
    }
    true
}

/// 按 host 通配规则合并请求头，支持 *.example.com。
pub fn match_header_rules(url: &str, rules: &[Value]) -> HashMap<String, String> {
    let host = if let Ok(parsed) = Url::parse(url) {
        let mut host = parsed.host_str().unwrap_or("").to_string();
        if let Some(port) = parsed.port() {
            host.push(':');
            host.push_str(&port.to_string());
        }
        host
    } else {
        return HashMap::new();
    };
    let mut merged = HashMap::new();
    for rule in rules {
        let pattern = get(rule, "host").map(jstr).unwrap_or_default();
        let pattern = pattern.trim().to_string();
        if pattern.is_empty() || pattern.len() > 253 {
            continue;
        }
        if match_glob(&host, &pattern) {
            if let Some(h) = get(rule, "header").and_then(|x| x.as_object()) {
                for (k, v) in h {
                    merged.insert(k.clone(), jstr(v));
                }
            }
        }
    }
    merged
}
