//! 数据目录：便携形态优先用 exe 同级 data/，不可写或位于系统受保护目录时
//! 回退到 Tauri 用户数据目录（Windows 为 %APPDATA%\com.tvbox.desktop），
//! 保证安装版（NSIS / MSI）每次启动都能读到并写回同一份配置。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

static DATA_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 定位项目根。
///
/// 候选优先级（从高到低）：
///  1. 显式环境变量 TVBOX_APP_ROOT（便于测试/部署覆盖）
///  2. 从 exe 位置向上查找含 package.json + src/renderer 的目录（开发环境）
///  3. exe 同级目录（便携形态：exe 与 data/ 同目录）
///  4. 当前工作目录（最后兜底）
pub fn project_root() -> PathBuf {
    if let Ok(root) = std::env::var("TVBOX_APP_ROOT") {
        if !root.is_empty() {
            return PathBuf::from(root);
        }
    }

    let exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
    let mut p = exe.clone();
    for _ in 0..8 {
        p.pop();
        if p.join("package.json").exists() && p.join("src").join("renderer").exists() {
            return p;
        }
    }

    if let Some(parent) = exe.parent() {
        return parent.to_path_buf();
    }

    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

/// 启动时从 Tauri AppHandle 确定唯一的数据目录，后续所有读写共用该路径。
pub fn init(app: &AppHandle) {
    let chosen = resolve_data_dir(Some(app));
    if let Err(existing) = DATA_DIR.set(chosen) {
        eprintln!("[env] 数据目录已初始化为 {}", existing.display());
    }
}

/// 返回实际使用的配置/数据目录绝对路径。
///
/// 正常运行时由 `init()` 固定；单元测试等未调用 `init()` 的场景按便携目录解析。
pub fn data_dir() -> PathBuf {
    if let Some(dir) = DATA_DIR.get() {
        return dir.clone();
    }
    let dir = project_root().join("data");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// 用户数据目录（= data_dir()），与原 Electron 版语义对齐。
pub fn user_data_dir() -> PathBuf {
    data_dir()
}

fn now_tag() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 判断目录是否位于系统级安装目录（这些目录普通用户没有写权限，即使安装时提权过）。
fn is_protected_root(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_lowercase();
    let mut roots = Vec::new();
    for key in ["ProgramFiles", "ProgramFiles(x86)", "SystemRoot", "WinDir"] {
        if let Ok(v) = std::env::var(key) {
            if !v.trim().is_empty() {
                roots.push(v.trim().to_lowercase());
            }
        }
    }
    roots.push(r"c:\program files".to_string());
    roots.push(r"c:\program files (x86)".to_string());
    roots.push(r"c:\windows".to_string());
    roots.push("/usr".to_string());
    roots.push("/system".to_string());
    for root in roots {
        let root = root.trim_end_matches(['\\', '/']);
        if lower == root
            || lower.starts_with(&format!("{root}\\"))
            || lower.starts_with(&format!("{root}/"))
        {
            return true;
        }
    }
    false
}

/// 真实探测目录可写性：创建目录并创建/删除一个临时探针文件。
fn ensure_writable(dir: &Path) -> bool {
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".write-test-{}-{}", std::process::id(), now_tag()));
    if std::fs::write(&probe, b"ok").is_ok() {
        let _ = std::fs::remove_file(&probe);
        return true;
    }
    false
}

/// 回退到系统用户数据目录时，把旧便携目录下的已有配置迁移过来（不覆盖新目录文件）。
fn migrate_portable_store(from: &Path, to: &Path) {
    let Ok(entries) = std::fs::read_dir(from) else { return };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else { continue };
        if !file_type.is_file() {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.ends_with(".json")
            || name.contains(".tmp-")
            || name.contains(".corrupt-")
            || name == "window-state.json"
        {
            continue;
        }
        let target = to.join(name.as_ref());
        if target.exists() {
            continue;
        }
        if std::fs::copy(entry.path(), &target).is_ok() {
            eprintln!("[env] 已迁移旧配置 {} -> {}", entry.path().display(), target.display());
        }
    }
}

fn resolve_data_dir(app: Option<&AppHandle>) -> PathBuf {
    // 显式覆盖始终优先（测试、绿色部署或用户自定义数据位置）
    if let Ok(root) = std::env::var("TVBOX_APP_ROOT") {
        if !root.is_empty() {
            let dir = PathBuf::from(root).join("data");
            let _ = std::fs::create_dir_all(&dir);
            return dir;
        }
    }

    let portable = project_root().join("data");
    let portable_root = portable.parent().unwrap_or(&portable);
    if !is_protected_root(portable_root) && ensure_writable(&portable) {
        return portable;
    }

    if let Some(app) = app {
        if let Ok(app_data) = app.path().app_data_dir() {
            if ensure_writable(&app_data) {
                if portable != app_data {
                    migrate_portable_store(&portable, &app_data);
                }
                return app_data;
            }
            eprintln!("[env] 用户数据目录不可写：{}", app_data.display());
        }
    }

    // 没有 AppHandle 或系统目录也不可写时，退回便携目录，让 Store 把具体错误抛给调用方。
    eprintln!("[env] 无法使用系统用户数据目录，退回 {}", portable.display());
    let _ = std::fs::create_dir_all(&portable);
    portable
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn protected_root_detection() {
        assert!(is_protected_root(Path::new(r"C:\Program Files\TVBox Desktop\data")));
        assert!(is_protected_root(Path::new(r"C:\Program Files (x86)\TVBox Desktop\data")));
        assert!(is_protected_root(Path::new(r"c:\windows\system32")));
        assert!(!is_protected_root(Path::new(r"C:\Users\qq\AppData\Local\Programs\TVBox Desktop\data")));
        assert!(!is_protected_root(Path::new(r"D:\TVBox Desktop\data")));
    }

    #[test]
    fn ensure_writable_reports_real_permission() {
        let dir = std::env::temp_dir().join(format!("tvbox-env-probe-{}", now_tag()));
        assert!(ensure_writable(&dir));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
