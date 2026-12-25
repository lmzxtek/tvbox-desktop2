//! 数据目录：跟着程序走，不写 C 盘用户目录（便携形态）。
//! 用 exe 位置锚定项目根（不依赖 cwd，tauri dev 下 cwd 会是 src-tauri/）。

use std::path::PathBuf;

/// 定位项目根。
///
/// 候选优先级（从高到低）：
///  1. 显式环境变量 TVBOX_APP_ROOT（便于测试/部署覆盖）
///  2. 从 exe 位置向上查找含 package.json + src/renderer 的目录（开发环境）
///  3. exe 同级目录（发行版便携形态：exe 与 data/ 同目录）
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

/// 返回 data/ 目录绝对路径，确保已创建。
pub fn data_dir() -> PathBuf {
    let dir = project_root().join("data");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// 用户数据目录（= data/），与原 Electron 版语义对齐。
pub fn user_data_dir() -> PathBuf {
    data_dir()
}
