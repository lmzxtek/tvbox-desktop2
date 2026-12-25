//! 分类目录与浏览：按当前首页来源的原始分类树生成「顶级大类 → 子分类」，
//! 苹果 CMS 父分类查不出内容，需通过 leafIds 展开到叶子 id 逐个查询。
//! 与 src-main/services/category.ts 语义对齐。

use crate::services::cms::{build_cms_browse_url, build_cms_url, is_cms_ok, CmsQuery};
use crate::services::common::{cms_item_to_vod, interleave, site_failure};
use crate::services::config::is_spider_site;
use crate::services::http::{fetch_text, parse_loose_json, RequestOptions};
use crate::services::settings::get_settings;
use crate::services::sites::{get_sites, resolve_header};
use crate::services::spider;
use crate::services::util::{as_array, get, i64_or, jstr, now_ms, num_or, obj, pool, set_str};
use crate::services::AppState;
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;

const CLASS_TTL: i64 = 10 * 60 * 1000;
const SKIP_PATTERN: &str = r"(解说|演员|明星|资讯|新闻|预告|花絮|片花|榜单)";

fn str_or(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(other) => jstr(other).trim().to_string(),
    }
}

fn skip_name(name: &str) -> bool {
    static RE: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| Regex::new(SKIP_PATTERN).unwrap());
    RE.is_match(name)
}

async fn req_options(state: &AppState, site: &Value, url: &str) -> RequestOptions {
    let settings = get_settings(state).await;
    let timeout = i64_or(site, "timeout", i64_or(&settings, "timeout", 20)).max(1) as u64;
    let header = resolve_header(state, site, url).await.unwrap_or_default();
    RequestOptions { header, timeout: Some(timeout), ..Default::default() }
}

pub fn clear_category_cache(state: &AppState) {
    if let Ok(mut cache) = state.category_cache.try_lock() {
        cache.clear();
    }
    state.category_generation.fetch_add(1, Ordering::SeqCst);
}

/// 把 `class` 数组归一化成 {id,name,pid}，缺字段的条目直接丢掉。
pub fn normalize_classes(raw: Option<&Value>) -> Vec<Value> {
    let mut out = Vec::new();
    for item in as_array(raw) {
        let id = str_or(get(&item, "type_id").or_else(|| get(&item, "id")).or_else(|| get(&item, "tid")));
        let name = str_or(get(&item, "type_name").or_else(|| get(&item, "name")).or_else(|| get(&item, "title")));
        let pid_raw = str_or(get(&item, "type_pid").or_else(|| get(&item, "pid")));
        let pid = if pid_raw.is_empty() { "0".into() } else { pid_raw };
        if id.is_empty() || name.is_empty() {
            continue;
        }
        let mut m = obj();
        set_str(&mut m, "id", id);
        set_str(&mut m, "name", name);
        set_str(&mut m, "pid", pid);
        out.push(Value::Object(m));
    }
    out
}

