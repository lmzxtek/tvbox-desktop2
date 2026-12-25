//! 纯 Rust 后端单元测试：IPC 契约、配置适配、CMS/HTML 规则、安全与解析。

use super::*;
use serde_json::json;

#[test]
fn ipc_contract_matches_frontend() {
    let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    let ipc = std::fs::read_to_string(root.join("src/shared/ipc.ts")).unwrap();
    let bridge = std::fs::read_to_string(root.join("src/renderer/src/api-bridge.ts")).unwrap();
    let mut frontend = std::collections::HashSet::new();
    for line in ipc.lines() {
        if let Some(rest) = line.split_once(':') {
            let val = rest.1.trim().trim_end_matches(',');
            if val.contains(':') && val.starts_with('\'') && val.ends_with('\'') {
                let ch = &val[1..val.len() - 1];
                if ch != "search:progress" {
                    frontend.insert(ch.to_string());
                }
            }
        }
    }
    let rust: std::collections::HashSet<String> = ALLOWED_CHANNELS.iter().map(|s| s.to_string()).collect();
    assert_eq!(frontend, rust, "IPC 通道白名单与 src/shared/ipc.ts 不一致");
    for cap in regex::Regex::new(r"call(?:<[^>]+>)?\(IPC\.(\w+)").unwrap().captures_iter(&bridge) {
        assert!(bridge.contains(&cap[1]), "api-bridge 引用未定义通道 {}", &cap[1]);
    }
    assert!(!ipc.contains("feishu:") && !ipc.contains("netdisk:"));
}

#[test]
fn cms_url_both_modes() {
    let base = json!({ "api": "https://example.com/api.php/provide/vod/" });
    let u = cms::build_cms_url("https://example.com/api.php/provide/vod/", &cms::CmsQuery {
        ac: Some("detail".into()), wd: Some("测试".into()), pg: Some("1".into()),
        ids: Some("123".into()), ..Default::default()
    });
    assert!(u.contains("ac=detail") && u.contains("wd=") && u.contains("ids=123"));
    let tpl = "https://example.com/api.php?ac={ac}&wd={wd}&pg={pg}";
    let t = cms::build_cms_url(tpl, &cms::CmsQuery {
        ac: Some("videolist".into()), wd: Some("a b".into()), pg: Some("1".into()),
        ids: Some("42".into()), ..Default::default()
    });
    assert!(t.contains("ac=videolist") && t.contains("wd=a%20b") && t.contains("ids=42"), "{t}");
    assert!(cms::is_cms_ok(&json!({ "code": 1 })));
    assert!(cms::is_cms_ok(&json!({ "code": "ok" })));
    assert!(!cms::is_cms_ok(&json!({ "code": 0 })));
    let _ = base;
}

#[test]
fn html_rules_extraction() {
    use html::HtmlDoc;
    let page = r#"<div class="row"><a class="title" href="/v/1.html">测试影片</a>
        <img data-src="//cdn.example.com/p.jpg"></div>"#;
    let doc = HtmlDoc::parse(page, "https://site.example.com/list/");
    let nodes = doc.select(".row");
    assert_eq!(nodes.len(), 1);
    let link = doc.extract(nodes[0], Some(".title&&href||a&&Text"), &["Text"]);
    assert_eq!(link, "https://site.example.com/v/1.html");
    let pic = doc.extract(nodes[0], Some("img&&data-src,src"), &["src"]);
    assert_eq!(pic, "https://cdn.example.com/p.jpg");
    assert_eq!(html::absolutize("/abs.png", "https://a.com/x/y"), "https://a.com/abs.png");
    assert_eq!(html::rule_selector(Some(".a&&href||.b&&Text")), ".a");
}

