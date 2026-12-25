//! 进程内 HTTP/1.1 本地流代理（hyper 1.x + reqwest 流式透传，无外部进程/sidecar）。
//! 仅绑定 127.0.0.1 随机端口；凭证只留在内存表中，浏览器/外部播放器只拿随机 Token URL。

use crate::services::http::{is_private_host, DEFAULT_UA};
use crate::services::util::{get, jstr, now_ms};
use crate::services::AppState;
use bytes::Bytes;
use futures_util::StreamExt;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use rand::rngs::OsRng;
use rand::RngCore;
use regex::Regex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::fmt::Write as _;
use std::sync::LazyLock;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{oneshot, Mutex};
use tokio::task::JoinHandle;
use url::Url;

type ProxyBody = BoxBody<Bytes, std::io::Error>;

const DEFAULT_TTL_MS: i64 = 2 * 60 * 60 * 1000;
const PROBE_CACHE_TTL_MS: i64 = 10 * 60 * 1000;
const PROBE_CACHE_MAX: usize = 200;
const MAX_REDIRECTS: usize = 5;
const PROBE_BYTES: usize = 512;
const MAX_RETRIES: usize = 2;
const UPSTREAM_HLS_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

static ALLOWED_ORIGINS: LazyLock<HashSet<&'static str>> = LazyLock::new(|| {
    HashSet::from([
        "tauri://localhost",
        "https://tauri.localhost",
        "http://tauri.localhost",
        "http://127.0.0.1:1780",
        "http://localhost:1780",
    ])
});
static TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-f0-9]{16,64}$").unwrap());
#[allow(dead_code)]
static BAD_FILE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[\\/:*?"<>|\r\n]+"#).unwrap());
static URI_ATTR_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)URI="([^"]+)""#).unwrap());
static CONTENT_RANGE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^bytes\s+\d+-\d+\/(\d+)$").unwrap());
static RANGE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^bytes\s+(\d+)-(\d+)\/(\d+|\*)$").unwrap());
static SIMPLE_RANGE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^bytes=(\d+)-(\d*)$").unwrap());
static PLAIN_MEDIA_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.(m3u8|srt|ass|ssa|vtt)$").unwrap());
static M3U8_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.m3u8(\?|$)").unwrap());
static GENERIC_CT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:application/octet-stream|image/|audio/|binary/)").unwrap()
});
static CLIENT: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .build()
        .expect("failed to build local proxy client")
});

struct StreamEntry {
    token: String,
    url: String,
    headers: HashMap<String, String>,
    file_name: String,
    proxy_url: String,
    expires_at: i64,
    static_body: Option<Vec<u8>>,
    static_content_type: Option<String>,
    accelerate: Option<bool>,
    concurrency: Option<i64>,
    strip_offset: Option<i64>,
    detected_mime: Option<String>,
    accepts_ranges: Option<bool>,
    total_size: Option<i64>,
    resolved_url: Option<String>,
    bytes_downloaded: i64,
}

#[derive(Clone)]
struct HlsEntry {
    url: String,
    headers: HashMap<String, String>,
    expires_at: i64,
    allowed_origins: HashSet<String>,
}

struct ProbeInfo {
    strip_offset: i64,
    detected_mime: Option<String>,
    accepts_ranges: bool,
    total_size: Option<i64>,
    resolved_url: Option<String>,
    expires_at: i64,
}

#[derive(Default)]
struct ProxyInner {
    port: u16,
    server_handle: Option<JoinHandle<()>>,
    shutdown_tx: Option<oneshot::Sender<()>>,
    gc_handle: Option<JoinHandle<()>>,
    entries: HashMap<String, StreamEntry>,
    hls_entries: HashMap<String, HlsEntry>,
    probe_cache: HashMap<String, ProbeInfo>,
}

/// 进程内本地代理句柄，可安全 Clone 到每个 HTTP 连接任务中。
#[derive(Clone, Default)]
pub struct LocalProxy {
    inner: Arc<Mutex<ProxyInner>>,
}

use std::sync::Arc;

