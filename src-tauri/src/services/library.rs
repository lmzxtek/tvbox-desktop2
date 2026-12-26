//! 收藏与观看历史（与 TS library.ts 一致）。
//! 两者均以 `${siteKey}::${vodId}` 为主键；历史按归一化片名分组，最多保留 200 条。

use crate::services::util::{as_array, get, i64_or, jstr, now_ms, num_or, obj, set_str, s};
use crate::services::AppState;
use serde_json::{Map, Value};
use std::collections::HashMap;

const FAVORITES: &str = "favorites";
const HISTORY: &str = "history";
const MAX_HISTORY: usize = 200;

pub fn item_key(site_key: &str, vod_id: &str) -> String {
    format!("{site_key}::{vod_id}")
}

async fn read_favorites(state: &AppState) -> Vec<Value> {
    let list = state.store.read(FAVORITES, Value::Array(Vec::new())).await;
    as_array(Some(&list))
}

async fn read_history(state: &AppState) -> Vec<Value> {
    let list = state.store.read(HISTORY, Value::Array(Vec::new())).await;
    as_array(Some(&list))
}

fn row_key(item: &Value) -> String {
    item_key(
        &get(item, "siteKey").map(jstr).unwrap_or_default(),
        &get(item, "vodId").map(jstr).unwrap_or_default(),
    )
}

fn updated_at(item: &Value) -> i64 {
    i64_or(item, "updatedAt", 0)
}

/// 片名归一化键：全角转半角、统一小写、去掉空格与标点/符号（NFKC-lite）。
pub fn normalize_name(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        let c = if ('\u{FF01}'..='\u{FF5E}').contains(&c) {
            char::from_u32(c as u32 - 0xFEE0).unwrap_or(c)
        } else if c == '\u{3000}' {
            ' '
        } else {
            c
        };
        for lower in c.to_lowercase() {
            if lower.is_alphanumeric() {
                out.push(lower);
            }
        }
    }
    if out.is_empty() {
        name.trim().to_lowercase()
    } else {
        out
    }
}

fn sort_favorites(list: &mut Vec<Value>) {
    list.sort_by(|a, b| i64_or(b, "addedAt", 0).cmp(&i64_or(a, "addedAt", 0)));
}

fn group_history(list: &[Value]) -> Vec<Value> {
    let mut groups: Vec<Value> = Vec::new();
    let mut index = HashMap::<String, usize>::new();
    for item in list {
        let key = normalize_name(&get(item, "name").map(jstr).unwrap_or_default());
        if let Some(&i) = index.get(&key) {
            if let Some(items) = groups[i].as_object_mut().and_then(|m| m.get_mut("items")).and_then(|v| v.as_array_mut()) {
                items.push(item.clone());
            }
        } else {
            index.insert(key.clone(), groups.len());
            let mut g = obj();
            set_str(&mut g, "key", key);
            if let Some(v) = get(item, "name") {
                g.insert("name".into(), v.clone());
            }
            if let Some(v) = get(item, "pic") {
                g.insert("pic".into(), v.clone());
            }
            g.insert("items".into(), Value::Array(vec![item.clone()]));
            if let Some(v) = get(item, "updatedAt") {
                g.insert("updatedAt".into(), v.clone());
            }
            groups.push(Value::Object(g));
        }
    }
    for g in &mut groups {
        let Some(m) = g.as_object_mut() else { continue };
        let Some(items) = m.get_mut("items").and_then(|v| v.as_array_mut()) else { continue };
        items.sort_by(|a, b| updated_at(b).cmp(&updated_at(a)));
    }
    for g in &mut groups {
        let Some(m) = g.as_object_mut() else { continue };
        let Some(items) = m.get("items").and_then(|v| v.as_array()).cloned() else { continue };
        let Some(first) = items.first() else { continue };
        let name = get(first, "name").cloned();
        let pic = get(first, "pic")
            .cloned()
            .or_else(|| items.iter().find_map(|i| get(i, "pic").filter(|p| !p.is_null()).cloned()));
        let at = get(first, "updatedAt").cloned();
        if let Some(v) = name {
            m.insert("name".into(), v);
        }
        if let Some(p) = pic {
            m.insert("pic".into(), p);
        } else {
            m.remove("pic");
        }
        if let Some(v) = at {
            m.insert("updatedAt".into(), v);
        }
    }
    groups.sort_by(|a, b| updated_at(b).cmp(&updated_at(a)));
    groups
}