/// 收集某个分类子树下的叶子 id（带 visited 和深度上限防环）。
pub fn leaf_ids(classes: &[Value], root_id: &str) -> Vec<String> {
    let mut children_by_pid: HashMap<String, Vec<String>> = HashMap::new();
    for c in classes {
        let pid = str_or(get(c, "pid"));
        let id = str_or(get(c, "id"));
        children_by_pid.entry(pid).or_default().push(id);
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    fn visit(
        id: &str,
        depth: i32,
        children_by_pid: &HashMap<String, Vec<String>>,
        seen: &mut HashSet<String>,
        out: &mut Vec<String>,
    ) {
        if !seen.insert(id.to_string()) || depth > 16 {
            return;
        }
        match children_by_pid.get(id) {
            None => out.push(id.to_string()),
            Some(children) => {
                for child in children {
                    visit(child, depth + 1, children_by_pid, seen, out);
                }
            }
        }
    }
    visit(root_id, 0, &children_by_pid, &mut seen, &mut out);
    if out.is_empty() {
        vec![root_id.to_string()]
    } else {
        out
    }
}

/// 拉取（或使用缓存的）站点分类树；失败当作站点没有目录，不抛出。
async fn load_classes(state: &AppState, site: &Value) -> Vec<Value> {
    let key = str_or(get(site, "key"));
    {
        let cache = state.category_cache.lock().await;
        if let Some((at, classes)) = cache.get(&key) {
            if now_ms() - *at < CLASS_TTL {
                return classes.clone();
            }
        }
    }
    let gen = state.category_generation.load(Ordering::SeqCst);
    match load_classes_remote(state, site).await {
        Ok(classes) => {
            if gen == state.category_generation.load(Ordering::SeqCst) {
                let mut cache = state.category_cache.lock().await;
                cache.insert(key, (now_ms(), classes.clone()));
            }
            classes
        }
        Err(_) => Vec::new(),
    }
}

async fn load_classes_remote(state: &AppState, site: &Value) -> Result<Vec<Value>, String> {
    if is_spider_site(site) {
        let home = spider::home_content(state, site).await?;
        return Ok(as_array(get(&home, "classes")));
    }
    let api = str_or(get(site, "api"));
    let url = build_cms_url(&api, &CmsQuery { ac: Some("list".into()), ..Default::default() });
    let options = req_options(state, site, &url).await;
    let text = fetch_text(&url, options).await?;
    let payload = parse_loose_json(&text)?;
    if !is_cms_ok(&payload) {
        return Ok(Vec::new());
    }
    Ok(normalize_classes(get(&payload, "class")))
}

pub async fn list_categories(state: &AppState) -> Result<Vec<Value>, String> {
    let settings = get_settings(state).await;
    let selected_key = as_array(get(&settings, "homeSites"))
        .into_iter()
        .next()
        .map(|v| str_or(Some(&v)))
        .unwrap_or_default();
    if selected_key.is_empty() {
        return Ok(Vec::new());
    }
    let sites = get_sites(state).await?;
    let Some(site) = sites.into_iter().find(|s| {
        str_or(get(s, "key")) == selected_key
            && crate::services::util::bool_or(s, "enabled", true)
            && str_or(get(s, "unsupported")).is_empty()
            && (matches!(get(s, "type").and_then(|v| v.as_i64()), Some(3) | Some(4))
                || is_spider_site(s))
    }) else {
        return Ok(Vec::new());
    };

    let classes = load_classes(state, &site).await;
    if classes.is_empty() {
        return Ok(Vec::new());
    }
    let mut by_id: HashMap<String, Value> = HashMap::new();
    for c in &classes {
        let id = str_or(get(c, "id"));
        if !id.is_empty() {
            by_id.insert(id, c.clone());
        }
    }
    let mut children_by_pid: HashMap<String, Vec<Value>> = HashMap::new();
    for c in &classes {
        let pid = str_or(get(c, "pid"));
        if !pid.is_empty() && pid != "0" && by_id.contains_key(&pid) {
            children_by_pid.entry(pid).or_default().push(c.clone());
        }
    }
    let roots: Vec<Value> = classes
        .iter()
        .filter(|c| {
            let pid = str_or(get(c, "pid"));
            pid.is_empty() || pid == "0" || !by_id.contains_key(&pid)
        })
        .cloned()
        .collect();

    let mut buckets = Vec::new();
    let mut seen_names = HashSet::new();
    for root in roots {
        let root_name = str_or(get(&root, "name"));
        if root_name.is_empty() || skip_name(&root_name) || !seen_names.insert(root_name.clone()) {
            continue;
        }
        let root_id = str_or(get(&root, "id"));
        let direct_children: Vec<Value> = children_by_pid
            .get(&root_id)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|c| {
                let name = str_or(get(c, "name"));
                !name.is_empty() && !skip_name(&name)
            })
            .collect();
        if !direct_children.is_empty() {
            let mut subs = Vec::new();
            for child in direct_children {
                let child_name = str_or(get(&child, "name"));
                let child_id = str_or(get(&child, "id"));
                let mut entry = obj();
                set_str(&mut entry, "siteKey", str_or(get(&site, "key")));
                set_str(&mut entry, "siteName", str_or(get(&site, "name")));
                entry.insert("typeIds".into(), Value::Array(
                    leaf_ids(&classes, &child_id).into_iter().map(Value::String).collect()
                ));
                let mut sub = obj();
                set_str(&mut sub, "name", child_name);
                sub.insert("sites".into(), Value::Array(vec![Value::Object(entry)]));
                if sub.get("sites")
                    .and_then(|v| v.as_array())
                    .and_then(|a| a.first())
                    .and_then(|first| get(first, "typeIds"))
                    .and_then(|v| v.as_array())
                    .map(|a| !a.is_empty())
                    .unwrap_or(false)
                {
                    subs.push(Value::Object(sub));
                }
            }
            if !subs.is_empty() {
                let mut bucket = obj();
                set_str(&mut bucket, "name", root_name);
                bucket.insert("subs".into(), Value::Array(subs));
                buckets.push(Value::Object(bucket));
            }
        } else {
            let mut entry = obj();
            set_str(&mut entry, "siteKey", str_or(get(&site, "key")));
            set_str(&mut entry, "siteName", str_or(get(&site, "name")));
            entry.insert("typeIds".into(), Value::Array(vec![Value::String(root_id)]));
            let mut sub = obj();
            set_str(&mut sub, "name", root_name.clone());
            sub.insert("sites".into(), Value::Array(vec![Value::Object(entry)]));
            let mut bucket = obj();
            set_str(&mut bucket, "name", root_name);
            bucket.insert("subs".into(), Value::Array(vec![Value::Object(sub)]));
            buckets.push(Value::Object(bucket));
        }
    }
    Ok(buckets)
}

