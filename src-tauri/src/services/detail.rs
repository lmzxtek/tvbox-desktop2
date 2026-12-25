//! 影片详情：CMS / 网页规则 / T4 蜘蛛。
//! 与 src-main/services/detail.ts 语义对齐。

use crate::services::cms::{build_cms_url, is_cms_ok, CmsQuery};
use crate::services::common::{cms_item_to_vod, empty_vod, parse_lines};
use crate::services::config::is_spider_site;
use crate::services::html::HtmlDoc;
use crate::services::http::{fetch_text, parse_loose_json, RequestOptions};
use crate::services::settings::get_settings;
use crate::services::sites::{get_site, resolve_header};
use crate::services::spider;
use crate::services::util::{collapse_ws, get, i64_or, jstr, set_str, strip_html_tags};
use crate::services::AppState;
use serde_json::{Map, Value};
use std::collections::HashMap;

fn str_or(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(other) => jstr(other),
    }
}

fn rule_of<'a>(site: &'a Value, key: &str) -> Option<&'a str> {
    get(site, "rules").and_then(|r| get(r, key)).and_then(|v| v.as_str())
}

async fn req_options(state: &AppState, site: &Value, url: &str) -> RequestOptions {
    let settings = get_settings(state).await;
    let timeout = i64_or(site, "timeout", i64_or(&settings, "timeout", 20)).max(1) as u64;
    let header: HashMap<String, String> = resolve_header(state, site, url).await.unwrap_or_default();
    RequestOptions { header, timeout: Some(timeout), ..Default::default() }
}

async fn detail_cms(state: &AppState, site: &Value, vod_id: &str) -> Result<Value, String> {
    let api = get(site, "api").map(jstr).unwrap_or_default();
    let url = build_cms_url(&api, &CmsQuery {
        ac: Some("detail".into()),
        ids: Some(vod_id.into()),
        ..Default::default()
    });
    let options = req_options(state, site, &url).await;
    let text = fetch_text(&url, options).await?;
    let payload = parse_loose_json(&text)?;
    if !is_cms_ok(&payload) {
        let msg = str_or(get(&payload, "msg"));
        return Err(format!("接口返回异常：{}", if msg.is_empty() { "code 非成功".into() } else { msg }));
    }
    let raw = crate::services::util::as_array(get(&payload, "list"))
        .into_iter()
        .next()
        .ok_or_else(|| "接口没有返回该影片的详情".to_string())?;
    let mut base = cms_item_to_vod(&raw, site).as_object().cloned().unwrap_or_default();
    let content = str_or(get(&raw, "vod_content").or_else(|| get(&raw, "vod_blurb")));
    set_str(&mut base, "vod_content", strip_html_tags(&content));
    let lines = parse_lines(
        &str_or(get(&raw, "vod_play_from")),
        &str_or(get(&raw, "vod_play_url")),
        &str_or(get(&raw, "vod_play_note")),
    );
    base.insert("lines".into(), Value::Array(lines));
    Ok(Value::Object(base))
}

fn collect_episodes(doc: &HtmlDoc, scope: scraper::ElementRef<'_>, play_item: Option<&str>) -> Vec<Value> {
    let mut episodes = Vec::new();
    for anchor in doc.select_all_within(scope, play_item) {
        let Some(url) = doc.attr(anchor, "href").map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) else {
            continue;
        };
        let label = collapse_ws(&doc.text_of(anchor));
        let mut m = Map::new();
        set_str(&mut m, "name", if label.is_empty() { format!("第{}集", episodes.len() + 1) } else { label });
        set_str(&mut m, "url", url);
        m.insert("index".into(), Value::from(episodes.len() as i64));
        episodes.push(Value::Object(m));
    }
    episodes
}

