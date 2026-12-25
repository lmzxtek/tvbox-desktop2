//! 外部播放器接入：扫描常见安装路径、查询注册表文件关联、按偏好排序并分离启动。
//! 与 src-main/services/player.ts 语义对齐。

use crate::services::settings;
use crate::services::util::{bool_or, get, jstr, now_ms, obj, set_str};
use crate::services::AppState;
use regex::{NoExpand, Regex};
use serde_json::{Map, Value};
use std::path::Path;
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;

const DEFAULT_PREFER: &[&str] = &[
    "PotPlayer", "mpv", "VLC", "MPC-HC", "MPC-BE", "KMPlayer", "SMPlayer",
];
const ASSOC_EXTS: &[&str] = &[".mkv", ".mp4", ".ts", ".flv"];
const SCAN_TTL_MS: i64 = 60_000;

static NOT_A_PLAYER_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(mse?edge|chrome|chromium|firefox|brave|opera|quark|vivaldi|360|sogou|qqbrowser|notepad|code|explorer|photos|mspaint|acdsee|wmp11\.assocfile)",
    )
    .unwrap()
});
static REG_SZ_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"REG_(?:EXPAND_)?SZ\s+(.+)$").unwrap());
static EXE_QUOTED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"^"([^"]+)""#).unwrap());
static NEWLINE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\r\n]+").unwrap());
static URL_PLACEHOLDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\{url\}").unwrap());
static TITLE_PLACEHOLDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\{title\}").unwrap());
static SUPPORTED_PROTOCOL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(https?|rtmp|rtsp|file):").unwrap());
static EXE_SUFFIX_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.[a-z0-9]+$").unwrap());

fn program_files() -> Vec<String> {
    let mut out = Vec::new();
    for key in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "LOCALAPPDATA"] {
        if let Ok(dir) = std::env::var(key) {
            if !dir.trim().is_empty() {
                out.push(dir);
            }
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            out.push(Path::new(&local).join("Programs").to_string_lossy().into_owned());
        }
    }
    out
}

fn path_dirs() -> Vec<String> {
    let sep = if cfg!(windows) { ';' } else { ':' };
    std::env::var("PATH")
        .unwrap_or_default()
        .split(sep)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect()
}

fn candidates() -> Vec<(String, Vec<String>)> {
    let roots = program_files();
    let under = |parts: &[&str]| -> Vec<String> {
        roots.iter().map(|root| {
            let mut p = Path::new(root).to_path_buf();
            for part in parts {
                p.push(part);
            }
            p.to_string_lossy().into_owned()
        }).collect()
    };
    let on_path = |exe: &str| -> Vec<String> {
        path_dirs().iter().map(|dir| Path::new(dir).join(exe).to_string_lossy().into_owned()).collect()
    };
    let join = |a: Vec<String>, b: Vec<String>| -> Vec<String> {
        let mut v = a;
        v.extend(b);
        v
    };

    vec![
        (
            "PotPlayer".into(),
            join(
                join(
                    join(
                        under(&["DAUM", "PotPlayer", "PotPlayerMini64.exe"]),
                        under(&["DAUM", "PotPlayer", "PotPlayerMini.exe"]),
                    ),
                    under(&["PotPlayer", "PotPlayerMini64.exe"]),
                ),
                join(
                    under(&["PotPlayer", "PotPlayerMini.exe"]),
                    on_path("PotPlayerMini64.exe"),
                ),
            ),
        ),
        (
            "mpv".into(),
            join(
                join(
                    under(&["mpv", "mpv.exe"]),
                    under(&["mpv-player", "mpv.exe"]),
                ),
                join(
                    under(&["mpv.net", "mpvnet.exe"]),
                    on_path("mpv.exe"),
                ),
            ),
        ),
        (
            "VLC".into(),
            join(under(&["VideoLAN", "VLC", "vlc.exe"]), on_path("vlc.exe")),
        ),
        (
            "MPC-HC".into(),
            join(
                join(
                    join(
                        under(&["MPC-HC", "mpc-hc64.exe"]),
                        under(&["MPC-HC64", "mpc-hc64.exe"]),
                    ),
                    under(&["K-Lite Codec Pack", "MPC-HC64", "mpc-hc64.exe"]),
                ),
                on_path("mpc-hc64.exe"),
            ),
        ),
        (
            "MPC-BE".into(),
            join(under(&["MPC-BE x64", "mpc-be64.exe"]), on_path("mpc-be64.exe")),
        ),
        (
            "KMPlayer".into(),
            join(
                join(
                    under(&["The KMPlayer", "KMPlayer64.exe"]),
                    under(&["KMPlayer", "KMPlayer.exe"]),
                ),
                on_path("KMPlayer64.exe"),
            ),
        ),
        (
            "SMPlayer".into(),
            join(under(&["SMPlayer", "smplayer.exe"]), on_path("smplayer.exe")),
        ),
    ]
}

