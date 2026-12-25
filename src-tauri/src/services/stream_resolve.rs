//! 房间号频道（虎牙 / 抖音）的地址解析。
//! 与 src-main/services/streamResolve.ts 语义对齐。

use crate::services::http::{assert_public_http_url, client, DEFAULT_UA, RequestOptions};
use crate::services::util::{get, jstr, obj, set_opt_str, set_str};
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;
use url::Url;

/** 解析时不能设太短：抖音要先取一次首页拿 ttwid，再进房 */
const TIMEOUT: u64 = 12_000;

static ROOM_URL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(huya|douyin)://(\d+)$").unwrap());

fn apply_headers(
    mut req: reqwest::RequestBuilder,
    headers: &HashMap<String, String>,
) -> reqwest::RequestBuilder {
    for (k, v) in headers {
        if let Ok(name) = reqwest::header::HeaderName::from_bytes(k.as_bytes()) {
            if let Ok(val) = reqwest::header::HeaderValue::from_str(v) {
                req = req.header(name, val);
            }
        }
    }
    req
}

async fn fetch_raw(
    url: &str,
    headers: &[(&str, &str)],
    timeout_ms: u64,
) -> Result<(String, Vec<String>), String> {
    let mut options = RequestOptions {
        timeout: Some(timeout_ms.div_ceil(1000)),
        ..Default::default()
    };
    options.header.insert("user-agent".into(), DEFAULT_UA.into());
    options.header.insert("accept-language".into(), "zh-CN,zh;q=0.9".into());
    for (k, v) in headers {
        options.header.insert((*k).to_string(), (*v).to_string());
    }
    let mut current = match assert_public_http_url(url) {
        Ok(u) => u.to_string(),
        Err(e) => return Err(format!("解析失败：{e}")),
    };
    let timeout = Duration::from_millis(timeout_ms);
    let round_secs = timeout_ms.div_ceil(1000);
    let mut cookies = Vec::new();

    for _hop in 0..=5 {
        let req = apply_headers(client().get(&current).timeout(timeout), &options.header);
        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                if e.is_timeout() {
                    return Err(format!("解析超时（{round_secs}s）"));
                }
                return Err(format!("解析失败：{e}"));
            }
        };
        let status = resp.status().as_u16();
        if (300..400).contains(&status) {
            if let Some(loc) = resp.headers().get("location").and_then(|v| v.to_str().ok()) {
                let final_url = resp.url().to_string();
                let next = Url::parse(&final_url)
                    .ok()
                    .and_then(|base| base.join(loc).ok())
                    .ok_or_else(|| "解析失败：无效的重定向地址".to_string())
                    .and_then(|u| assert_public_http_url(u.as_str()).map_err(|e| format!("解析失败：{e}")))?;
                current = next.to_string();
                continue;
            }
        }
        for value in resp.headers().get_all("set-cookie") {
            if let Ok(s) = value.to_str() {
                cookies.push(s.split(';').next().unwrap_or("").to_string());
            }
        }
        let text = match resp.text().await {
            Ok(t) => t,
            Err(e) => {
                if e.is_timeout() {
                    return Err(format!("解析超时（{round_secs}s）"));
                }
                return Err(format!("解析失败：{e}"));
            }
        };
        return Ok((text, cookies));
    }
    Err(format!("解析超时（{round_secs}s）"))
}

/// 拉一个地址看它到底是哪种 m3u8：
/// 优先要 media 播放列表（有 #EXTINF），master 只当兜底。
async fn probe_playlist(url: &str, referer: &str) -> (bool, bool) {
    match fetch_raw(url, &[("referer", referer), ("accept", "*/*")], 8000).await {
        Ok((text, _)) => {
            if !text.contains("#EXTM3U") {
                return (false, false);
            }
            (true, text.contains("#EXTINF"))
        }
        Err(_) => (false, false),
    }
}

fn resolved_result(url: String, referer: &str, line: Option<String>) -> Value {
    let mut m = obj();
    set_str(&mut m, "url", url);
    set_str(&mut m, "referer", referer.to_string());
    set_opt_str(&mut m, "line", line);
    Value::Object(m)
}

fn huya_rank(cdn_type: Option<&str>) -> i64 {
    match cdn_type {
        Some("HS") => 0,
        Some("AL") => 2,
        _ => 1,
    }
}