/// 返回 (SiteSearchResult, pageCount)
async fn browse_site(
    state: &AppState,
    site: &Value,
    type_ids: &[String],
    page: i64,
    limit: i64,
) -> (Value, i64) {
    let started = now_ms();
    if is_spider_site(site) {
        match spider::category_content(state, site, type_ids.first().map(|s| s.as_str()).unwrap_or("1"), page).await {
            Ok(res) => {
                let ms = now_ms() - started;
                let page_count = i64_or(&res, "pageCount", page);
                let list: Vec<Value> = as_array(get(&res, "list"))
                    .into_iter()
                    .take(limit.max(0) as usize)
                    .collect();
                if list.is_empty() {
                    return (site_failure(site, "这个分类下没有返回内容", ms), page_count);
                }
                let mut out = obj();
                set_str(&mut out, "siteKey", str_or(get(site, "key")));
                set_str(&mut out, "siteName", str_or(get(site, "name")));
                out.insert("ok".into(), Value::Bool(true));
                out.insert("ms".into(), Value::from(ms));
                set_str(&mut out, "message", format!("返回 {} 条", list.len()));
                out.insert("list".into(), Value::Array(list));
                return (Value::Object(out), page_count);
            }
            Err(e) => return (site_failure(site, &e, now_ms() - started), 0),
        }
    }

    let api = str_or(get(site, "api"));
    let url = build_cms_browse_url(&api, "detail", type_ids, page);
    let result: Result<(Vec<Value>, i64), String> = async {
        let options = req_options(state, site, &url).await;
        let text = fetch_text(&url, options).await?;
        let payload = parse_loose_json(&text)?;
        if !is_cms_ok(&payload) {
            let msg = str_or(get(&payload, "msg"));
            return Err(format!("接口返回异常：{}", if msg.is_empty() { "接口返回异常".into() } else { msg }));
        }
        let list: Vec<Value> = as_array(get(&payload, "list"))
            .into_iter()
            .take(limit.max(0) as usize)
            .map(|item| cms_item_to_vod(&item, site))
            .collect();
        let reported = num_or(&payload, "pagecount", 0.0);
        let page_count = if reported.is_finite() && reported > 0.0 {
            reported as i64
        } else if !list.is_empty() {
            page + 1
        } else {
            page
        };
        Ok((list, page_count))
    }
    .await;
    let ms = now_ms() - started;
    match result {
        Ok((list, page_count)) => {
            if list.is_empty() {
                return (site_failure(site, "这个分类下没有返回内容", ms), page_count);
            }
            let mut out = obj();
            set_str(&mut out, "siteKey", str_or(get(site, "key")));
            set_str(&mut out, "siteName", str_or(get(site, "name")));
            out.insert("ok".into(), Value::Bool(true));
            out.insert("ms".into(), Value::from(ms));
            set_str(&mut out, "message", format!("返回 {} 条", list.len()));
            out.insert("list".into(), Value::Array(list));
            (Value::Object(out), page_count)
        }
        Err(e) => (site_failure(site, &e, ms), 0),
    }
}