impl LocalProxy {
    /// 绑定 127.0.0.1:0 并启动 HTTP/1.1 服务；重复调用幂等，返回监听端口。
    pub async fn start(&self) -> Result<u16, String> {
        let mut g = self.inner.lock().await;
        if g.port > 0 {
            if let Some(h) = &g.server_handle {
                if !h.is_finished() {
                    return Ok(g.port);
                }
            }
        }
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|e| format!("启动本地代理失败：{e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("获取本地代理端口失败：{e}"))?
            .port();
        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        let proxy = self.clone();
        let handle = tokio::spawn(async move {
            let mut shutdown_rx = shutdown_rx;
            loop {
                tokio::select! {
                    _ = &mut shutdown_rx => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { continue };
                        let io = TokioIo::new(stream);
                        let svc_proxy = proxy.clone();
                        tokio::spawn(async move {
                            let svc = service_fn(move |req: Request<Incoming>| {
                                let p = svc_proxy.clone();
                                async move { Ok::<Response<ProxyBody>, Infallible>(p.handle(req).await) }
                            });
                            let _ = http1::Builder::new()
                                .keep_alive(true)
                                .serve_connection(io, svc)
                                .await;
                        });
                    }
                }
            }
        });
        let gc_proxy = self.clone();
        let gc_handle = tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(600)).await;
                gc_proxy.purge_expired().await;
            }
        });
        g.port = port;
        g.server_handle = Some(handle);
        g.shutdown_tx = Some(shutdown_tx);
        g.gc_handle = Some(gc_handle);
        Ok(port)
    }

    /// 停止服务并清空内存中的 Token 表。
    pub async fn stop(&self) {
        let mut g = self.inner.lock().await;
        if let Some(tx) = g.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(h) = g.server_handle.take() {
            h.abort();
        }
        if let Some(h) = g.gc_handle.take() {
            h.abort();
        }
        g.port = 0;
        g.entries.clear();
        g.hls_entries.clear();
        g.probe_cache.clear();
    }

    async fn purge_expired(&self) {
        let mut g = self.inner.lock().await;
        let now = now_ms();
        g.entries.retain(|_, e| e.expires_at > now);
        g.hls_entries.retain(|_, e| e.expires_at > now);
        g.probe_cache.retain(|_, p| p.expires_at > now);
    }

    /// 注册一条流，返回 TS StreamEntry 同形的 JSON（含 proxyUrl）。
    #[allow(dead_code)]
    pub async fn register_stream(&self, input: &Map<String, Value>) -> Result<Value, String> {
        let port = self.start().await?;
        let url = get(&Value::Object(input.clone()), "url")
            .map(jstr)
            .unwrap_or_default()
            .trim()
            .to_string();
        if url.is_empty() {
            return Err("缺少流地址".into());
        }
        let mut headers = HashMap::new();
        if let Some(h) = get(&Value::Object(input.clone()), "headers").and_then(|v| v.as_object()) {
            for (k, v) in h {
                if !v.is_null() {
                    headers.insert(k.clone(), jstr(v));
                }
            }
        }
        let file_name = sanitize_file_name(
            &get(&Value::Object(input.clone()), "fileName")
                .map(jstr)
                .unwrap_or_default(),
        );
        let ttl_ms = get(&Value::Object(input.clone()), "ttlMs")
            .and_then(|v| v.as_i64())
            .unwrap_or(DEFAULT_TTL_MS);
        let token = random_hex(24);
        let proxy_url = format!(
            "http://127.0.0.1:{port}/stream/{token}/{}",
            encode_uri_component(&file_name)
        );
        let entry = StreamEntry {
            token: token.clone(),
            url: url.clone(),
            headers,
            file_name,
            proxy_url,
            expires_at: now_ms() + ttl_ms,
            static_body: get(&Value::Object(input.clone()), "staticBody")
                .and_then(parse_static_body),
            static_content_type: get(&Value::Object(input.clone()), "contentType")
                .map(jstr)
                .filter(|s| !s.is_empty()),
            accelerate: get(&Value::Object(input.clone()), "accelerate").and_then(|v| v.as_bool()),
            concurrency: get(&Value::Object(input.clone()), "concurrency").and_then(|v| v.as_i64()),
            strip_offset: None,
            detected_mime: None,
            accepts_ranges: None,
            total_size: None,
            resolved_url: None,
            bytes_downloaded: 0,
        };
        let out = stream_entry_json(&entry);
        let mut g = self.inner.lock().await;
        g.entries.insert(token, entry);
        Ok(out)
    }

    /// 注册一条 HLS 代理，返回 `http://127.0.0.1:<port>/hls/<token>/index.m3u8`。
    pub async fn register_hls_proxy(
        &self,
        url: &str,
        headers: Option<HashMap<String, String>>,
        ttl_ms: Option<i64>,
    ) -> Result<String, String> {
        let port = self.start().await?;
        let parsed = Url::parse(url).map_err(|_| "无效的 HLS 地址".to_string())?;
        let origin = origin_of(&parsed);
        let token = random_hex(20);
        let mut allowed_origins = HashSet::new();
        allowed_origins.insert(origin);
        let mut g = self.inner.lock().await;
        g.hls_entries.insert(
            token.clone(),
            HlsEntry {
                url: url.to_string(),
                headers: headers.unwrap_or_default(),
                expires_at: now_ms() + ttl_ms.unwrap_or(DEFAULT_TTL_MS),
                allowed_origins,
            },
        );
        Ok(format!("http://127.0.0.1:{port}/hls/{token}/index.m3u8"))
    }

    /// 读取流条目（过期即删除），包含 proxyUrl、url、headers 等字段。
    pub async fn get_stream_entry(&self, token: &str) -> Option<Value> {
        let mut g = self.inner.lock().await;
        let expired = g
            .entries
            .get(token)
            .map(|e| e.expires_at <= now_ms())
            .unwrap_or(false);
        if expired {
            g.entries.remove(token);
            return None;
        }
        g.entries.get(token).map(stream_entry_json)
    }

    async fn get_hls_entry(&self, token: &str) -> Option<HlsEntry> {
        let mut g = self.inner.lock().await;
        let expired = g
            .hls_entries
            .get(token)
            .map(|e| e.expires_at <= now_ms())
            .unwrap_or(false);
        if expired {
            g.hls_entries.remove(token);
            return None;
        }
        g.hls_entries.get(token).cloned()
    }

    async fn handle(&self, req: Request<Incoming>) -> Response<ProxyBody> {
        let origin = req_header(&req, "origin");
        if !is_authorized_origin(origin.as_deref()) {
            return full_response(
                403,
                &[("content-type".into(), "text/plain; charset=utf-8".into())],
                Bytes::from_static(b"Forbidden origin"),
            );
        }
        let cors = cors_headers(origin.as_deref());
        let raw_path = req.uri().path().split('?').next().unwrap_or("");
        let segs: Vec<&str> = raw_path.split('/').filter(|s| !s.is_empty()).collect();
        match segs.as_slice() {
            ["stats", token] if TOKEN_RE.is_match(token) => {
                self.handle_stats(token, &cors).await
            }
            ["hls", token, ..] if TOKEN_RE.is_match(token) => {
                self.handle_hls(token, &req, &cors).await
            }
            ["stream", token, ..] if TOKEN_RE.is_match(token) => {
                self.handle_stream(token, &req, &cors).await
            }
            _ => {
                let mut hs = vec![("content-type".into(), "text/plain; charset=utf-8".into())];
                hs.push(("timing-allow-origin".into(), "*".into()));
                full_response(404, &hs, Bytes::from_static(b"Not found"))
            }
        }
    }

    async fn handle_stats(&self, token: &str, cors: &[(String, String)]) -> Response<ProxyBody> {
        let mut hs = cors.to_vec();
        hs.push(("content-type".into(), "application/json; charset=utf-8".into()));
        let bytes = match self.get_stream_entry(token).await {
            Some(entry) => {
                hs.push(("cache-control".into(), "no-store".into()));
                get(&entry, "bytesDownloaded")
                    .and_then(|v| v.as_i64())
                    .unwrap_or(0)
            }
            None => {
                let mut err = hs.clone();
                err.push(("content-type".into(), "application/json; charset=utf-8".into()));
                return full_response(404, &err, Bytes::from_static(b"{\"bytes\":0}"));
            }
        };
        full_response(200, &hs, Bytes::from(format!("{{\"bytes\":{bytes}}}")))
    }

    async fn handle_hls(
        &self,
        token: &str,
        req: &Request<Incoming>,
        cors: &[(String, String)],
    ) -> Response<ProxyBody> {
        let Some(entry) = self.get_hls_entry(token).await else {
            return full_response(
                410,
                &[("content-type".into(), "text/plain; charset=utf-8".into())],
                Bytes::from_static(b"HLS proxy token expired"),
            );
        };
        let sub_url = req
            .uri()
            .query()
            .and_then(|q| {
                url::form_urlencoded::parse(q.as_bytes())
                    .find(|(k, _)| k == "u")
                    .map(|(_, v)| v.into_owned())
            })
            .filter(|s| !s.is_empty());
        let target_url = sub_url.unwrap_or_else(|| entry.url.clone());
        let Ok(parsed) = Url::parse(&target_url) else {
            return full_response(400, cors, Bytes::from_static(b"Invalid URL"));
        };
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return full_response(400, cors, Bytes::from_static(b"Invalid URL scheme"));
        }
        if !entry.allowed_origins.contains(&origin_of(&parsed)) {
            return full_response(403, cors, Bytes::from_static(b"Upstream origin not allowed"));
        }
        if is_private_host(parsed.host_str().unwrap_or("")) {
            return full_response(403, cors, Bytes::from_static(b"Private address blocked"));
        }

        let mut headers = HeaderMap::new();
        headers.insert(
            reqwest::header::USER_AGENT,
            HeaderValue::from_static(UPSTREAM_HLS_UA),
        );
        merge_headers(&mut headers, &entry.headers);
        if let Some(range) = req_header(req, "range") {
            if let Ok(v) = HeaderValue::from_str(&range) {
                headers.insert(reqwest::header::RANGE, v);
            }
        }
        let fut = send_follow(
            &CLIENT,
            reqwest::Method::GET,
            &target_url,
            headers,
            Duration::from_secs(20),
            MAX_REDIRECTS,
            true,
        );
        let (upstream, final_url, _hop) = match fut.await {
            Ok(v) => v,
            Err(e) => {
                let mut hs = cors.to_vec();
                hs.push(("content-type".into(), "text/plain; charset=utf-8".into()));
                return full_response(502, &hs, Bytes::from(format!("Proxy error: {e}")));
            }
        };
        let status = upstream.status().as_u16();
        if let Ok(u) = Url::parse(&final_url) {
            let host = u.host_str().unwrap_or("");
            if !is_private_host(host) {
                let mut g = self.inner.lock().await;
                if let Some(e) = g.hls_entries.get_mut(token) {
                    e.allowed_origins.insert(origin_of(&u));
                }
            }
        }
        let ct = upstream
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let is_playlist = M3U8_URL_RE.is_match(&final_url)
            || ct.to_lowercase().contains("mpegurl");
        let ok = (200..300).contains(&status);
        let mut passthrough_headers: Vec<(String, String)> = Vec::new();
        for name in ["content-length", "content-range", "accept-ranges"] {
            if let Some(val) = upstream.headers().get(name).and_then(|v| v.to_str().ok()) {
                passthrough_headers.push((name.into(), val.to_string()));
            }
        }
        let body = if req.method() == Method::HEAD {
            Vec::new()
        } else {
            match upstream.bytes().await {
                Ok(b) => b.to_vec(),
                Err(_) => Vec::new(),
            }
        };
        if is_playlist && ok {
            let port = {
                let g = self.inner.lock().await;
                g.port
            };
            let endpoint = format!("http://127.0.0.1:{port}/hls/{token}/item");
            let rewritten = rewrite_m3u8(&String::from_utf8_lossy(&body), &final_url, &endpoint);
            let mut hs = cors.to_vec();
            hs.push(("cache-control".into(), "no-cache".into()));
            hs.push((
                "content-type".into(),
                "application/vnd.apple.mpegurl; charset=utf-8".into(),
            ));
            return full_response(200, &hs, Bytes::from(rewritten));
        }

        let mut hs = cors.to_vec();
        hs.push((
            "content-type".into(),
            if ct.is_empty() { "application/octet-stream".into() } else { ct },
        ));
        hs.extend(passthrough_headers);
        full_response(status, &hs, Bytes::from(body))
    }

    async fn handle_stream(
        &self,
        token: &str,
        req: &Request<Incoming>,
        cors: &[(String, String)],
    ) -> Response<ProxyBody> {
        let entry = match self.get_stream_entry(token).await {
            Some(v) => v,
            None => {
                let mut hs = vec![("content-type".into(), "text/plain; charset=utf-8".into())];
                hs.push(("timing-allow-origin".into(), "*".into()));
                return full_response(410, &hs, Bytes::from_static(b"Stream token expired"));
            }
        };
        let method = if req.method() == Method::HEAD {
            reqwest::Method::HEAD
        } else {
            reqwest::Method::GET
        };
        let mut h = stream_entry_from_json(&entry);
        h.static_body = {
            let g = self.inner.lock().await;
            g.entries.get(token).and_then(|e| e.static_body.clone())
        };

        if let Some(body) = h.static_body {
            let mut hs = cors.to_vec();
            hs.push(("timing-allow-origin".into(), "*".into()));
            hs.push((
                "content-type".into(),
                h.static_content_type
                    .unwrap_or_else(|| "application/octet-stream".into()),
            ));
            hs.push(("content-length".into(), body.len().to_string()));
            hs.push(("cache-control".into(), "no-cache".into()));
            let payload = if method == reqwest::Method::HEAD {
                Bytes::new()
            } else {
                Bytes::from(body)
            };
            return full_response(200, &hs, payload);
        }

        self.ensure_stream_probed(token, &h).await;
        let strip_offset = {
            let g = self.inner.lock().await;
            g.entries
                .get(token)
                .and_then(|e| e.strip_offset)
                .unwrap_or(0)
        };
        let detected_mime = {
            let g = self.inner.lock().await;
            g.entries.get(token).and_then(|e| e.detected_mime.clone())
        };
        let resolved_url = {
            let g = self.inner.lock().await;
            g.entries.get(token).and_then(|e| e.resolved_url.clone())
        };

        let raw_range = req_header(req, "range").unwrap_or_default();
        let raw_range = raw_range.trim();
        let mut forward = build_forward_headers(&h.headers);
        let mut client_wanted_full = false;
        if !raw_range.is_empty() {
            if strip_offset > 0 {
                if let Some(caps) = SIMPLE_RANGE_RE.captures(raw_range) {
                    let start: i64 = caps[1].parse().unwrap_or(0) + strip_offset;
                    let end = caps[2]
                        .parse::<i64>()
                        .ok()
                        .map(|e| (e + strip_offset).to_string())
                        .unwrap_or_default();
                    forward.insert("Range".into(), format!("bytes={start}-{end}"));
                } else {
                    forward.insert("Range".into(), raw_range.to_string());
                }
            } else {
                forward.insert("Range".into(), raw_range.to_string());
            }
        } else if strip_offset > 0 && method == reqwest::Method::GET {
            forward.insert("Range".into(), format!("bytes={strip_offset}-"));
            client_wanted_full = true;
        }
        if let Some(if_range) = req_header(req, "if-range") {
            forward.insert("If-Range".into(), if_range);
        }

        let target = resolved_url.unwrap_or_else(|| h.url.clone());
        self.pipe_upstream(
            token,
            &target,
            method,
            forward,
            strip_offset,
            detected_mime,
            client_wanted_full,
            0,
            0,
            cors,
        )
        .await
    }

    async fn ensure_stream_probed(&self, token: &str, h: &StreamParts) {
        {
            let g = self.inner.lock().await;
            if let Some(e) = g.entries.get(token) {
                if e.strip_offset.is_some() {
                    return;
                }
            }
        }
        if PLAIN_MEDIA_RE.is_match(&h.file_name) {
            let mut g = self.inner.lock().await;
            if let Some(e) = g.entries.get_mut(token) {
                e.strip_offset = Some(0);
                e.accepts_ranges = Some(false);
            }
            return;
        }
        {
            let mut g = self.inner.lock().await;
            if let Some(c) = g.probe_cache.get(&h.url) {
                if c.expires_at > now_ms() {
                    let copy = (c.strip_offset, c.detected_mime.clone(), c.accepts_ranges, c.total_size, c.resolved_url.clone());
                    if let Some(e) = g.entries.get_mut(token) {
                        e.strip_offset = Some(copy.0);
                        e.detected_mime = copy.1;
                        e.accepts_ranges = Some(copy.2);
                        e.total_size = copy.3;
                        if copy.4.is_some() {
                            e.resolved_url = copy.4;
                        }
                    }
                    return;
                }
            }
        }

        let mut headers = build_forward_headers(&h.headers);
        headers.insert("Range".into(), format!("bytes=0-{}", PROBE_BYTES - 1));
        let mut result: Option<(i64, Option<String>, bool, Option<i64>, Option<String>)> = None;
        for i in 0..2 {
            let res = send_follow(
                &CLIENT,
                reqwest::Method::GET,
                &h.url,
                to_header_map(&headers),
                Duration::from_secs(6),
                MAX_REDIRECTS,
                false,
            )
            .await;
            if let Ok((resp, final_url, _)) = res {
                let status = resp.status().as_u16();
                if status >= 200 && status < 300 {
                    let cr = resp
                        .headers()
                        .get(reqwest::header::CONTENT_RANGE)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_string();
                    let ar = resp
                        .headers()
                        .get(reqwest::header::ACCEPT_RANGES)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_lowercase();
                    let cl = resp
                        .headers()
                        .get(reqwest::header::CONTENT_LENGTH)
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.parse::<i64>().ok());
                    let mut stream = resp.bytes_stream();
                    let mut buf = Vec::with_capacity(PROBE_BYTES);
                    while let Some(chunk) = stream.next().await {
                        let Ok(b) = chunk else { break };
                        let take = b.len().min(PROBE_BYTES - buf.len());
                        buf.extend_from_slice(&b[..take]);
                        if buf.len() >= PROBE_BYTES {
                            break;
                        }
                    }
                    let (strip_offset, mime) = detect_fake_prefix(&buf);
                    let (accepts_ranges, total_size) = if status == 206 {
                        if let Some(caps) = CONTENT_RANGE_RE.captures(cr.trim()) {
                            let total: i64 = caps[1].parse().unwrap_or(0);
                            (true, Some((total - strip_offset).max(0)))
                        } else {
                            (false, None)
                        }
                    } else if ar.contains("bytes") {
                        if let Some(total) = cl {
                            if total > 0 {
                                (true, Some((total - strip_offset).max(0)))
                            } else {
                                (false, None)
                            }
                        } else {
                            (false, None)
                        }
                    } else {
                        (false, None)
                    };
                    let resolved = if final_url.starts_with("http://") || final_url.starts_with("https://") {
                        Some(final_url)
                    } else {
                        None
                    };
                    result = Some((strip_offset, mime, accepts_ranges, total_size, resolved));
                    break;
                }
                if i == 0 && status >= 500 {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
                break;
            }
            if i == 0 {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
        let (strip_offset, mime, accepts_ranges, total_size, resolved) =
            result.unwrap_or((0, None, false, None, None));
        let mut g = self.inner.lock().await;
        if let Some(e) = g.entries.get_mut(token) {
            e.strip_offset = Some(strip_offset);
            e.detected_mime = mime.clone();
            e.accepts_ranges = Some(accepts_ranges);
            e.total_size = total_size;
            if resolved.is_some() {
                e.resolved_url = resolved.clone();
            }
        }
        if g.probe_cache.len() >= PROBE_CACHE_MAX {
            if let Some(oldest) = g.probe_cache.keys().next().cloned() {
                g.probe_cache.remove(&oldest);
            }
        }
        g.probe_cache.insert(
            h.url.clone(),
            ProbeInfo {
                strip_offset,
                detected_mime: mime,
                accepts_ranges,
                total_size,
                resolved_url: resolved,
                expires_at: now_ms() + PROBE_CACHE_TTL_MS,
            },
        );
    }

    #[allow(clippy::too_many_arguments)]
    async fn pipe_upstream(
        &self,
        token: &str,
        target: &str,
        method: reqwest::Method,
        headers: HashMap<String, String>,
        strip_offset: i64,
        detected_mime: Option<String>,
        client_wanted_full: bool,
        hop: usize,
        attempt: usize,
        cors: &[(String, String)],
    ) -> Response<ProxyBody> {
        let Ok(parsed) = Url::parse(target) else {
            return full_response(400, cors, Bytes::from_static(b"Bad upstream URL"));
        };
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return full_response(400, cors, Bytes::from_static(b"Bad upstream URL"));
        }
        let fut = send_follow(
            &CLIENT,
            method.clone(),
            target,
            to_header_map(&headers),
            Duration::from_secs(25),
            MAX_REDIRECTS.saturating_sub(hop),
            false,
        );
        let (upstream, final_url, followed) = match fut.await {
            Ok(v) => v,
            Err(e) => {
                if attempt < MAX_RETRIES {
                    return Box::pin(self.retry_stream(
                        token, method, headers, strip_offset, detected_mime,
                        client_wanted_full, attempt, cors,
                    ))
                    .await;
                }
                let mut hs = cors.to_vec();
                hs.push(("content-type".into(), "text/plain; charset=utf-8".into()));
                hs.push(("timing-allow-origin".into(), "*".into()));
                return full_response(502, &hs, Bytes::from(format!("Proxy error: {e}")));
            }
        };
        let status = upstream.status().as_u16();
        if (status == 502 || status == 503) && attempt < MAX_RETRIES {
            return Box::pin(self.retry_stream(
                token, method, headers, strip_offset, detected_mime,
                client_wanted_full, attempt, cors,
            ))
            .await;
        }
        if followed > 0 && (200..300).contains(&status) {
            let mut g = self.inner.lock().await;
            if let Some(e) = g.entries.get_mut(token) {
                e.resolved_url = Some(final_url.clone());
            }
        }

        let mut out: Vec<(String, String)> = cors.to_vec();
        out.push((
            "access-control-expose-headers".into(),
            "Content-Range, Content-Length, Accept-Ranges".into(),
        ));
        out.push(("timing-allow-origin".into(), "*".into()));
        let mut out_status = status;
        let mut content_type = String::new();
        for name in [
            "content-type",
            "content-length",
            "content-range",
            "accept-ranges",
            "etag",
            "last-modified",
            "cache-control",
        ] {
            if let Some(val) = upstream.headers().get(name).and_then(|v| v.to_str().ok()) {
                if name == "content-type" {
                    content_type = val.to_string();
                }
                out.push((name.into(), val.to_string()));
            }
        }
        if strip_offset > 0 {
            if client_wanted_full && status == 206 {
                out_status = 200;
                out.retain(|(k, _)| k != "content-range");
            } else if status == 206 {
                if let Some(idx) = out.iter().position(|(k, _)| k == "content-range") {
                    let cr = out[idx].1.clone();
                    if let Some(caps) = RANGE_RE.captures(cr.trim()) {
                        let s: i64 = caps[1].parse().unwrap_or(0);
                        let e: i64 = caps[2].parse().unwrap_or(0);
                        let t = if caps.get(3).map(|m| m.as_str()) == Some("*") {
                            "*".to_string()
                        } else {
                            (caps[3].parse::<i64>().unwrap_or(0) - strip_offset)
                                .max(0)
                                .to_string()
                        };
                        out[idx].1 = format!(
                            "bytes {}-{}/{t}",
                            (s - strip_offset).max(0),
                            (e - strip_offset).max(0)
                        );
                    }
                }
            } else if status == 200 {
                if let Some(idx) = out.iter().position(|(k, _)| k == "content-length") {
                    if let Ok(total) = out[idx].1.parse::<i64>() {
                        out[idx].1 = (total - strip_offset).max(0).to_string();
                    }
                }
            }
        }
        if let Some(mime) = detected_mime {
            if content_type.is_empty() || GENERIC_CT_RE.is_match(&content_type) {
                if let Some(idx) = out.iter().position(|(k, _)| k == "content-type") {
                    out[idx].1 = mime;
                } else {
                    out.push(("content-type".into(), mime));
                }
            }
        }
        for (k, v) in cors {
            if !out.iter().any(|(ek, _)| ek == k) {
                out.push((k.clone(), v.clone()));
            }
        }
        for (k, v) in [
            ("access-control-expose-headers", "Content-Range, Content-Length, Accept-Ranges"),
            ("timing-allow-origin", "*"),
        ] {
            if let Some(idx) = out.iter().position(|(ek, _)| ek == k) {
                out[idx].1 = v.into();
            } else {
                out.push((k.into(), v.into()));
            }
        }

        let mut res = Response::new(empty_body());
        *res.status_mut() = StatusCode::from_u16(out_status).unwrap_or(StatusCode::BAD_GATEWAY);
        apply_response_headers(res.headers_mut(), &out);
        if method == reqwest::Method::HEAD {
            return res;
        }
        let proxy = self.clone();
        let token_owned = token.to_string();
        let stream = upstream.bytes_stream().then(move |chunk| {
            let p = proxy.clone();
            let t = token_owned.clone();
            async move {
                match chunk {
                    Ok(bytes) => {
                        {
                            let mut g = p.inner.lock().await;
                            if let Some(e) = g.entries.get_mut(&t) {
                                e.bytes_downloaded += bytes.len() as i64;
                            }
                        }
                        Ok::<Frame<Bytes>, std::io::Error>(Frame::data(bytes))
                    }
                    Err(e) => Err(std::io::Error::other(e.to_string())),
                }
            }
        });
        *res.body_mut() = BodyExt::boxed(StreamBody::new(stream));
        res
    }

    #[allow(clippy::too_many_arguments)]
    async fn retry_stream(
        &self,
        token: &str,
        method: reqwest::Method,
        headers: HashMap<String, String>,
        strip_offset: i64,
        detected_mime: Option<String>,
        client_wanted_full: bool,
        attempt: usize,
        cors: &[(String, String)],
    ) -> Response<ProxyBody> {
        {
            let mut g = self.inner.lock().await;
            if let Some(e) = g.entries.get_mut(token) {
                e.resolved_url = None;
            }
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
        let target = {
            let g = self.inner.lock().await;
            g.entries.get(token).map(|e| e.url.clone()).unwrap_or_default()
        };
        self.pipe_upstream(
            token,
            &target,
            method,
            headers,
            strip_offset,
            detected_mime,
            client_wanted_full,
            0,
            attempt + 1,
            cors,
        )
        .await
    }
}

/// 供 services/mod.rs 的 "parse:proxy-hls" 通道调用。
pub async fn register_hls_proxy(
    state: &AppState,
    url: &str,
    referer: Option<&str>,
) -> Result<String, String> {
    let headers = match referer.filter(|r| !r.is_empty()) {
        Some(r) => {
            let mut h = HashMap::new();
            h.insert("Referer".to_string(), r.to_string());
            Some(h)
        }
        None => None,
    };
    state.local_proxy.register_hls_proxy(url, headers, None).await
}

struct StreamParts {
    url: String,
    headers: HashMap<String, String>,
    file_name: String,
    static_content_type: Option<String>,
    static_body: Option<Vec<u8>>,
}

fn stream_entry_json(e: &StreamEntry) -> Value {
    let mut m = Map::new();
    m.insert("token".into(), Value::String(e.token.clone()));
    m.insert("url".into(), Value::String(e.url.clone()));
    m.insert(
        "headers".into(),
        Value::Object(
            e.headers
                .iter()
                .map(|(k, v)| (k.clone(), Value::String(v.clone())))
                .collect(),
        ),
    );
    m.insert("fileName".into(), Value::String(e.file_name.clone()));
    m.insert("proxyUrl".into(), Value::String(e.proxy_url.clone()));
    m.insert("expiresAt".into(), Value::from(e.expires_at));
    m.insert("bytesDownloaded".into(), Value::from(e.bytes_downloaded));
    if let Some(v) = e.accelerate {
        m.insert("accelerate".into(), Value::Bool(v));
    }
    if let Some(v) = e.concurrency {
        m.insert("concurrency".into(), Value::from(v));
    }
    if let Some(v) = &e.static_content_type {
        m.insert("staticContentType".into(), Value::String(v.clone()));
    }
    if let Some(v) = e.strip_offset {
        m.insert("stripOffset".into(), Value::from(v));
    }
    if let Some(v) = &e.detected_mime {
        m.insert("detectedMime".into(), Value::String(v.clone()));
    }
    if let Some(v) = e.accepts_ranges {
        m.insert("acceptsRanges".into(), Value::Bool(v));
    }
    if let Some(v) = e.total_size {
        m.insert("totalSize".into(), Value::from(v));
    }
    if let Some(v) = &e.resolved_url {
        m.insert("resolvedUrl".into(), Value::String(v.clone()));
    }
    Value::Object(m)
}

fn stream_entry_from_json(v: &Value) -> StreamParts {
    let headers = get(v, "headers")
        .and_then(|h| h.as_object())
        .map(|m| {
            m.iter()
                .filter_map(|(k, val)| Some((k.clone(), val.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default();
    StreamParts {
        url: get(v, "url").map(jstr).unwrap_or_default(),
        headers,
        file_name: get(v, "fileName").map(jstr).unwrap_or_default(),
        static_content_type: get(v, "staticContentType")
            .and_then(|x| x.as_str())
            .map(|s| s.to_string()),
        static_body: None,
    }
}

#[allow(dead_code)]
fn parse_static_body(v: &Value) -> Option<Vec<u8>> {
    match v {
        Value::String(s) => Some(s.as_bytes().to_vec()),
        Value::Array(arr) => arr
            .iter()
            .map(|x| x.as_u64().map(|n| n as u8))
            .collect::<Option<Vec<u8>>>(),
        Value::Object(m) => get(&Value::Object(m.clone()), "data")
            .and_then(|d| d.as_array())
            .and_then(|arr| {
                arr.iter()
                    .map(|x| x.as_u64().map(|n| n as u8))
                    .collect::<Option<Vec<u8>>>()
            }),
        _ => None,
    }
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    OsRng.fill_bytes(&mut buf);
    let mut out = String::with_capacity(bytes * 2);
    for b in buf {
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn encode_uri_component(s: &str) -> String {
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

#[allow(dead_code)]
fn sanitize_file_name(name: &str) -> String {
    let raw = name.trim();
    let input = if raw.is_empty() { "stream.mp4" } else { raw };
    let cleaned = BAD_FILE_RE.replace_all(input, "_").trim().to_string();
    if cleaned.is_empty() { "stream.mp4".into() } else { cleaned }
}

fn origin_of(u: &Url) -> String {
    let mut s = format!("{}://{}", u.scheme(), u.host_str().unwrap_or(""));
    if let Some(port) = u.port() {
        let _ = write!(&mut s, ":{port}");
    }
    s
}

fn req_header(req: &Request<Incoming>, name: &str) -> Option<String> {
    req.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string())
}

fn is_authorized_origin(origin: Option<&str>) -> bool {
    match origin {
        None => true,
        Some(o) => ALLOWED_ORIGINS.contains(o),
    }
}

fn cors_headers(origin: Option<&str>) -> Vec<(String, String)> {
    let mut out = vec![("vary".into(), "Origin".into())];
    if let Some(o) = origin {
        if ALLOWED_ORIGINS.contains(o) {
            out.push(("access-control-allow-origin".into(), o.to_string()));
        }
    }
    out
}

fn empty_body() -> ProxyBody {
    Full::new(Bytes::new())
        .map_err(|never| match never {})
        .boxed()
}

fn full_response(status: u16, headers: &[(String, String)], body: Bytes) -> Response<ProxyBody> {
    let mut res = Response::new(Full::new(body).map_err(|never| match never {}).boxed());
    *res.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    apply_response_headers(res.headers_mut(), headers);
    res
}

fn apply_response_headers(target: &mut hyper::HeaderMap, headers: &[(String, String)]) {
    for (k, v) in headers {
        if let (Ok(name), Ok(val)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            target.insert(name, val);
        }
    }
}

fn build_forward_headers(entry: &HashMap<String, String>) -> HashMap<String, String> {
    entry
        .iter()
        .filter(|(k, v)| {
            let low = k.to_lowercase();
            !matches!(low.as_str(), "host" | "connection" | "content-length" | "transfer-encoding" | "accept-encoding")
                && !v.is_empty()
        })
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

fn to_header_map(headers: &HashMap<String, String>) -> HeaderMap {
    let mut out = HeaderMap::new();
    let mut has_ua = false;
    for (k, v) in headers {
        let low = k.to_lowercase();
        if matches!(low.as_str(), "host" | "connection" | "content-length" | "transfer-encoding" | "accept-encoding") {
            continue;
        }
        if low == "user-agent" {
            has_ua = true;
        }
        if let (Ok(name), Ok(val)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            out.insert(name, val);
        }
    }
    if !has_ua {
        out.insert(reqwest::header::USER_AGENT, HeaderValue::from_static(DEFAULT_UA));
    }
    out
}

fn merge_headers(target: &mut HeaderMap, extra: &HashMap<String, String>) {
    for (k, v) in extra {
        if let (Ok(name), Ok(val)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            target.insert(name, val);
        }
    }
}

/// 检测媒体流开头的防和谐伪装前缀，返回真实媒体魔数的起始偏移与对应 MIME。
pub fn detect_fake_prefix(buf: &[u8]) -> (i64, Option<String>) {
    let match_at = |offset: usize| -> Option<&'static str> {
        if offset + 8 <= buf.len() && &buf[offset + 4..offset + 8] == b"ftyp" {
            let size = u32::from_be_bytes([
                buf[offset],
                buf[offset + 1],
                buf[offset + 2],
                buf[offset + 3],
            ]);
            if (8..=128).contains(&size) {
                return Some("video/mp4");
            }
        }
        if offset + 4 <= buf.len() {
            match &buf[offset..offset + 4] {
                [0x1a, 0x45, 0xdf, 0xa3] => return Some("video/x-matroska"),
                [0x46, 0x4c, 0x56, 0x01] => return Some("video/x-flv"),
                _ => {}
            }
        }
        None
    };
    if let Some(m) = match_at(0) {
        return (0, Some(m.into()));
    }
    let limit = (buf.len().min(PROBE_BYTES) as i64 - 4).max(0) as usize;
    for i in 1..=limit {
        if let Some(m) = match_at(i) {
            return (i as i64, Some(m.into()));
        }
    }
    (0, None)
}

fn rewrite_m3u8(body: &str, base_url: &str, proxy_endpoint: &str) -> String {
    let base = Url::parse(base_url).ok();
    let to_proxy = |raw: &str| -> String {
        let Some(b) = base.as_ref() else { return raw.to_string() };
        match b.join(raw.trim()) {
            Ok(abs) => format!("{proxy_endpoint}?u={}", encode_uri_component(abs.as_str())),
            Err(_) => raw.to_string(),
        }
    };
    body.split('\n')
        .map(|line| {
            let line = line.trim_end_matches('\r');
            let trimmed = line.trim();
            if trimmed.is_empty() {
                return line.to_string();
            }
            if trimmed.starts_with('#') {
                URI_ATTR_RE
                    .replace_all(line, |caps: &regex::Captures| {
                        format!("URI=\"{}\"", to_proxy(&caps[1]))
                    })
                    .into_owned()
            } else {
                to_proxy(trimmed)
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 手动逐跳重定向的流式请求（reqwest redirect policy = none）。
async fn send_follow(
    client: &reqwest::Client,
    method: reqwest::Method,
    start_url: &str,
    headers: HeaderMap,
    timeout: Duration,
    max_redirects: usize,
    block_private: bool,
) -> Result<(reqwest::Response, String, usize), String> {
    let mut current = start_url.to_string();
    for hop in 0..=max_redirects {
        let parsed = Url::parse(&current).map_err(|_| "Bad upstream URL".to_string())?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err("Invalid URL scheme".into());
        }
        if block_private && is_private_host(parsed.host_str().unwrap_or("")) {
            return Err("Private address blocked".into());
        }
        let resp = client
            .request(method.clone(), &current)
            .headers(headers.clone())
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    "Upstream timeout".to_string()
                } else {
                    e.to_string()
                }
            })?;
        let status = resp.status().as_u16();
        if (300..400).contains(&status) {
            if let Some(loc) = resp.headers().get(reqwest::header::LOCATION).and_then(|v| v.to_str().ok()) {
                if hop < max_redirects {
                    let base = Url::parse(&current).map_err(|_| "Bad upstream URL".to_string())?;
                    let next = base.join(loc).map_err(|_| "Invalid redirect URL".to_string())?;
                    current = next.to_string();
                    continue;
                }
            }
        }
        return Ok((resp, current, hop));
    }
    Err("Too many redirects".into())
}
