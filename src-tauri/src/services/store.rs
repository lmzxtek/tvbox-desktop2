//! 极简 JSON 文件存储：内存缓存 + 防抖落盘 + 串行原子写（与 TS 版 store.ts 语义一致）。

use crate::env;
use crate::services::util::now_ms;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;

const DEBOUNCE_MS: u64 = 200;

struct Inner {
    memory: HashMap<String, Value>,
    dirty: HashSet<String>,
    timers: HashMap<String, JoinHandle<()>>,
}

#[derive(Clone)]
pub struct Store {
    inner: Arc<Mutex<Inner>>,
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
                timers: HashMap::new(),
            })),
        }
    }

    fn file_of(name: &str) -> PathBuf {
        env::data_dir().join(format!("{name}.json"))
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
            Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(v) => Some(v),
                Err(_) => {
                    // 配置损坏：备份后回退默认值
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
        g.memory.insert(name.to_string(), value.clone());
        value
    }

    pub async fn write(&self, name: &str, data: Value) {
        let store = self.clone();
        let key = name.to_string();
        let mut g = self.inner.lock().await;
        if let Some(old) = g.timers.remove(&key) {
            old.abort();
        }
        g.memory.insert(key.clone(), data);
        g.dirty.insert(key.clone());
        let timer_key = key.clone();
        let handle = tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(DEBOUNCE_MS)).await;
            store.flush_one(&timer_key).await;
        });
        g.timers.insert(key, handle);
    }

    async fn flush_one(&self, name: &str) {
        let snapshot = {
            let mut g = self.inner.lock().await;
            if !g.dirty.remove(name) {
                return;
            }
            if let Some(t) = g.timers.remove(name) {
                t.abort();
            }
            g.memory.get(name).cloned()
        };
        let Some(snapshot) = snapshot else { return };
        let target = Self::file_of(name);
        let tmp = env::data_dir().join(format!(
            "{}.tmp-{}-{}",
            name,
            std::process::id(),
            now_ms()
        ));
        let text = serde_json::to_string_pretty(&snapshot).unwrap_or_else(|_| "{}".to_string());
        match tokio::fs::write(&tmp, text).await {
            Ok(()) => match tokio::fs::rename(&tmp, &target).await {
                Ok(()) => {}
                Err(e) => {
                    eprintln!("[store] 写入 {name}.json 失败: {e}");
                    let _ = tokio::fs::remove_file(&tmp).await;
                    self.inner.lock().await.dirty.insert(name.to_string());
                }
            },
            Err(e) => {
                eprintln!("[store] 写入 {name}.json 失败: {e}");
                self.inner.lock().await.dirty.insert(name.to_string());
            }
        }
    }

    #[allow(dead_code)]
    pub async fn flush_all(&self) {
        let names: Vec<String> = {
            let g = self.inner.lock().await;
            g.dirty.iter().cloned().collect()
        };
        for name in names {
            self.flush_one(&name).await;
        }
    }

    /// 退出时的同步兜底落盘，避免进程在异步防抖计时器触发前结束导致配置丢失。
    pub fn flush_all_sync(&self) {
        let Ok(g) = self.inner.try_lock() else { return };
        let dir = env::data_dir();
        for name in &g.dirty {
            let Some(snapshot) = g.memory.get(name) else { continue };
            let Ok(text) = serde_json::to_string_pretty(snapshot) else { continue };
            let target = dir.join(format!("{name}.json"));
            let tmp = dir.join(format!("{name}.tmp-{}-{}", std::process::id(), now_ms()));
            if std::fs::write(&tmp, text).is_ok() {
                let _ = std::fs::rename(&tmp, &target);
            }
        }
    }
}
