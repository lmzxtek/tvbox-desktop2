//! 聚合搜索：CMS / 网页规则 / T4 蜘蛛，按并发数跑完所有可用站点并流式回报进度。
//! 与 src-main/services/search.ts 语义对齐。

use crate::services::cms::{build_cms_url, is_cms_ok, CmsQuery};
use crate::services::common::{cms_item_to_vod, empty_vod, site_failure};
use crate::services::config::is_spider_site;
use crate::services::html::HtmlDoc;
use crate::services::http::{fetch_text, parse_loose_json, RequestOptions};
use crate::services::settings::get_settings;
use crate::services::sites::{get_sites, resolve_header};
use crate::services::spider;
use crate::services::util::{
    as_array, bool_or, encode_uri_component, get, i64_or, jstr, now_ms, obj, set_str,
};
use crate::services::AppState;
use futures_util::stream::{self, StreamExt};
use regex::Regex;
use serde_json::Value;
use std::sync::atomic::Ordering;

const DEFAULT_LIMIT: i64 = 30;

fn rule_of<'a>(site: &'a Value, key: &str) -> Option<&'a str> {
    get(site, "rules").and_then(|r| get(r, key)).and_then(|v| v.as_str())
}

fn str_or(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(other) => jstr(other),
    }
}

async fn req_options(state: &AppState, site: &Value, url: &str) -> RequestOptions {
    let settings = get_settings(state).await;
    let timeout = i64_or(site, "timeout", i64_or(&settings, "timeout", 20)).max(1) as u64;
    let header = resolve_header(state, site, url).await.unwrap_or_default();
    RequestOptions { header, timeout: Some(timeout), ..Default::default() }
}

/// 取消当前进行中的搜索（递增令牌，旧搜索会在下一个检查点停下）。
pub fn cancel_search(state: &AppState) {
    state.search_token.fetch_add(1, Ordering::SeqCst);
}

/// 列出当前可以参与聚合搜索的站点。
pub async fn searchable_sites(state: &AppState) -> Result<Vec<Value>, String> {
    let sites = get_sites(state).await?;
    Ok(sites
        .into_iter()
        .filter(|s| {
            bool_or(s, "enabled", false)
                && bool_or(s, "searchable", false)
                && str_or(get(s, "unsupported")).is_empty()
        })
        .collect())
}

async fn search_cms(state: &AppState, site: &Value, wd: &str, limit: i64) -> Result<Vec<Value>, String> {
    let api = get(site, "api").map(jstr).unwrap_or_default();
    let ac = if Regex::new(r"(?i)\{ac\}").unwrap().is_match(&api) {
        "videolist"
    } else {
        "detail"
    };
    let url = build_cms_url(&api, &CmsQuery {
        ac: Some(ac.into()),
        wd: Some(wd.into()),
        pg: Some("1".into()),
        ..Default::default()
    });
    let options = req_options(state, site, &url).await;
    let text = fetch_text(&url, options).await?;
    let payload = parse_loose_json(&text)?;
    if !is_cms_ok(&payload) {
        let msg = str_or(get(&payload, "msg"));
        return Err(format!("接口返回异常：{}", if msg.is_empty() { "code 非成功".into() } else { msg }));
    }
    let list = as_array(get(&payload, "list"))
        .into_iter()
        .take(limit.max(0) as usize)
        .map(|item| cms_item_to_vod(&item, site))
        .filter(|v| {
            !str_or(get(v, "vod_name")).is_empty() && !str_or(get(v, "vod_id")).is_empty()
        })
        .collect();
    Ok(list)
}

async fn search_html(state: &AppState, site: &Value, wd: &str, limit: i64) -> Result<Vec<Value>, String> {
    let template = rule_of(site, "search")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| get(site, "api").map(jstr).unwrap_or_default().trim().to_string());
    static WD_RE: std::sync::LazyLock<Regex> =
        std::sync::LazyLock::new(|| Regex::new(r"(?i)\{(wd|kw|key|keyword)\}").unwrap());
    let target = WD_RE.replace_all(&template, encode_uri_component(wd)).into_owned();
    let lower = target.to_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return Err("网页规则站缺少可请求的搜索地址".into());
    }
    let options = req_options(state, site, &target).await;
    let text = fetch_text(&target, options).await?;
    let doc = HtmlDoc::parse(&text, &target);
    let list_rule = rule_of(site, "list").unwrap_or("").trim().to_string();
    let nodes = doc.select(&list_rule);
    if nodes.is_empty() {
        return Err("列表选择器没有匹配到节点，规则可能已失效".into());
    }
    let mut out = Vec::new();
    for node in nodes.into_iter().take(limit.max(0) as usize) {
        let link = doc.extract(node, rule_of(site, "link"), &["href", "Text"]);
        let name = doc.extract(node, rule_of(site, "name"), &["Text"]);
        if name.is_empty() {
            continue;
        }
        let pic = doc.extract(node, rule_of(site, "pic"), &["data-src", "data-original", "src"]);
        let remarks = doc.extract(node, rule_of(site, "remarks"), &["Text"]);
        let vod_id = if !link.is_empty() { link } else { name.clone() };
        let mut ov = obj();
        set_str(&mut ov, "vod_id", vod_id);
        set_str(&mut ov, "vod_name", name);
        set_str(&mut ov, "vod_pic", pic);
        set_str(&mut ov, "vod_remarks", remarks);
        out.push(empty_vod(site, &ov));
    }
    Ok(out)
}