#[test]
fn config_adapters_and_normalization() {
    let ctx = util::obj();
    let tvbox = json!({ "name": "T", "sites": [{ "name": "A", "api": "cms.example.com/api.php/provide/vod/", "type": 3 }] });
    let parsed = config::parse_config(&tvbox, &ctx).unwrap();
    assert_eq!(util::s_or(&parsed, "name"), "T");
    assert_eq!(parsed["sites"][0]["type"], 3);
    assert_eq!(parsed["sites"][0]["api"], "https://cms.example.com/api.php/provide/vod/");

    let libre = json!({ "sources": [{ "name": "Libre", "url": "https://a.com/api.php" }] });
    let p = config::parse_config(&libre, &ctx).unwrap();
    assert_eq!(p["sites"].as_array().unwrap().len(), 1);
    assert_eq!(p["sites"][0]["type"], 3);

    let luna = json!({ "api_site": { "k1": { "name": "Luna", "api": "https://b.com/api.php" } } });
    let p = config::parse_config(&luna, &ctx).unwrap();
    assert_eq!(p["sites"][0]["key"], "k1");

    let next = json!({ "videoSources": [{ "name": "Next", "url": "https://c.com/api.php" }] });
    assert_eq!(config::parse_config(&next, &ctx).unwrap()["sites"].as_array().unwrap().len(), 1);

    let bare = json!([{ "name": "Bare", "url": "https://d.com/api.php" }]);
    assert_eq!(config::parse_config(&bare, &ctx).unwrap()["sites"].as_array().unwrap().len(), 1);

    let bad = json!({ "unknown": 1 });
    assert!(config::parse_config(&bad, &ctx).is_err());
}

#[test]
fn parse_lines_and_vod() {
    let lines = common::parse_lines("线路1$$$线路2", "第1集$https://a/1.m3u8#第2集$https://a/2.m3u8$$$正片$https://b/1.mp4", "");
    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0]["name"], "线路1");
    assert_eq!(lines[0]["episodes"].as_array().unwrap().len(), 2);
    assert_eq!(lines[1]["episodes"][0]["name"], "正片");
    let site = json!({ "key": "k", "name": "N", "sourceId": "s", "api": "https://x.com/" });
    let vod = common::cms_item_to_vod(&json!({ "vod_id": 7, "vod_name": "片名", "vod_pic": "/p.jpg" }), &site);
    assert_eq!(vod["vod_id"], "7");
    assert_eq!(vod["vod_pic"], "https://x.com/p.jpg");
    assert_eq!(vod["siteKey"], "k");
    assert_eq!(vod["siteName"], "N");
    assert_eq!(vod["sourceId"], "s");
}

#[test]
fn http_security() {
    assert!(http::is_private_host("127.0.0.1"));
    assert!(http::is_private_host("localhost"));
    assert!(http::is_private_host("10.1.2.3"));
    assert!(http::is_private_host("192.168.1.1"));
    assert!(http::is_private_host("::1"));
    assert!(!http::is_private_host("8.8.8.8"));
    assert!(http::assert_public_http_url("http://127.0.0.1/").is_err());
    assert!(http::assert_public_http_url("file:///etc/passwd").is_err());
    assert!(http::assert_public_http_url("https://example.com/a").is_ok());
    let rules = vec![json!({ "host": "*.example.com", "header": { "Referer": "https://example.com/" } })];
    let h = http::match_header_rules("https://video.example.com/x.m3u8", &rules);
    assert_eq!(h.get("Referer").map(String::as_str), Some("https://example.com/"));
    assert!(http::match_header_rules("https://evil.org/x", &rules).is_empty());
}

#[test]
fn live_parsing() {
    let m3u = "#EXTM3U\n#EXTINF:-1 tvg-name=\"CCTV1\" group-title=\"•央视频道「综合」\",央视综合\nhttps://a.com/1.m3u8\n";
    let chs = live::parse_live_content(m3u);
    assert_eq!(chs.len(), 1);
    assert_eq!(chs[0]["name"], "CCTV1");
    assert_eq!(chs[0]["group"], "央视频道综合");
    let txt = "电影,#genre#\n动作片,b.com/a.m3u8#b.com/b.m3u8\n";
    let chs = live::parse_live_content(txt);
    assert_eq!(chs.len(), 2);
    assert_eq!(chs[0]["group"], "电影");
}

#[tokio::test]
async fn store_read_write_flush() {
    let dir = std::env::temp_dir().join(format!("tvbox-store-test-{}", std::process::id()));
    let prev = std::env::var("TVBOX_APP_ROOT").ok();
    std::env::set_var("TVBOX_APP_ROOT", &dir);
    let store = store::Store::new();
    store.write("unit-test", json!({ "a": 1, "list": [1, 2, 3] })).await;
    assert_eq!(store.read("unit-test", json!({})).await, json!({ "a": 1, "list": [1, 2, 3] }));
    store.flush_all().await;
    let on_disk = std::fs::read_to_string(dir.join("data/unit-test.json")).unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&on_disk).unwrap(), json!({ "a": 1, "list": [1, 2, 3] }));
    let _ = std::fs::remove_dir_all(&dir);
    match prev {
        Some(p) => std::env::set_var("TVBOX_APP_ROOT", p),
        None => std::env::remove_var("TVBOX_APP_ROOT"),
    }
}