#[cfg(windows)]
fn hide_console(cmd: &mut tokio::process::Command) {
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
}

#[cfg(not(windows))]
fn hide_console(_cmd: &mut tokio::process::Command) {}

async fn reg_query(args: &[&str]) -> String {
    let mut cmd = tokio::process::Command::new("reg");
    cmd.args(args).stdout(Stdio::piped()).stderr(Stdio::null()).stdin(Stdio::null());
    hide_console(&mut cmd);
    match tokio::time::timeout(Duration::from_secs(4), cmd.output()).await {
        Ok(Ok(out)) => String::from_utf8_lossy(&out.stdout).into_owned(),
        _ => String::new(),
    }
}

fn reg_value(out: &str) -> String {
    for line in out.split('\n') {
        if let Some(caps) = REG_SZ_RE.captures(line.trim_end_matches('\r')) {
            return caps[1].trim().to_string();
        }
    }
    String::new()
}

fn exe_of(command: &str) -> String {
    let trimmed = command.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let raw = if let Some(caps) = EXE_QUOTED_RE.captures(trimmed) {
        caps[1].to_string()
    } else {
        trimmed.split_whitespace().next().unwrap_or("").to_string()
    };
    if raw.to_lowercase().ends_with(".exe") {
        raw
    } else {
        String::new()
    }
}

fn player_info(name: String, path: String, source: &str) -> Value {
    let mut m = obj();
    set_str(&mut m, "name", name);
    set_str(&mut m, "path", path);
    set_str(&mut m, "source", source.to_string());
    Value::Object(m)
}

async fn from_registry_ext(ext: &str) -> Option<Value> {
    let user_choice = format!(
        r"HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\{ext}\UserChoice"
    );
    let mut prog_id = reg_value(&reg_query(&["query", &user_choice, "/v", "ProgId"]).await);
    if prog_id.is_empty() {
        let hkcu = format!(r"HKCU\Software\Classes\{ext}");
        prog_id = reg_value(&reg_query(&["query", &hkcu, "/ve"]).await);
        if prog_id.is_empty() {
            let hklm = format!(r"HKLM\Software\Classes\{ext}");
            prog_id = reg_value(&reg_query(&["query", &hklm, "/ve"]).await);
        }
    }
    if prog_id.is_empty() || NOT_A_PLAYER_RE.is_match(&prog_id) {
        return None;
    }

    let hkcu_cmd = format!(r"HKCU\Software\Classes\{prog_id}\shell\open\command");
    let mut command = reg_query(&["query", &hkcu_cmd, "/ve"]).await;
    if reg_value(&command).is_empty() {
        let hklm_cmd = format!(r"HKLM\Software\Classes\{prog_id}\shell\open\command");
        command = reg_query(&["query", &hklm_cmd, "/ve"]).await;
    }
    let exe = exe_of(&reg_value(&command));
    if exe.is_empty() || !Path::new(&exe).exists() {
        return None;
    }
    let name_base = EXE_SUFFIX_RE.replace(&prog_id, "");
    let name: String = name_base.chars().take(40).collect();
    let name = if name.is_empty() { "系统默认".to_string() } else { name };
    Some(player_info(name, exe, "registry"))
}

async fn from_registry() -> Vec<Value> {
    let outcomes = crate::services::util::pool(
        ASSOC_EXTS.iter().map(|s| (*s).to_string()).collect::<Vec<_>>(),
        ASSOC_EXTS.len(),
        |ext: String, _| async move { from_registry_ext(&ext).await },
    )
    .await;
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for info in outcomes.into_iter().flatten() {
        let key = get(&info, "path").map(jstr).unwrap_or_default().to_lowercase();
        if seen.insert(key) {
            out.push(info);
        }
    }
    out
}