pub async fn browse_category(state: &AppState, bucket: &str, sub: &str, page: i64) -> Result<Value, String> {
    let categories = list_categories(state).await?;
    let target = categories
        .iter()
        .find(|c| str_or(get(c, "name")) == bucket)
        .ok_or_else(|| format!("没有找到「{bucket}」这个分类"))?;
    let picked: Vec<Value> = as_array(get(target, "subs"))
        .into_iter()
        .filter(|s| sub.is_empty() || str_or(get(s, "name")) == sub)
        .collect();
    if picked.is_empty() {
        return Err(format!("「{bucket}」下没有「{sub}」这个子分类"));
    }

    let limit = 30i64;
    let all = get_sites(state).await?;
    let mut by_key: HashMap<String, Value> = HashMap::new();
    for s in &all {
        let k = str_or(get(s, "key"));
        if !k.is_empty() {
            by_key.insert(k, s.clone());
        }
    }

    #[derive(Clone)]
    struct Job {
        site_key: String,
        site_name: String,
        site: Value,
        ids: Vec<String>,
    }
    let mut jobs = Vec::new();
    for s in &picked {
        for entry in as_array(get(s, "sites")) {
            let site_key = str_or(get(&entry, "siteKey"));
            if let Some(site) = by_key.get(&site_key) {
                let ids = as_array(get(&entry, "typeIds"))
                    .iter()
                    .map(jstr)
                    .filter(|v| !v.is_empty())
                    .collect();
                jobs.push(Job {
                    site_key: site_key.clone(),
                    site_name: str_or(get(&entry, "siteName")),
                    site: site.clone(),
                    ids,
                });
            }
        }
    }

    let settings = get_settings(state).await;
    let concurrency = i64_or(&settings, "concurrency", 8).clamp(1, 32) as usize;
    let pages = pool(jobs.clone(), concurrency, |job, _| {
        let state = state.clone();
        async move { browse_site(&state, &job.site, &job.ids, page, limit).await }
    })
    .await;

    // 按站点归拢，同一站点的多个子分类合并成一条结果
    let mut per_site: Vec<(String, String, Vec<Value>, Vec<i64>)> = Vec::new();
    for (job, (res, pc)) in jobs.iter().zip(pages.into_iter()) {
        if let Some((_, _, results, depths)) = per_site.iter_mut().find(|(k, ..)| k == &job.site_key) {
            results.push(res);
            depths.push(pc);
        } else {
            per_site.push((job.site_key.clone(), job.site_name.clone(), vec![res], vec![pc]));
        }
    }

    let mut results = Vec::new();
    let mut site_depth: Vec<i64> = Vec::new();
    for (site_key, site_name, site_results, depths) in per_site {
        let ok_lists: Vec<Vec<Value>> = site_results
            .iter()
            .filter(|r| crate::services::util::bool_or(r, "ok", false))
            .map(|r| as_array(get(r, "list")))
            .collect();
        let list: Vec<Value> = interleave(&ok_lists).into_iter().take(limit.max(0) as usize).collect();
        if list.is_empty() {
            let fallback = site_results
                .iter()
                .find(|r| !crate::services::util::bool_or(r, "ok", false))
                .cloned()
                .unwrap_or_else(|| {
                    let mut m = obj();
                    set_str(&mut m, "siteKey", site_key.clone());
                    set_str(&mut m, "siteName", site_name.clone());
                    m.insert("ok".into(), Value::Bool(false));
                    m.insert("ms".into(), Value::from(0));
                    set_str(&mut m, "message", "这个分类下没有返回内容".into());
                    m.insert("list".into(), Value::Array(Vec::new()));
                    Value::Object(m)
                });
            results.push(fallback);
            continue;
        }
        let positive: Vec<i64> = depths.into_iter().filter(|n| *n > 0).collect();
        if let Some(min) = positive.iter().copied().min() {
            site_depth.push(min);
        }
        let ms = site_results
            .iter()
            .map(|r| i64_or(r, "ms", 0))
            .max()
            .unwrap_or(0);
        let mut out = obj();
        set_str(&mut out, "siteKey", site_key);
        set_str(&mut out, "siteName", site_name);
        out.insert("ok".into(), Value::Bool(true));
        out.insert("ms".into(), Value::from(ms));
        set_str(&mut out, "message", format!("返回 {} 条", list.len()));
        out.insert("list".into(), Value::Array(list));
        results.push(Value::Object(out));
    }

    let page_count = site_depth.into_iter().max().unwrap_or(page).max(page);
    let mut out = obj();
    out.insert("page".into(), Value::from(page));
    out.insert("pageCount".into(), Value::from(page_count));
    set_str(&mut out, "bucket", bucket.to_string());
    set_str(&mut out, "sub", sub.to_string());
    out.insert("results".into(), Value::Array(results));
    Ok(Value::Object(out))
}
