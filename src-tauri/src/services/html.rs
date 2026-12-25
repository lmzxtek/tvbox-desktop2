//! 网页规则站取值语法（与 TVBox/cheerio 版 htmlRules.ts 保持一致）：
//!   ".title a&&href"       取 .title a 的 href
//!   ".title&&Text"         取文本
//!   ".a&&href||.b&&Text"   前者取不到时用后者

use crate::services::util::collapse_ws;
use scraper::{ElementRef, Html, Selector};
use url::Url;

#[derive(Clone, Debug)]
pub struct RulePart {
    pub selector: String,
    pub args: Vec<String>,
}

pub fn parse_rule(rule: Option<&str>) -> Vec<RulePart> {
    let Some(rule) = rule else { return Vec::new() };
    rule.split("||")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|part| {
            let segs: Vec<&str> = part.split("&&").map(str::trim).filter(|s| !s.is_empty()).collect();
            let selector = segs.first().copied().unwrap_or("").to_string();
            let mut args = Vec::new();
            for seg in segs.iter().skip(1) {
                for a in seg.split(',') {
                    let t = a.trim();
                    if !t.is_empty() {
                        args.push(t.to_string());
                    }
                }
            }
            RulePart { selector, args }
        })
        .collect()
}

pub fn rule_selector(rule: Option<&str>) -> String {
    parse_rule(rule).first().map(|p| p.selector.clone()).unwrap_or_default()
}

pub fn absolutize(url: &str, base: &str) -> String {
    let value = url.trim();
    if value.is_empty() {
        return String::new();
    }
    let low = value.to_lowercase();
    if low.starts_with("http://") || low.starts_with("https://") || low.starts_with("data:") {
        return value.to_string();
    }
    if value.starts_with("//") {
        return format!("https:{value}");
    }
    Url::parse(value).map(|u| u.to_string()).or_else(|_| Url::parse(base).and_then(|b| b.join(value)).map(|u| u.to_string()))
        .unwrap_or_else(|_| value.to_string())
}

pub struct HtmlDoc {
    doc: Html,
    base: String,
}

impl HtmlDoc {
    pub fn parse(text: &str, base: &str) -> Self {
        Self { doc: Html::parse_document(text), base: base.to_string() }
    }

    pub fn select(&self, selector: &str) -> Vec<ElementRef<'_>> {
        let sel = Selector::parse(selector);
        match sel {
            Ok(sel) => self.doc.select(&sel).collect(),
            Err(_) => Vec::new(),
        }
    }

    pub fn select_within<'a>(&self, scope: ElementRef<'a>, selector: &str) -> Vec<ElementRef<'a>> {
        let sel = Selector::parse(selector);
        match sel {
            Ok(sel) => scope.select(&sel).collect(),
            Err(_) => Vec::new(),
        }
    }

    pub fn text_of(&self, el: ElementRef<'_>) -> String {
        collapse_ws(&el.text().collect::<Vec<_>>().join(""))
    }

    pub fn inner_html(&self, el: ElementRef<'_>) -> String {
        el.inner_html().trim().to_string()
    }

    pub fn outer_html(&self, el: ElementRef<'_>) -> String {
        el.html().trim().to_string()
    }

    pub fn attr(&self, el: ElementRef<'_>, key: &str) -> Option<String> {
        el.value().attr(key).or_else(|| el.value().attr(&key.to_lowercase())).map(|v| v.trim().to_string())
    }

    fn read_arg(&self, el: ElementRef<'_>, arg: &str) -> String {
        let key = arg.trim();
        let lower = key.to_lowercase();
        if lower == "text" || lower == "textnodes" {
            return self.text_of(el);
        }
        if lower == "html" || lower == "innerhtml" {
            return self.inner_html(el);
        }
        if lower == "outerhtml" {
            return self.outer_html(el);
        }
        let value = self.attr(el, key).unwrap_or_default();
        if value.is_empty() {
            return String::new();
        }
        if lower == "href" || lower == "src" || lower.ends_with("src") || lower.ends_with("-url") {
            return absolutize(&value, &self.base);
        }
        value
    }

    pub fn extract(&self, el: ElementRef<'_>, rule: Option<&str>, fallback: &[&str]) -> String {
        let parts = parse_rule(rule);
        let branches: Vec<RulePart> = if parts.is_empty() {
            vec![RulePart { selector: String::new(), args: fallback.iter().map(|s| s.to_string()).collect() }]
        } else {
            parts
        };
        for part in branches {
            let targets = if part.selector.is_empty() {
                vec![el]
            } else {
                match Selector::parse(&part.selector) {
                    Ok(sel) => el.select(&sel).take(1).collect(),
                    Err(_) => Vec::new(),
                }
            };
            for target in targets {
                let args: Vec<String> = if part.args.is_empty() {
                    fallback.iter().map(|s| s.to_string()).collect()
                } else {
                    part.args.clone()
                };
                for arg in args {
                    let value = self.read_arg(target, &arg);
                    if !value.is_empty() {
                        return value;
                    }
                }
            }
        }
        String::new()
    }

    pub fn select_all_within<'a>(&self, scope: ElementRef<'a>, rule: Option<&str>) -> Vec<ElementRef<'a>> {
        let selector = rule_selector(rule);
        if selector.is_empty() {
            return Vec::new();
        }
        self.select_within(scope, &selector)
    }
}