async fn resolve_huya(room_id: &str) -> Result<Value, String> {
    let referer = "https://www.huya.com/";
    let (text, _) = fetch_raw(
        &format!("https://mp.huya.com/cache.php?m=Live&do=profileRoom&roomid={room_id}"),
        &[("referer", referer), ("accept", "application/json, text/plain, */*")],
        TIMEOUT,
    )
    .await?;

    let json: Value = serde_json::from_str(&text)
        .map_err(|_| "虎牙返回的不是 JSON，接口可能改了".to_string())?;
    let data = match get(&json, "data") {
        Some(v) if !v.is_null() => v,
        _ => {
            let msg = get(&json, "message").map(jstr).unwrap_or_default();
            return Err(if msg.is_empty() { "虎牙没有返回房间数据".to_string() } else { msg });
        }
    };
    let status = get(data, "liveStatus").map(jstr).unwrap_or_default().to_uppercase();
    if status == "OFF" || status.is_empty() {
        return Err("主播当前没有开播".into());
    }
    if status == "REPLAY" {
        return Err("主播当前没有开播（房间在放录像）".into());
    }

    let mut lines: Vec<(String, Option<String>)> = get(data, "stream")
        .and_then(|s| get(s, "hls"))
        .and_then(|h| get(h, "multiLine"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|l| {
                    let url = get(l, "url").map(jstr).unwrap_or_default();
                    if url.to_lowercase().contains(".m3u8") {
                        let cdn = get(l, "cdnType").map(jstr).filter(|s| !s.is_empty());
                        Some((url, cdn))
                    } else {
                        None
                    }
                })
                .collect()
        })
        .unwrap_or_default();
    if lines.is_empty() {
        return Err("虎牙没有给出 HLS 线路".into());
    }

    lines.sort_by_key(|(_, cdn)| huya_rank(cdn.as_deref()));
    let count = lines.len();
    let mut master_fallback: Option<(String, Option<String>)> = None;
    for (url, cdn) in &lines {
        let probe = probe_playlist(url, referer).await;
        if !probe.0 {
            continue;
        }
        if probe.1 {
            return Ok(resolved_result(url.clone(), referer, cdn.clone()));
        }
        if master_fallback.is_none() {
            master_fallback = Some((url.clone(), cdn.clone()));
        }
    }
    if let Some((url, cdn)) = master_fallback {
        return Ok(resolved_result(url, referer, cdn));
    }
    Err(format!("虎牙给了 {count} 条线路，但没有一条能拉下来"))
}

async fn resolve_douyin(web_rid: &str) -> Result<Value, String> {
    let referer = "https://live.douyin.com/";
    // 先进一次首页拿 ttwid：没有它进房接口会返回空数据
    let (_, home_cookies) = fetch_raw(referer, &[("accept", "text/html")], TIMEOUT).await?;
    let cookie = home_cookies.join("; ");

    let query = concat!(
        "aid=6383&app_name=douyin_web&live_id=1&device_platform=web&language=zh-CN",
        "&enter_from=web_live&cookie_enabled=true&screen_width=1920&screen_height=1080",
        "&browser_language=zh-CN&browser_platform=Win32&browser_name=Chrome&browser_version=126.0.0.0"
    );
    let (text, _) = fetch_raw(
        &format!("https://live.douyin.com/webcast/room/web/enter/?{query}&web_rid={web_rid}"),
        &[
            ("referer", &format!("{referer}{web_rid}")),
            ("cookie", &cookie),
            ("accept", "application/json, text/plain, */*"),
        ],
        TIMEOUT,
    )
    .await?;

    let json: Value = serde_json::from_str(&text)
        .map_err(|_| "抖音返回的不是 JSON，可能需要签名参数了".to_string())?;
    let room = get(&json, "data")
        .and_then(|d| get(d, "data"))
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first());
    let Some(room) = room else {
        return Err("抖音没有返回房间数据，房间号可能不对".into());
    };
    let status = get(room, "status").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64;
    if status == 4 {
        return Err("主播当前没有开播（本场已结束）".into());
    }
    if status != 2 {
        return Err("主播当前没有开播".into());
    }

    let map = get(room, "stream_url").and_then(|s| get(s, "hls_pull_url_map"));
    let mut pick = String::new();
    for key in ["FULL_HD1", "HD1", "SD1", "SD2"] {
        if let Some(url) = map.and_then(|m| get(m, key)).and_then(|v| v.as_str()) {
            if !url.is_empty() {
                pick = url.to_string();
                break;
            }
        }
    }
    if pick.is_empty() {
        if let Some(obj) = map.and_then(|m| m.as_object()) {
            if let Some(v) = obj.values().find_map(|v| v.as_str().filter(|s| !s.is_empty())) {
                pick = v.to_string();
            }
        }
    }
    if pick.is_empty() {
        return Err("抖音没有给出 HLS 线路".into());
    }
    let line = get(room, "owner")
        .and_then(|o| get(o, "nickname"))
        .map(jstr)
        .filter(|s| !s.is_empty());
    Ok(resolved_result(pick, referer, line))
}

/// 把 `huya://` / `douyin://` 房间地址换成能播的 m3u8。
pub async fn resolve_room_url(raw: &str) -> Result<Value, String> {
    let url = raw.trim();
    let Some(caps) = ROOM_URL_RE.captures(url) else {
        return Err(format!("不认识的房间地址：{url}"));
    };
    let platform = caps[1].to_lowercase();
    let room_id = &caps[2];
    if platform == "huya" {
        resolve_huya(room_id).await
    } else {
        resolve_douyin(room_id).await
    }
}
