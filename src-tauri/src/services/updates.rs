//! GitHub Releases 更新检查与启动提示（与 TS updates.ts 一致）。

use crate::services::http::{self, RequestOptions};
use crate::services::util::{encode_uri_component, get, i64_or, jstr, now_ms, obj, set_str, s};
use crate::services::AppState;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

const REPOSITORY: &str = "Guobamao/tvbox-desktop";
const LATEST_RELEASE_API: &str = "https://api.github.com/repos/Guobamao/tvbox-desktop/releases/latest";
const DISMISS_STORE: &str = "update-dismiss";
const DISMISS_TTL_MS: i64 = 24 * 60 * 60 * 1000;
static VERSION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[\da-z.-]+)?(?:\+[\da-z.-]+)?$")
        .expect("valid semver regex")
});

struct ParsedVersion {
    parts: [u128; 3],
    prerelease: bool,
}

fn parse_version(version: &str) -> Option<ParsedVersion> {
    let caps = VERSION_RE.captures(version.trim())?;
    Some(ParsedVersion {
        parts: [
            caps.get(1)?.as_str().parse::<u128>().ok()?,
            caps.get(2)?.as_str().parse::<u128>().ok()?,
            caps.get(3)?.as_str().parse::<u128>().ok()?,
        ],
        prerelease: caps.get(4).is_some(),
    })
}

fn status_result(status: &str) -> Value {
    let mut m = obj();
    set_str(&mut m, "status", status.to_string());
    Value::Object(m)
}

fn error_result(message: &str) -> Value {
    let mut m = obj();
    set_str(&mut m, "status", "error".into());
    set_str(&mut m, "message", message.to_string());
    Value::Object(m)
}

pub async fn check_for_update(current_version: &str) -> Result<Value, String> {
    let Some(current) = parse_version(current_version) else {
        return Ok(error_result("无法识别当前应用版本号"));
    };
    let mut header = std::collections::HashMap::new();
    header.insert("Accept".to_string(), "application/vnd.github+json".to_string());
    let response = match http::request(LATEST_RELEASE_API, RequestOptions {
        header,
        timeout: Some(10),
        allow_http_error: true,
        ..Default::default()
    }).await {
        Ok(res) => res,
        Err(_) => return Ok(error_result("暂时无法获取 GitHub 发布信息，请稍后重试")),
    };
    if response.status == 404 {
        return Ok(status_result("no-release"));
    }
    if !response.ok {
        return Ok(error_result(&format!("检查更新失败，GitHub 返回 HTTP {}", response.status)));
    }
    let text = http::decode_response(&response, Some("utf-8"));
    let Ok(release) = serde_json::from_str::<Value>(&text) else {
        return Ok(error_result("暂时无法获取 GitHub 发布信息，请稍后重试"));
    };
    if bool_or_json(&release, "draft") || bool_or_json(&release, "prerelease") {
        return Ok(status_result("no-release"));
    }
    let tag = get(&release, "tag_name").map(jstr).unwrap_or_default().trim().to_string();
    let Some(latest) = parse_version(&tag) else {
        return Ok(error_result("无法识别 GitHub 发布版本号"));
    };
    if latest.prerelease {
        return Ok(status_result("no-release"));
    }
    let changed = (0..3).find(|&i| latest.parts[i] != current.parts[i]);
    let available = match changed {
        None => current.prerelease,
        Some(i) => latest.parts[i] > current.parts[i],
    };
    let version = tag.strip_prefix('v').or_else(|| tag.strip_prefix('V')).unwrap_or(&tag).to_string();
    if !available {
        let mut m = obj();
        set_str(&mut m, "status", "up-to-date".into());
        set_str(&mut m, "version", version);
        return Ok(Value::Object(m));
    }
    let mut m = obj();
    set_str(&mut m, "status", "available".into());
    set_str(&mut m, "version", version);
    set_str(
        &mut m,
        "releaseUrl",
        format!("https://github.com/{REPOSITORY}/releases/tag/{}", encode_uri_component(&tag)),
    );
    Ok(Value::Object(m))
}

fn bool_or_json(v: &Value, key: &str) -> bool {
    matches!(get(v, key), Some(Value::Bool(true)))
}

pub async fn startup_update(state: &AppState, current_version: &str) -> Result<Value, String> {
    let dismissed = state.store.read(DISMISS_STORE, Value::Object(obj())).await;
    let version = s(get(&dismissed, "version"));
    let at = i64_or(&dismissed, "at", 0);
    if !version.is_empty() && now_ms() - at < DISMISS_TTL_MS {
        return Ok(Value::Null);
    }
    let res = check_for_update(current_version).await?;
    if get(&res, "status").and_then(|v| v.as_str()) == Some("available") {
        Ok(res)
    } else {
        Ok(Value::Null)
    }
}

pub async fn dismiss_startup_update(state: &AppState, current_version: &str) -> Result<(), String> {
    let res = check_for_update(current_version).await?;
    let version = if get(&res, "status").and_then(|v| v.as_str()) == Some("available") {
        s(get(&res, "version"))
    } else {
        current_version.to_string()
    };
    let mut m = obj();
    set_str(&mut m, "version", version);
    m.insert("at".into(), Value::from(now_ms()));
    state.store.write(DISMISS_STORE, Value::Object(m)).await?;
    Ok(())
}