async fn scan_installed(state: &AppState) -> Vec<Value> {
    if let Some((at, items)) = state.player_scan_cache.lock().await.as_ref() {
        if now_ms() - at < SCAN_TTL_MS {
            return items.clone();
        }
    }
    let mut found: Vec<Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    for (name, paths) in candidates() {
        for path in paths {
            let key = path.to_lowercase();
            if seen.contains(&key) || !Path::new(&path).exists() {
                continue;
            }
            seen.insert(key);
            found.push(player_info(name.clone(), path, "scan"));
            break;
        }
    }

    for info in from_registry().await {
        let key = get(&info, "path").map(jstr).unwrap_or_default().to_lowercase();
        if seen.insert(key) {
            found.push(info);
        }
    }

    *state.player_scan_cache.lock().await = Some((now_ms(), found.clone()));
    found
}

/// 扫描本机常见安装路径，按用户设置的偏好排序。
pub async fn detect_players(state: &AppState) -> Result<Vec<Value>, String> {
    let settings = settings::get_settings(state).await;
    let ext = get(&settings, "externalPlayer");
    let prefer_cfg = ext.and_then(|e| get(e, "prefer")).and_then(|v| v.as_array());
    let prefer: Vec<String> = match prefer_cfg {
        Some(arr) if !arr.is_empty() => arr.iter().map(jstr).filter(|s| !s.is_empty()).collect(),
        _ => DEFAULT_PREFER.iter().map(|s| (*s).to_string()).collect(),
    };
    let mut found = scan_installed(state).await;

    let rank = |info: &Value| -> usize {
        let name = get(info, "name").map(jstr).unwrap_or_default();
        prefer.iter().position(|p| *p == name).unwrap_or(prefer.len())
    };
    found.sort_by_key(rank);

    let manual = ext
        .and_then(|e| get(e, "command"))
        .map(jstr)
        .unwrap_or_default()
        .trim()
        .to_string();
    if !manual.is_empty()
        && Path::new(&manual).exists()
        && !found.iter().any(|x| {
            get(x, "path")
                .map(jstr)
                .unwrap_or_default()
                .to_lowercase()
                == manual.to_lowercase()
        })
    {
        found.insert(0, player_info("设置里指定的".into(), manual, "manual"));
    }
    Ok(found)
}

async fn resolve_player(state: &AppState) -> Result<String, String> {
    let settings = settings::get_settings(state).await;
    let manual = get(&settings, "externalPlayer")
        .and_then(|e| get(e, "command"))
        .map(jstr)
        .unwrap_or_default()
        .trim()
        .to_string();
    if !manual.is_empty() {
        if Path::new(&manual).exists() {
            return Ok(manual);
        }
        return Err(format!("设置里指定的播放器不存在：{manual}"));
    }
    detect_players(state)
        .await?
        .first()
        .and_then(|v| get(v, "path").map(jstr))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "没有找到可用的外部播放器，请在「设置」里手动指定播放器路径".to_string())
}

fn clean_header_value(v: &str) -> String {
    NEWLINE_RE.replace_all(v, " ").trim().to_string()
}

fn build_header_lines(headers: &Map<String, Value>) -> Vec<String> {
    let mut out = Vec::new();
    for (k, v) in headers {
        let clean_key = k.trim();
        let clean_val = clean_header_value(&jstr(v));
        if !clean_key.is_empty() && !clean_val.is_empty() {
            out.push(format!("{clean_key}: {clean_val}"));
        }
    }
    out
}

fn replace_placeholders(arg: &str, url: &str, title: &str) -> String {
    let s = URL_PLACEHOLDER_RE.replace_all(arg, NoExpand(url));
    TITLE_PLACEHOLDER_RE.replace_all(&s, NoExpand(title)).into_owned()
}

