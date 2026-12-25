//! 跨服务共享的业务纯函数（Vod 归一化、线路拆分、站点失败结果等）。

use crate::services::html::absolutize;
use crate::services::util::{get, jstr, obj, set_str};
use serde_json::{Map, Value};

pub fn site_failure(site: &Value, message: &str, ms: i64) -> Value {
    let mut m = obj();
    set_str(&mut m, "siteKey", get(site, "key").map(jstr).unwrap_or_default());
    set_str(&mut m, "siteName", get(site, "name").map(jstr).unwrap_or_default());
    m.insert("ok".into(), Value::Bool(false));
    m.insert("ms".into(), Value::from(ms));
    set_str(&mut m, "message", message.to_string());
    m.insert("list".into(), Value::Array(Vec::new()));
    Value::Object(m)
}

pub fn empty_vod(site: &Value, overrides: &Map<String, Value>) -> Value {
    let mut m = obj();
    for k in ["vod_id", "vod_name", "vod_pic", "vod_remarks", "vod_year", "vod_area",
              "vod_actor", "vod_director", "type_name", "vod_score"] {
        set_str(&mut m, k, String::new());
    }
    // site 对象里的字段是 key / name / sourceId（见 config::normalize_site），
    // 而 Vod 对外契约是 siteKey / siteName / sourceId；不能按同名直接拷贝，
    // 否则所有列表项都会缺站点 key 与源站名称。
    set_str(&mut m, "siteKey", get(site, "key").map(jstr).unwrap_or_default());
    set_str(&mut m, "siteName", get(site, "name").map(jstr).unwrap_or_default());
    set_str(&mut m, "sourceId", get(site, "sourceId").map(jstr).unwrap_or_default());
    for (k, v) in overrides {
        m.insert(k.clone(), v.clone());
    }
    Value::Object(m)
}

fn s(v: Option<&Value>) -> String {
    v.map(jstr).unwrap_or_default().trim().to_string()
}

pub fn cms_item_to_vod(raw: &Value, site: &Value) -> Value {
    let api = get(site, "api").map(jstr).unwrap_or_default();
    let mut ov = obj();
    set_str(&mut ov, "vod_id", s(get(raw, "vod_id").or_else(|| get(raw, "id"))));
    set_str(&mut ov, "vod_name", s(get(raw, "vod_name").or_else(|| get(raw, "name"))));
    set_str(&mut ov, "vod_pic", absolutize(&s(get(raw, "vod_pic").or_else(|| get(raw, "pic"))), &api));
    set_str(&mut ov, "vod_remarks", s(get(raw, "vod_remarks").or_else(|| get(raw, "remarks"))));
    set_str(&mut ov, "vod_year", s(get(raw, "vod_year").or_else(|| get(raw, "year"))));
    set_str(&mut ov, "vod_area", s(get(raw, "vod_area").or_else(|| get(raw, "area"))));
    set_str(&mut ov, "vod_actor", s(get(raw, "vod_actor").or_else(|| get(raw, "actor"))));
    set_str(&mut ov, "vod_director", s(get(raw, "vod_director").or_else(|| get(raw, "director"))));
    set_str(&mut ov, "type_name", s(get(raw, "type_name").or_else(|| get(raw, "class"))));
    set_str(&mut ov, "vod_score", s(get(raw, "vod_score").or_else(|| get(raw, "score"))));
    empty_vod(site, &ov)
}

/// 把苹果CMS 的 vod_play_from / vod_play_url 拆成线路与剧集。
/// 线路之间用 $$$ 分隔，剧集之间用 # 分隔，剧集名与地址用 $ 分隔。
pub fn parse_lines(from: &str, url: &str, note: &str) -> Vec<Value> {
    let froms: Vec<&str> = from.split("$$$").collect();
    let groups: Vec<&str> = url.split("$$$").collect();
    let notes: Vec<&str> = note.split("$$$").collect();
    let mut lines = Vec::new();
    for (gi, group) in groups.iter().enumerate() {
        let name = froms.get(gi).filter(|s| !s.is_empty())
            .or_else(|| notes.get(gi).filter(|s| !s.is_empty()))
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|| format!("线路{}", gi + 1));
        let mut episodes = Vec::new();
        for segment in group.split('#') {
            let seg = segment.trim();
            if seg.is_empty() { continue; }
            let (ep_name, ep_url) = if let Some(pos) = seg.find('$') {
                (seg[..pos].trim().to_string(), seg[pos + 1..].trim().to_string())
            } else {
                (String::new(), seg.to_string())
            };
            if ep_url.is_empty() { continue; }
            let mut m = obj();
            set_str(&mut m, "name", if ep_name.is_empty() { format!("第{}集", episodes.len() + 1) } else { ep_name });
            set_str(&mut m, "url", ep_url);
            m.insert("index".into(), Value::from(episodes.len() as i64));
            episodes.push(Value::Object(m));
        }
        if !episodes.is_empty() {
            let mut m = obj();
            set_str(&mut m, "name", name);
            m.insert("episodes".into(), Value::Array(episodes));
            lines.push(Value::Object(m));
        }
    }
    lines
}

/// 多列表交替穿插并按 vod_id 去重（分类浏览用）。
pub fn interleave(lists: &[Vec<Value>]) -> Vec<Value> {
    let depth = lists.iter().map(|l| l.len()).max().unwrap_or(0);
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for i in 0..depth {
        for list in lists {
            let Some(vod) = list.get(i) else { continue };
            let id = get(vod, "vod_id").map(jstr).unwrap_or_default();
            if seen.insert(id) {
                out.push(vod.clone());
            }
        }
    }
    out
}
