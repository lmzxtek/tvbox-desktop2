//! 设置读写：默认配置与本地 stored 的深合并（与 TS settings.ts 一致）。

use crate::services::http::DEFAULT_UA;
use crate::services::util::{get, merge_object, obj};
use crate::services::AppState;
use serde_json::Value;

const NAME: &str = "settings";

fn default_settings() -> Value {
    serde_json::json!({
        "concurrency": 8,
        "timeout": 20,
        "userAgent": DEFAULT_UA,
        "theme": "system",
        "accent": "#2563EB",
        "density": "compact",
        "sidebarCollapsed": false,
        "homeSites": [],
        "externalPlayer": {
            "command": "",
            "args": ["{url}"],
            "prefer": ["PotPlayer", "mpv", "VLC"]
        },
        "window": { "width": 1440, "height": 900 },
        "danmaku": {
            "enabled": false,
            "apiBase": "",
            "opacity": 0.8,
            "fontSize": 22,
            "area": 50,
            "speed": 7,
            "antiOverlap": true,
            "modes": [0, 1, 2]
        },
        "filterAds": true,
        "autoPlayNext": true,
        "adFilterConfig": {
            "enableDomainRule": true,
            "enableHeuristicRule": true,
            "customAdDomains": [],
            "customSafeDomains": [],
            "maxAutoSkipDuration": 180,
            "maxRemovalRatio": 0.35
        }
    })
}

pub async fn get_settings(state: &AppState) -> Value {
    let stored_val = state.store.read(NAME, Value::Object(obj())).await;
    let stored = stored_val.as_object().cloned().unwrap_or_else(obj);
    let stored_v = Value::Object(stored);
    let defaults = default_settings();

    let mut out = match merge_object(&defaults, &stored_v) {
        Value::Object(m) => m,
        _ => defaults.as_object().cloned().unwrap_or_else(obj),
    };

    // homeSites: 只保留非空字符串
    let home_sites: Vec<Value> = get(&stored_v, "homeSites")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|x| x.as_str().is_some_and(|t| !t.is_empty()))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    out.insert("homeSites".into(), Value::Array(home_sites));

    // externalPlayer / window / danmaku 各自浅合并
    for key in ["externalPlayer", "window", "danmaku"] {
        let base = get(&defaults, key).cloned().unwrap_or_else(|| Value::Object(obj()));
        let patch = get(&stored_v, key)
            .filter(|v| v.is_object())
            .cloned()
            .unwrap_or_else(|| Value::Object(obj()));
        out.insert(key.into(), merge_object(&base, &patch));
    }
    if let Some(modes) = get(&stored_v, "danmaku")
        .and_then(|d| get(d, "modes"))
        .and_then(|v| v.as_array())
    {
        if let Some(Value::Object(dm)) = out.get_mut("danmaku") {
            dm.insert("modes".into(), Value::Array(modes.clone()));
        }
    }

    // adFilterConfig: 逐字段 ?? 语义，数组字段必须是数组
    let def_cfg = get(&defaults, "adFilterConfig").cloned().unwrap_or_else(|| Value::Object(obj()));
    let cfg = get(&stored_v, "adFilterConfig");
    let mut out_cfg = obj();
    for (k, dv) in def_cfg.as_object().map(|m| m.iter()).into_iter().flatten() {
        let val = cfg
            .and_then(|c| get(c, k))
            .filter(|v| !v.is_null())
            .cloned()
            .unwrap_or_else(|| dv.clone());
        let val = if k == "customAdDomains" || k == "customSafeDomains" {
            if val.is_array() { val } else { dv.clone() }
        } else {
            val
        };
        out_cfg.insert(k.clone(), val);
    }
    out.insert("adFilterConfig".into(), Value::Object(out_cfg));
    Value::Object(out)
}

pub async fn save_settings(state: &AppState, patch: &Value) -> Result<Value, String> {
    let next = merge_object(&get_settings(state).await, patch);
    state.store.write(NAME, next.clone()).await?;
    Ok(next)
}