async fn detail_html(state: &AppState, site: &Value, vod_id: &str) -> Result<Value, String> {
    let lower = vod_id.to_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("该网页规则站没有解析出可用的详情页地址".into());
    }
    let options = req_options(state, site, vod_id).await;
    let text = fetch_text(vod_id, options).await?;
    let doc = HtmlDoc::parse(&text, vod_id);
    let scope = doc.select("body").into_iter().next()
        .or_else(|| doc.select("html").into_iter().next())
        .ok_or_else(|| "详情页没有解析出内容，规则可能已失效".to_string())?;

    let name = {
        let extracted = doc.extract(scope, rule_of(site, "detailName"), &["Text"]);
        if !extracted.is_empty() {
            extracted
        } else {
            doc.select("h1").into_iter().next()
                .map(|el| doc.text_of(el))
                .filter(|v| !v.is_empty())
                .or_else(|| {
                    doc.select("title").into_iter().next()
                        .map(|el| doc.text_of(el))
                        .filter(|v| !v.is_empty())
                })
                .unwrap_or_default()
        }
    };
    let content = collapse_ws(&doc.extract(scope, rule_of(site, "detailContent"), &["Text"]));
    let pic = doc.extract(scope, rule_of(site, "pic"), &["data-src", "data-original", "src"]);
    let play_item = rule_of(site, "playItem");
    let play_list = rule_of(site, "playList");

    let mut lines: Vec<Value> = Vec::new();
    let containers = doc.select_all_within(scope, play_list);
    if !containers.is_empty() && play_item.is_some() {
        for (i, container) in containers.iter().enumerate() {
            let episodes = collect_episodes(&doc, *container, play_item);
            if episodes.is_empty() {
                continue;
            }
            let label = doc.attr(*container, "data-name")
                .filter(|v| !v.is_empty())
                .or_else(|| {
                    doc.select_all_within(*container, Some("h3,h2,.title,.name"))
                        .into_iter()
                        .next()
                        .map(|el| doc.text_of(el))
                        .filter(|v| !v.is_empty())
                })
                .unwrap_or_else(|| format!("线路{}", i + 1));
            let mut m = Map::new();
            set_str(&mut m, "name", label);
            m.insert("episodes".into(), Value::Array(episodes));
            lines.push(Value::Object(m));
        }
    }
    if lines.is_empty() {
        if let Some(item) = play_item {
            let episodes = collect_episodes(&doc, scope, Some(item));
            if !episodes.is_empty() {
                let mut m = Map::new();
                set_str(&mut m, "name", "默认线路".into());
                m.insert("episodes".into(), Value::Array(episodes));
                lines.push(Value::Object(m));
            }
        }
    }

    if name.is_empty() && lines.is_empty() {
        return Err("详情页没有解析出内容，规则可能已失效".into());
    }

    let mut ov = Map::new();
    set_str(&mut ov, "vod_id", vod_id.to_string());
    set_str(&mut ov, "vod_name", if name.is_empty() { vod_id.to_string() } else { name });
    set_str(&mut ov, "vod_pic", pic);
    let mut out = empty_vod(site, &ov).as_object().cloned().unwrap_or_default();
    set_str(&mut out, "vod_content", content);
    out.insert("lines".into(), Value::Array(lines));
    Ok(Value::Object(out))
}

pub async fn get_vod_detail(state: &AppState, site_key: &str, vod_id: &str) -> Result<Value, String> {
    let Some(site) = get_site(state, site_key).await? else {
        return Err("站点不存在或已被禁用".into());
    };
    let unsupported = str_or(get(&site, "unsupported"));
    if !unsupported.is_empty() {
        return Err(unsupported);
    }
    if vod_id.is_empty() {
        return Err("缺少影片 id".into());
    }

    if is_spider_site(&site) {
        spider::detail_content(state, &site, vod_id).await
    } else {
        match get(&site, "type").and_then(|v| v.as_i64()) {
            Some(3) | Some(4) => detail_cms(state, &site, vod_id).await,
            Some(1) => detail_html(state, &site, vod_id).await,
            _ => Err("该类型暂不支持获取详情".into()),
        }
    }
}
