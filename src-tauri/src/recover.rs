//! Getting a history back from a second copy, on a new PC or after this one's was damaged.
use crate::{
    copier::{self, Ask, Config},
    state::{AppState, Settings, lock},
    watch::Message,
};
use onionskin_store::{
    Error, Options, Result, Store, new_id, now_ms,
    copy::COPY_FOLDER,
};
use serde::Serialize;
use std::{
    path::Path,
    sync::atomic::Ordering::SeqCst,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Serialize)]
pub struct Returned {
    name: String,
    folder: Option<String>,
    /// The project's own folder was still there, so nothing was written.
    kept: bool,
    error: Option<String>,
}

#[derive(Serialize)]
pub struct Loss {
    project: String,
    path: String,
    /// An earlier state came back instead.
    older: bool,
}

#[derive(Serialize)]
pub struct Recovered {
    projects: Vec<Returned>,
    losses: Vec<Loss>,
}

pub fn recover(app: &AppHandle, copy: &Path, list: &str, into: &Path, keep_copying: bool) -> Result<Recovered> {
    let state = app.state::<AppState>();
    // Stop any copying, and wait until it has.
    state.copy_turn.fetch_add(1, SeqCst);
    let result = {
        let _alone = lock(&state.recovering);
        replace(app, &state, copy, list, into, keep_copying)
    };
    let _ = state.copier.send(Ask::Now);
    result
}

/// Nothing changes for this PC until everything is in place. Its current history is set aside, not deleted.
fn replace(app: &AppHandle, state: &AppState, copy: &Path, list: &str, into: &Path, keep_copying: bool) -> Result<Recovered> {
    if !into.is_absolute() || !into.is_dir() {
        return Err(Error::Invalid("Choose a folder that exists for the files.".into()));
    }
    let name = format!("history-{}", now_ms());
    let mut told = Instant::now();
    let (store, older) = Store::recover_from(copy, list, &state.home.join(&name), Options::default(), &mut |done, total| {
        if told.elapsed() > Duration::from_millis(200) || done == total {
            told = Instant::now();
            let _ = app.emit("recover-progress", if total == 0 { 1.0 } else { done as f64 / total as f64 });
        }
        true
    })?;

    // This PC's own choice about starting with Windows stands.
    let mine = state.settings();
    let mut settings: Settings = store.setting("settings")?.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    (settings.autostart, settings.autostart_asked) = (mine.autostart, mine.autostart_asked);
    store.set_setting("settings", &serde_json::to_string(&settings).unwrap())?;

    let mut out = Recovered { projects: vec![], losses: vec![] };
    for p in store.projects()? {
        out.losses.extend(older.iter().filter(|o| o.project == p.id).map(|o| Loss { project: p.name.clone(), path: o.path.clone(), older: o.hash.is_some() }));
        out.projects.push(if p.available {
            Returned { name: p.name, folder: Some(p.path), kept: true, error: None }
        } else {
            match store.put_back(&p.id, into, &older) {
                Ok(f) => Returned { name: p.name, folder: Some(f.to_string_lossy().into_owned()), kept: false, error: None },
                Err(e) => Returned { name: p.name, folder: None, kept: false, error: Some(e.to_string()) },
            }
        });
    }

    if keep_copying
        && let (Some(id), Some(parent)) = (copy.file_name(), copy.parent())
        && parent.file_name().is_some_and(|n| n == COPY_FOLDER)
        && let Some(folder) = parent.parent()
    {
        let owner = new_id();
        if Store::take_over_copy(copy, &owner, &copier::computer()).is_ok() {
            let c = Config { on: true, folder: folder.into(), id: id.to_string_lossy().into_owned(), owner, since: now_ms(), ..Default::default() };
            copier::save_config(&store, &c)?;
        }
    }

    let ids: Vec<String> = store.projects()?.into_iter().map(|p| p.id).collect();
    state.switch_to(&name, store)?;
    state.copy_turn.fetch_add(1, SeqCst);
    *lock(&state.copying) = Default::default();
    *lock(&state.trouble) = Default::default();
    crate::apply_shortcut(app, &settings.shortcut);
    let _ = state.watcher.send(Message::Refresh);
    for event in ["settings-changed", "projects-changed", "status-changed", "copy-changed"] {
        let _ = app.emit(event, ());
    }
    for id in ids {
        let _ = app.emit("history-changed", id);
    }
    Ok(out)
}
