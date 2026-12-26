//! JSON 文件存储：内存缓存 + 串行原子写（临时文件 + rename）。
//!
//! 每次写入都直接落盘并在 IPC 返回前完成，不依赖防抖计时器或退出事件兜底；
//! 落盘失败会保留脏标记并返回错误，由上层提示用户，而不是静默丢配置。

use crate::env;
use crate::services::util::now_ms;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
const RENAME_RETRIES: u32 = 5;

struct Inner {
    memory: HashMap<String, Value>,
    /// 落盘失败的键；退出时再做一次同步兜底写。
    dirty: HashSet<String>,
}

#[derive(Clone)]
pub struct Store {
    inner: Arc<Mutex<Inner>>,
    /// 串行化内存提交与磁盘写入，避免并发写导致旧快照覆盖新快照。
    io: Arc<Mutex<()>>,
}

impl Default for Store {
    fn default() -> Self {
        Self::new()
    }
}

impl Store {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(Inner {
                memory: HashMap::new(),
                dirty: HashSet::new(),
            })),
            io: Arc::new(Mutex::new(())),
        }
    }

    fn file_of(name: &str) -> PathBuf {
        env::data_dir().join(format!("{name}.json"))
    }

    /// 目标文件若带只读属性，清除后再尝试原子替换。
    fn clear_readonly(path: &Path) {
        if let Ok(meta) = std::fs::metadata(path) {
            let mut perm = meta.permissions();
            if perm.readonly() {
                perm.set_readonly(false);
                let _ = std::fs::set_permissions(path, perm);
            }
        }
    }

    fn tmp_of(dir: &Path, name: &str) -> PathBuf {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        dir.join(format!(
            "{name}.tmp-{}-{}-{}",
            std::process::id(),
            now_ms(),
            seq
        ))
    }

    pub async fn read(&self, name: &str, fallback: Value) -> Value {
        {
            let g = self.inner.lock().await;
            if let Some(v) = g.memory.get(name) {
                return v.clone();
            }
        }
        let file = Self::file_of(name);
        let loaded = match tokio::fs::read_to_string(&file).await {
            Ok(text) => match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
                Ok(v) => Some(v),
                Err(_) => {
                    // 配置损坏：备份后回退默认值，避免下次启动继续读同一份坏文件
                    let bad = format!("{}.corrupt-{}", file.display(), now_ms());
                    let _ = tokio::fs::write(&bad, &text).await;
                    eprintln!("[store] {name}.json 配置损坏，已备份为 .corrupt 文件，回退默认值");
                    None
                }
            },
            Err(_) => None,
        };
        let value = loaded.unwrap_or(fallback);
        let mut g = self.inner.lock().await;
        g.memory.entry(name.to_string()).or_insert_with(|| value.clone());
        g.memory.get(name).cloned().unwrap_or(value)
    }

    /// 提交到内存并立即原子落盘；返回 Err 表示配置未成功写入磁盘。
    pub async fn write(&self, name: &str, data: Value) -> Result<(), String> {
        let _io = self.io.lock().await;
        {
            let mut g = self.inner.lock().await;
            g.memory.insert(name.to_string(), data.clone());
        }
        match self.write_atomic(name, &data).await {
            Ok(()) => {
                self.inner.lock().await.dirty.remove(name);
                Ok(())
            }
            Err(e) => {
                eprintln!("[store] 保存 {name}.json 失败: {e}");
                self.inner.lock().await.dirty.insert(name.to_string());
                Err(format!("保存 {name}.json 失败：{e}"))
            }
        }
    }

    async fn write_atomic(&self, name: &str, value: &Value) -> Result<(), String> {
        let dir = env::data_dir();
        std::fs::create_dir_all(&dir)
            .map_err(|e| format!("无法创建数据目录 {}：{e}", dir.display()))?;
        let target = dir.join(format!("{name}.json"));
        let text = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
        let tmp = Self::tmp_of(&dir, name);
        tokio::fs::write(&tmp, text.as_bytes())
            .await
            .map_err(|e| format!("写入临时文件失败：{e}"))?;
        // Windows 上目标文件可能被杀毒软件或另一实例短暂占用，rename 需要重试
        let mut last = String::new();
        for attempt in 0..RENAME_RETRIES {
            match tokio::fs::rename(&tmp, &target).await {
                Ok(()) => return Ok(()),
                Err(e) => {
                    last = e.to_string();
                    // 目标文件若被标记为只读（例如曾以管理员身份运行过一次），清除只读位后重试
                    Self::clear_readonly(&target);
                    tokio::time::sleep(Duration::from_millis(20 * (attempt as u64 + 1))).await;
                }
            }
        }
        let _ = tokio::fs::remove_file(&tmp).await;
        Err(format!("替换 {name}.json 失败：{last}"))
    }

    /// 重试所有落盘失败的脏数据（正常路径无需调用，仅用于测试/兜底）。
    #[allow(dead_code)]
    pub async fn flush_all(&self) {
        let _io = self.io.lock().await;
        let snapshot: Vec<(String, Value)> = {
            let g = self.inner.lock().await;
            g.dirty
                .iter()
                .filter_map(|name| g.memory.get(name).map(|v| (name.clone(), v.clone())))
                .collect()
        };
        for (name, value) in snapshot {
            if self.write_atomic(&name, &value).await.is_ok() {
                self.inner.lock().await.dirty.remove(&name);
            }
        }
    }

    /// 退出时的同步兜底落盘：等待在途异步写结束，补写仍未成功的脏数据。
    pub fn flush_all_sync(&self) {
        let deadline = Instant::now() + Duration::from_secs(1);
        while self.io.try_lock().is_err() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        let Ok(_io) = self.io.try_lock() else { return };
        let Ok(g) = self.inner.try_lock() else { return };
        let dir = env::data_dir();
        if std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        for name in &g.dirty {
            let Some(snapshot) = g.memory.get(name) else { continue };
            let Ok(text) = serde_json::to_string_pretty(snapshot) else { continue };
            let target = dir.join(format!("{name}.json"));
            let tmp = Self::tmp_of(&dir, name);
            if std::fs::write(&tmp, text.as_bytes()).is_err() {
                continue;
            }
            let mut ok = false;
            for attempt in 0..RENAME_RETRIES {
                if std::fs::rename(&tmp, &target).is_ok() {
                    ok = true;
                    break;
                }
                Self::clear_readonly(&target);
                std::thread::sleep(Duration::from_millis(10 * (attempt as u64 + 1)));
            }
            if !ok {
                let _ = std::fs::remove_file(&tmp);
            }
        }
    }
}
