//! 苹果CMS (MacCMS V10) 接口地址构造与响应归一化。

use crate::services::util::{encode_uri_component, jstr};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

#[derive(Clone, Default)]
pub struct CmsQuery {
    pub ac: Option<String>,
    pub wd: Option<String>,
    pub pg: Option<String>,
    pub t: Option<String>,
    pub ids: Option<String>,
    pub h: Option<String>,
}

impl CmsQuery {
    pub fn get(&self, key: &str) -> Option<&str> {
        match key {
            "ac" => self.ac.as_deref(),
            "wd" => self.wd.as_deref(),
            "pg" => self.pg.as_deref(),
            "t" => self.t.as_deref(),
            "ids" => self.ids.as_deref(),
            "h" => self.h.as_deref(),
            _ => None,
        }
    }
}

static PLACEHOLDERS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    vec![
        ("ac", Regex::new(r"\{ac\}").unwrap()),
        ("wd", Regex::new(r"\{(wd|kw|key|keyword)\}").unwrap()),
        ("pg", Regex::new(r"\{(pg|page)\}").unwrap()),
        ("t", Regex::new(r"\{(t|type|typeid|class)\}").unwrap()),
        ("ids", Regex::new(r"\{(ids|id)\}").unwrap()),
    ]
});

static TEMPLATE_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\{(ac|wd|kw|key|keyword|pg|page|t|type|typeid|class|ids|id|h)\}").unwrap()
});

fn sep_for(url: &str) -> &'static str {
    if url.contains('?') {
        if url.ends_with('?') || url.ends_with('&') { "" } else { "&" }
    } else {
        "?"
    }
}

pub fn build_cms_url(api: &str, query: &CmsQuery) -> String {
    let mut url = api.to_string();
    let mut templated = false;
    for (key, re) in PLACEHOLDERS.iter() {
        if re.is_match(&url) {
            templated = true;
            let value = query.get(key).map(encode_uri_component).unwrap_or_default();
            url = re.replace_all(&url, value.as_str()).into_owned();
        }
    }
    if templated {
        let mut out = url.replace("{h}", query.h.as_deref().unwrap_or(""));
        static IDS_Q: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[?&]ids=").unwrap());
        if let Some(ids) = query.ids.as_deref() {
            if !IDS_Q.is_match(&out) {
                out = format!("{}{}ids={}", out, sep_for(&out), encode_uri_component(ids));
            }
        }
        return out;
    }

    let mut pairs: Vec<(String, String)> = Vec::new();
    if let Some(ac) = &query.ac { pairs.push(("ac".into(), ac.clone())); }
    if let Some(wd) = &query.wd { pairs.push(("wd".into(), wd.clone())); }
    if let Some(pg) = &query.pg { pairs.push(("pg".into(), pg.clone())); }
    if let Some(t) = &query.t { if !t.is_empty() { pairs.push(("t".into(), t.clone())); } }
    if let Some(ids) = &query.ids { pairs.push(("ids".into(), ids.clone())); }
    if pairs.is_empty() {
        return url;
    }
    let qs = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish();
    format!("{}{}{}", url, sep_for(&url), qs)
}

pub fn build_cms_browse_url(api: &str, ac: &str, types: &[String], pg: i64) -> String {
    if TEMPLATE_RE.is_match(api) {
        return build_cms_url(api, &CmsQuery {
            ac: Some(ac.to_string()),
            t: Some(types.first().cloned().unwrap_or_default()),
            pg: Some(pg.to_string()),
            ..Default::default()
        });
    }
    let mut pairs: Vec<(String, String)> = vec![("ac".into(), ac.to_string())];
    for t in types {
        if !t.is_empty() {
            pairs.push(("t".into(), t.clone()));
        }
    }
    pairs.push(("pg".into(), pg.to_string()));
    let qs = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(pairs)
        .finish();
    format!("{}{}{}", api, sep_for(api), qs)
}

pub fn is_cms_ok(payload: &Value) -> bool {
    let Some(code) = payload.as_object().and_then(|m| m.get("code")) else {
        return payload.is_object();
    };
    match code {
        Value::Null => true,
        Value::String(s) => {
            let s = s.trim();
            if s.is_empty() { return true; }
            let low = s.to_lowercase();
            low == "1" || low == "true" || low == "ok" || low == "success" || low == "200"
        }
        _ => {
            let s = jstr(code).to_lowercase();
            s == "1" || s == "true" || s == "ok" || s == "success" || s == "200"
        }
    }
}