/// 搜索单个站点；任何异常都收敛成一个 ok:false 的结果，不影响其它站点。
async fn search_site(state: &AppState, site: &Value, wd: &str, limit: i64) -> Value {
    let start = now_ms();
    let unsupported = str_or(get(site, "unsupported"));
    if !unsupported.is_empty() {
        return site_failure(site, &unsupported, 0);
    }
    if !bool_or(site, "searchable", false) {
        return site_failure(site, "该站点已关闭搜索", 0);
    }
    let api = str_or(get(site, "api"));
    if api.is_empty() {
        return site_failure(site, "站点未配置接口地址", 0);
    }
    let result: Result<Vec<Value>, String> = if is_spider_site(site) {
        spider::search_content(state, site, wd, limit).await
    } else {
        let t = get(site, "type").and_then(|v| v.as_i64());
        match t {
            Some(3) | Some(4) => search_cms(state, site, wd, limit).await,
            Some(1) => search_html(state, site, wd, limit).await,
            _ => return site_failure(site, "该类型暂不支持搜索", 0),
        }
    };
    let ms = now_ms() - start;
    match result {
        Ok(list) => {
            let mut m = obj();
            set_str(&mut m, "siteKey", str_or(get(site, "key")));
            set_str(&mut m, "siteName", str_or(get(site, "name")));
            m.insert("ok".into(), Value::Bool(true));
            m.insert("ms".into(), Value::from(ms));
            set_str(&mut m, "message", if list.is_empty() { "没有匹配结果".into() } else { format!("找到 {} 条", list.len()) });
            m.insert("list".into(), Value::Array(list));
            Value::Object(m)
        }
        Err(e) => site_failure(site, &e, ms),
    }
}

/// 聚合搜索：按并发数把所有启用站点跑一遍，每完成一个站点就通过 on_result 回报一次。
pub async fn search_all(
    state: &AppState,
    wd: &str,
    options: &Value,
    mut on_result: Option<&mut (dyn FnMut(&Value, i64, i64) + Send)>,
) -> Result<Value, String> {
    let keyword = wd.trim().to_string();
    let started = now_ms();
    let empty = || {
        let mut m = obj();
        set_str(&mut m, "wd", keyword.clone());
        m.insert("ms".into(), Value::from(0));
        m.insert("total".into(), Value::from(0));
        m.insert("results".into(), Value::Array(Vec::new()));
        Value::Object(m)
    };
    if keyword.is_empty() {
        return Ok(empty());
    }

    let token = state.search_token.fetch_add(1, Ordering::SeqCst) + 1;
    let all = searchable_sites(state).await?;
    let site_filter = as_array(get(options, "sites"));
    let targets: Vec<Value> = if !site_filter.is_empty() {
        all.into_iter()
            .filter(|s| site_filter.iter().any(|k| str_or(Some(k)) == str_or(get(s, "key"))))
            .collect()
    } else {
        all
    };
    let total = targets.len() as i64;
    if targets.is_empty() {
        return Ok(empty());
    }

    let settings = get_settings(state).await;
    let desired = i64_or(options, "concurrency", i64_or(&settings, "concurrency", 8));
    let concurrency = desired.clamp(1, 32) as usize;
    let limit = i64_or(options, "limitPerSite", DEFAULT_LIMIT).max(0);

    let token_state = state.search_token.clone();
    let mut done = 0i64;
    let mut indexed: Vec<(usize, Value)> = Vec::new();
    let mut stream = stream::iter(targets)
        .enumerate()
        .map(|(idx, site)| {
            let token_state = token_state.clone();
            let kw = keyword.clone();
            async move {
                if token != token_state.load(Ordering::SeqCst) {
                    return (idx, None);
                }
                let result = search_site(state, &site, &kw, limit).await;
                (idx, Some(result))
            }
        })
        .buffer_unordered(concurrency);

    while let Some((idx, maybe_result)) = stream.next().await {
        if token != token_state.load(Ordering::SeqCst) {
            break;
        }
        if let Some(result) = maybe_result {
            done += 1;
            if let Some(cb) = &mut on_result {
                cb(&result, done, total);
            }
            indexed.push((idx, result));
        }
    }
    indexed.sort_by_key(|(i, _)| *i);
    let results: Vec<Value> = indexed.into_iter().map(|(_, r)| r).collect();

    let mut out = obj();
    set_str(&mut out, "wd", keyword.clone());
    out.insert("ms".into(), Value::from(now_ms() - started));
    out.insert("total".into(), Value::from(total));
    out.insert("results".into(), Value::Array(results));
    Ok(Value::Object(out))
}
