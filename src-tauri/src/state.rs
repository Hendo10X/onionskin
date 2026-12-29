use onionskin_store::{DEFAULT_EXTENSIONS, Error, Options, Result, Store};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard, RwLock, atomic::AtomicU64, mpsc::Sender},
};

use crate::{
    copier::{Ask, Live},
    watch::Message,
};

/// Names the folder inside `home` with the history in use, once one has been recovered. Until then it's `home`.
const CURRENT: &str = "current-history";

pub struct AppState {
    /// The error is kept, so a damaged history gets explained instead of crashing the app.
    store: RwLock<std::result::Result<Arc<Store>, String>>,
    pub home: PathBuf,
    data: Mutex<PathBuf>,
    pub watcher: Sender<Message>,
    pub copier: Sender<Ask>,
    pub copying: Mutex<Live>,
    /// Goes up when the second copy's folder changes, which stops a run in progress.
    pub copy_turn: AtomicU64,
    /// Held while the second copy's settings are read and written back.
    pub copy_config: Mutex<()>,
    pub recovering: Mutex<()>,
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
    /// Why recording keeps failing, by project.
    pub failing: BTreeMap<String, String>,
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
    pub theme: String,
}

/// Each color mode and its window background, shown until the page has loaded. Same as in styles.css.
pub const THEMES: [(&str, (u8, u8, u8)); 4] = [("dark", (0x1f, 0x1f, 0x1f)), ("light", (0xff, 0xff, 0xff)), ("monokai", (0x27, 0x28, 0x22)), ("solarized", (0x00, 0x2b, 0x36))];

impl Settings {
    pub fn theme(&self) -> (&'static str, (u8, u8, u8)) {
        THEMES.into_iter().find(|(name, _)| *name == self.theme).unwrap_or(THEMES[0])
    }
}

impl Default for Settings {
    fn default() -> Self {
        Settings { autostart: false, autostart_asked: false, shortcut: "Ctrl+Alt+S".into(), keep_days: 7, daily_days: 30, palette: "standard".into(), theme: "dark".into() }
    }
}

pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl AppState {
    pub fn new(home: &Path, watcher: Sender<Message>, copier: Sender<Ask>) -> Self {
        let (data, missing) = match std::fs::read_to_string(home.join(CURRENT)) {
            Ok(name) => (home.join(name.trim()), !home.join(name.trim()).join("history.db").is_file()),
            Err(_) => (home.to_path_buf(), false),
        };
        // Starting an empty history here would look as if everything had been lost.
        let store = if missing { Err(Error::Damaged("its folder is missing".into())) } else { Store::open(&data, Options::default()) };
        let store = store.map(Arc::new).map_err(|e| e.to_string());
        let trouble = Trouble { damaged: store.as_ref().err().cloned(), ..Default::default() };
        AppState {
            store: RwLock::new(store),
            home: home.into(),
            data: Mutex::new(data),
            watcher,
            copier,
            copying: Mutex::default(),
            copy_turn: AtomicU64::default(),
            copy_config: Mutex::default(),
            recovering: Mutex::default(),
            trouble: Mutex::new(trouble),
            restored: Mutex::default(),
            shortcut_error: Mutex::default(),
        }
    }

    pub fn store(&self) -> Result<Arc<Store>> {
        self.store.read().unwrap_or_else(|e| e.into_inner()).clone().map_err(Error::Invalid)
    }

    pub fn data(&self) -> PathBuf {
        lock(&self.data).clone()
    }

    /// Use a recovered history, in the folder `name` inside `home`, from now on.
    pub fn switch_to(&self, name: &str, store: Store) -> Result<()> {
        let tmp = self.home.join(format!("{CURRENT}.new"));
        std::fs::write(&tmp, name)?;
        std::fs::File::options().write(true).open(&tmp)?.sync_all()?;
        std::fs::rename(&tmp, self.home.join(CURRENT))?;
        *self.store.write().unwrap_or_else(|e| e.into_inner()) = Ok(Arc::new(store));
        *lock(&self.data) = self.home.join(name);
        Ok(())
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
