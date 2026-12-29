use onionskin_store::{DEFAULT_EXTENSIONS, Error, Options, Result, Store};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, mpsc::Sender},
};

use crate::watch::Message;

pub struct AppState {
    /// The error is kept, so a damaged history gets explained instead of crashing the app.
    store: std::result::Result<Arc<Store>, String>,
    pub data: PathBuf,
    pub watcher: Sender<Message>,
    pub trouble: Mutex<Trouble>,
    /// Only files Onionskin itself restored since launch may be opened from the interface.
    pub restored: Mutex<HashSet<PathBuf>>,
    pub shortcut_error: Mutex<Option<String>>,
}

#[derive(Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trouble {
    pub damaged: Option<String>,
    pub low_disk: Option<String>,
    /// Files that have stayed unreadable for a while, by project.
    pub locked: BTreeMap<String, Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub autostart: bool,
    pub autostart_asked: bool,
    pub shortcut: String,
    pub keep_days: i64,
    pub daily_days: i64,
    pub palette: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { autostart: false, autostart_asked: false, shortcut: "Ctrl+Alt+S".into(), keep_days: 7, daily_days: 30, palette: "standard".into() }
    }
}

pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl AppState {
    pub fn new(data: &Path, watcher: Sender<Message>) -> Self {
        let store = Store::open(data, Options::default()).map(Arc::new).map_err(|e| e.to_string());
        let trouble = Trouble { damaged: store.as_ref().err().cloned(), ..Default::default() };
        AppState {
            store,
            data: data.into(),
            watcher,
            trouble: Mutex::new(trouble),
            restored: Mutex::default(),
            shortcut_error: Mutex::default(),
        }
    }

    pub fn store(&self) -> Result<Arc<Store>> {
        self.store.clone().map_err(Error::Invalid)
    }

    pub fn settings(&self) -> Settings {
        self.store()
            .and_then(|s| s.setting("settings"))
            .ok()
            .flatten()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_default()
    }
}

pub fn default_extensions() -> Vec<String> {
    DEFAULT_EXTENSIONS.map(Into::into).to_vec()
}
