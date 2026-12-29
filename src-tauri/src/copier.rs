//! Keeps the second copy up to date, on a thread of its own so a slow or failing drive never delays recording.
use crate::{
    notify_user,
    state::{AppState, lock},
};
use onionskin_store::{
    Error, Result, Store, new_id, now_ms,
    copy::{COPY_FOLDER, FoundCopy, ROOM, Target, find_copies, same_drive},
};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{
        atomic::Ordering::SeqCst,
        mpsc::{Receiver, RecvTimeoutError},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};

/// Saves may go uncopied this long before the user hears about it.
pub const STALE: i64 = 3 * 86_400_000;
/// How often every piece in the copy is read again, since drives can lose data quietly.
const CHECK: i64 = 30 * 86_400_000;
const KEY: &str = "second_copy";

pub enum Ask {
    /// The folder was set or changed, or the user asked.
    Now,
    /// A version was saved.
    Soon,
    /// An autosave, note or deletion.
    Later,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Config {
    pub on: bool,
    pub folder: PathBuf,
    pub id: String,
    pub owner: String,
    /// The newest save the copy holds.
    pub covered: i64,
    /// When this folder was chosen. Saves from before then weren't late.
    pub since: i64,
    pub checked: i64,
    pub finished: Option<i64>,
    pub warned: bool,
}

#[derive(Default)]
pub struct Live {
    progress: Option<f64>,
    error: Option<(&'static str, String)>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyStatus {
    folder: Option<String>,
    finished: Option<i64>,
    /// When the oldest save that isn't copied yet was made.
    waiting_since: Option<i64>,
    progress: Option<f64>,
    error: Option<String>,
    error_code: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Advice {
    folder: PathBuf,
    /// One broken drive could take the history and its copy.
    same_drive: bool,
    cloud: bool,
}

pub fn config(store: &Store) -> Config {
    store.setting(KEY).ok().flatten().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

pub fn save_config(store: &Store, c: &Config) -> Result<()> {
    store.set_setting(KEY, &serde_json::to_string(c).unwrap())
}

pub fn computer() -> String {
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "This PC".into())
}

fn waiting_since(store: &Store, c: &Config) -> Option<i64> {
    if !c.on {
        return None;
    }
    store.first_save_after(c.covered).ok().flatten().map(|t| t.max(c.since))
}

pub fn status(state: &AppState) -> Result<CopyStatus> {
    let store = state.store()?;
    let c = config(&store);
    let live = lock(&state.copying);
    Ok(CopyStatus {
        folder: c.on.then(|| c.folder.to_string_lossy().into_owned()),
        finished: c.finished,
        waiting_since: waiting_since(&store, &c),
        progress: live.progress,
        error: live.error.as_ref().map(|e| e.1.clone()),
        error_code: live.error.as_ref().map(|e| e.0),
    })
}

fn within(inner: &Path, outer: &Path) -> bool {
    let low = |p: &Path| PathBuf::from(p.to_string_lossy().replace('/', "\\").to_lowercase());
    low(inner).starts_with(low(outer))
}

/// Can this folder hold the second copy, and what should the user know about it?
pub fn advise(state: &AppState, folder: &Path) -> Result<Advice> {
    if !folder.is_absolute() || !folder.is_dir() {
        return Err(Error::Invalid("Choose a folder that exists.".into()));
    }
    // Choosing the copy's own folder means the one it's in.
    let folder = if folder.file_name().is_some_and(|n| n == COPY_FOLDER) { folder.parent().unwrap_or(folder) } else { folder };
    if within(folder, &state.home) {
        return Err(Error::Invalid("That folder holds the history itself. Choose one on another drive.".into()));
    }
    if let Some(p) = state.store()?.projects()?.iter().find(|p| within(folder, Path::new(&p.path))) {
        return Err(Error::Invalid(format!("That folder is inside the project {}. Choose one outside your projects.", p.name)));
    }
    let cloud = folder.components().any(|c| {
        let c = c.as_os_str().to_string_lossy().to_lowercase();
        ["onedrive", "dropbox", "google drive", "googledrive", "my drive", "icloud", "nextcloud"].iter().any(|n| c.starts_with(n))
    });
    Ok(Advice { folder: folder.into(), same_drive: same_drive(folder, &state.home) == Some(true), cloud })
}

/// Start, move or, without a folder, turn off the second copy. Copies already made stay where they are.
pub fn choose(state: &AppState, folder: Option<&Path>) -> Result<()> {
    let folder = folder.map(|f| advise(state, f)).transpose()?.map(|a| a.folder);
    let store = state.store()?;
    {
        let _config = lock(&state.copy_config);
        let old = config(&store);
        let new = match folder {
            None => Config { on: false, ..old },
            // The same place again, and still ours: carry on with it.
            Some(f) if f == old.folder && is_ours(&old) => Config { on: true, ..old },
            Some(folder) => Config { on: true, folder, id: new_id(), owner: new_id(), since: now_ms(), checked: now_ms(), ..Default::default() },
        };
        save_config(&store, &new)?;
    }
    state.copy_turn.fetch_add(1, SeqCst);
    *lock(&state.copying) = Live::default();
    let _ = state.copier.send(Ask::Now);
    Ok(())
}

fn is_ours(c: &Config) -> bool {
    let text = std::fs::read_to_string(c.folder.join(COPY_FOLDER).join(&c.id).join("copy.json")).unwrap_or_default();
    !c.owner.is_empty() && serde_json::from_str::<serde_json::Value>(&text).is_ok_and(|v| v["owner"] == c.owner.as_str())
}

pub fn found(folder: &Path) -> Vec<FoundCopy> {
    find_copies(folder)
}

pub fn run(app: AppHandle, receive: Receiver<Ask>) {
    // Let the PC finish starting first. This also catches up on anything missed while closed.
    let mut due = Some(Instant::now() + Duration::from_secs(20));
    loop {
        let ask = match due {
            Some(t) => receive.recv_timeout(t.saturating_duration_since(Instant::now())),
            None => receive.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        let wait = match ask {
            Ok(Ask::Now) => Duration::ZERO,
            Ok(Ask::Soon) => Duration::from_secs(5),
            Ok(Ask::Later) => Duration::from_secs(1800),
            Err(RecvTimeoutError::Timeout) => {
                due = copy(&app).map(|wait| Instant::now() + wait);
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => return,
        };
        let at = Instant::now() + wait;
        due = Some(due.map_or(at, |d| d.min(at)));
    }
}

/// One run. Returns how long to wait before trying again, if it needs to.
fn copy(app: &AppHandle) -> Option<Duration> {
    let state = app.state::<AppState>();
    let store = state.store().ok()?;
    let turn = state.copy_turn.load(SeqCst);
    let c = config(&store);
    if !c.on {
        return None;
    }
    // A recovery may be taking this very copy over.
    let Ok(_alone) = state.recovering.try_lock() else { return Some(Duration::from_secs(30)) };
    let check = now_ms() - c.checked > CHECK;
    let tell = |live: Live| {
        // Not if the user has since chosen another folder.
        if state.copy_turn.load(SeqCst) == turn {
            *lock(&state.copying) = live;
            let _ = app.emit("copy-changed", ());
        }
    };
    let mut told = Instant::now();
    let target = Target { folder: &c.folder, id: &c.id, owner: &c.owner, computer: &computer(), started: c.finished.is_some(), room: ROOM, check };
    let result = store.copy_to(&target, &mut |done, total| {
        // Small updates come and go unseen. Long ones show how far they are.
        if total > 0 && told.elapsed() > Duration::from_millis(400) {
            told = Instant::now();
            tell(Live { progress: Some(done as f64 / total as f64), error: None });
        }
        state.copy_turn.load(SeqCst) == turn
    });
    if state.copy_turn.load(SeqCst) != turn {
        return None; // the change that stopped it also asked for a new run
    }
    match result {
        Ok(covered) => {
            update(&state, &store, &c, |c| {
                (c.covered, c.finished, c.warned) = (covered, Some(now_ms()), false);
                if check {
                    c.checked = now_ms();
                }
            });
            tell(Live::default());
            None
        }
        Err(e) => {
            let missing = matches!(e, Error::CopyMissing);
            let message = e.to_string();
            tell(Live { progress: None, error: Some((e.code(), message.clone())) });
            if !c.warned && waiting_since(&store, &c).is_some_and(|t| now_ms() - t > STALE) {
                notify_user(app, "Your second copy is out of date", &format!("Nothing has been copied for over 3 days. {message}"));
                update(&state, &store, &c, |c| c.warned = true);
            }
            // A missing drive is cheap to look for, and should be caught soon after it's plugged in.
            Some(Duration::from_secs(if missing { 120 } else { 1800 }))
        }
    }
}

fn update(state: &AppState, store: &Store, was: &Config, change: impl FnOnce(&mut Config)) {
    let _config = lock(&state.copy_config);
    let mut now = config(store);
    if now.id == was.id {
        change(&mut now);
        let _ = save_config(store, &now);
    }
}