pub async fn get_library(state: &AppState) -> Result<Value, String> {
    let mut favorites = read_favorites(state).await;
    sort_favorites(&mut favorites);
    let history = group_history(&read_history(state).await);
    let mut out = obj();
    out.insert("favorites".into(), Value::Array(favorites));
    out.insert("history".into(), Value::Array(history));
    Ok(Value::Object(out))
}

pub async fn toggle_favorite(state: &AppState, input: &Map<String, Value>) -> Result<Value, String> {
    let key = item_key(&s(input.get("siteKey")), &s(input.get("vodId")));
    let mut list = read_favorites(state).await;
    let favorited = if let Some(pos) = list.iter().position(|f| row_key(f) == key) {
        list.remove(pos);
        false
    } else {
        let mut item = input.clone();
        item.insert("addedAt".into(), Value::from(now_ms()));
        list.push(Value::Object(item));
        true
    };
    state.store.write(FAVORITES, Value::Array(list)).await?;
    let mut out = obj();
    out.insert("favorited".into(), Value::Bool(favorited));
    Ok(Value::Object(out))
}

pub async fn remove_favorite(state: &AppState, key: &str) -> Result<(), String> {
    let list = read_favorites(state).await;
    let next: Vec<Value> = list.into_iter().filter(|f| row_key(f) != key).collect();
    state.store.write(FAVORITES, Value::Array(next)).await?;
    Ok(())
}

pub async fn clear_favorites(state: &AppState) -> Result<(), String> {
    state.store.write(FAVORITES, Value::Array(Vec::new())).await?;
    Ok(())
}

pub async fn record_history(state: &AppState, input: &Map<String, Value>) -> Result<(), String> {
    let key = item_key(&s(input.get("siteKey")), &s(input.get("vodId")));
    let mut list = read_history(state).await;
    let pos = list.iter().position(|h| row_key(h) == key);
    let prev = pos.and_then(|i| list.get(i).cloned());
    let input_v = Value::Object(input.clone());

    let mut next = input.clone();
    next.insert("updatedAt".into(), Value::from(now_ms()));

    // 同一集时，只有这次真的拿到了时长才允许改写进度；否则沿用上一次记下的进度。
    if let Some(prev) = prev {
        if i64_or(&prev, "lineIndex", 0) == i64_or(&input_v, "lineIndex", 0)
            && i64_or(&prev, "epIndex", 0) == i64_or(&input_v, "epIndex", 0)
        {
            let known = num_or(&input_v, "duration", 0.0) > 0.0;
            let position = if known {
                input.get("position").cloned().unwrap_or(Value::Null)
            } else {
                get(&prev, "position").cloned().unwrap_or(Value::Null)
            };
            let duration = if known {
                input.get("duration").cloned().unwrap_or(Value::Null)
            } else {
                get(&prev, "duration").cloned().unwrap_or(Value::Null)
            };
            next.insert("position".into(), position);
            next.insert("duration".into(), duration);
        }
    }
    if let Some(i) = pos {
        list.remove(i);
    }
    list.insert(0, Value::Object(next));
    list.sort_by(|a, b| updated_at(b).cmp(&updated_at(a)));
    list.truncate(MAX_HISTORY);
    state.store.write(HISTORY, Value::Array(list)).await?;
    Ok(())
}

pub async fn remove_history_group(state: &AppState, key: &str) -> Result<(), String> {
    let list = read_history(state).await;
    let next: Vec<Value> = list
        .into_iter()
        .filter(|h| normalize_name(&get(h, "name").map(jstr).unwrap_or_default()) != key)
        .collect();
    state.store.write(HISTORY, Value::Array(next)).await?;
    Ok(())
}

pub async fn clear_history(state: &AppState) -> Result<(), String> {
    state.store.write(HISTORY, Value::Array(Vec::new())).await?;
    Ok(())
}