fn build_external_player_args(
    command: &str,
    target_url: &str,
    title: &str,
    template: &[String],
    headers: Option<&Map<String, Value>>,
    proxy_url: Option<&str>,
    force_proxy: bool,
) -> Vec<String> {
    if let Some(proxy) = proxy_url.filter(|s| !s.is_empty()) {
        return template.iter().map(|a| replace_placeholders(a, proxy, title)).collect();
    }

    let exe = Path::new(command)
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let is_default_tpl = template.len() == 1 && template[0] == "{url}";
    let lines = headers.map(build_header_lines).unwrap_or_default();

    if !force_proxy && !lines.is_empty() && is_default_tpl && exe.contains("mpv") {
        let ua = headers
            .and_then(|h| h.get("User-Agent").or_else(|| h.get("user-agent")))
            .map(jstr)
            .unwrap_or_default();
        let referer = headers
            .and_then(|h| h.get("Referer").or_else(|| h.get("referer")))
            .map(jstr)
            .unwrap_or_default();
        let extra_fields: Vec<String> = headers
            .map(|h| {
                h.iter()
                    .filter(|(k, v)| {
                        !jstr(v).trim().is_empty()
                            && !k.eq_ignore_ascii_case("user-agent")
                            && !k.eq_ignore_ascii_case("referer")
                    })
                    .map(|(k, v)| format!("{}: {}", k.trim(), clean_header_value(&jstr(v))))
                    .collect()
            })
            .unwrap_or_default();
        let joined = extra_fields.join(",");
        let can_pass_direct = (joined.is_empty()
            || (joined.len() < 2200
                && !extra_fields.iter().any(|f| f.contains(',') || f.contains('"'))))
            && !ua.contains('"')
            && !referer.contains('"');
        if can_pass_direct {
            let mut args = Vec::new();
            if !ua.is_empty() {
                args.push(format!("--user-agent={}", clean_header_value(&ua)));
            }
            if !referer.is_empty() {
                args.push(format!("--referrer={}", clean_header_value(&referer)));
            }
            if !joined.is_empty() {
                args.push(format!("--http-header-fields={joined}"));
            }
            if !title.is_empty() {
                args.push(format!("--force-media-title={title}"));
            }
            args.push(target_url.to_string());
            return args;
        }
    }

    template.iter().map(|a| replace_placeholders(a, target_url, title)).collect()
}

#[cfg(windows)]
const DETACH_FLAGS: u32 = 0x00000200 | 0x00000008; // CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS

fn spawn_detached(command: &str, args: &[String]) -> Result<(), String> {
    let mut cmd = std::process::Command::new(command);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(DETACH_FLAGS);
    }
    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("启动外部播放器失败（{command}）：{e}"))
}

pub async fn open_in_player(
    state: &AppState,
    raw_url: &str,
    title: &str,
    options: &Value,
) -> Result<Value, String> {
    let token = get(options, "streamToken").map(jstr).filter(|s| !s.is_empty());
    let entry = match token {
        Some(t) => state.local_proxy.get_stream_entry(&t).await,
        None => None,
    };
    let url = entry
        .as_ref()
        .and_then(|e| get(e, "url"))
        .map(jstr)
        .unwrap_or_else(|| raw_url.to_string())
        .trim()
        .to_string();
    if !SUPPORTED_PROTOCOL_RE.is_match(&url) {
        return Err("播放地址不是受支持的协议".into());
    }
    let command = resolve_player(state).await?;
    let settings = settings::get_settings(state).await;
    let ext = get(&settings, "externalPlayer");
    let template: Vec<String> = match ext.and_then(|e| get(e, "args")).and_then(|v| v.as_array()) {
        Some(arr) if !arr.is_empty() => arr.iter().map(jstr).filter(|s| !s.is_empty()).collect(),
        _ => vec!["{url}".to_string()],
    };
    let template = if template.is_empty() { vec!["{url}".to_string()] } else { template };
    let headers = entry.as_ref().and_then(|e| get(e, "headers")).and_then(|v| v.as_object());
    let proxy_url = entry
        .as_ref()
        .and_then(|e| get(e, "proxyUrl"))
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let force_proxy = bool_or(options, "useProxy", false);

    let args = build_external_player_args(
        &command,
        &url,
        title,
        &template,
        headers,
        proxy_url,
        force_proxy,
    );
    spawn_detached(&command, &args)?;

    let mut result = obj();
    set_str(&mut result, "player", command);
    result.insert("args".into(), Value::Array(args.into_iter().map(Value::String).collect()));
    Ok(Value::Object(result))
}
