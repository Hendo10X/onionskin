//! Everything the interface can ask for. Paths come from the database or a dialog, never from the page,
//! except folders the user picked or dropped, which are checked here.
use crate::{
    apply_shortcut,
    copier::{self, Advice, Ask, CopyStatus},
    recover::{self, Recovered},
    state::{AppState, Settings, THEMES, Trouble, default_extensions, lock},
    watch::Message,
};
use onionskin_store::{Error, FileChange, FoundFile, Kind, Project, Result, Snapshot, StorageUse, clean_extensions, copy::FoundCopy, scan};
use serde::Serialize;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{
    AppHandle, Emitter, State,
    ipc::{InvokeBody, Request, Response},
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_dialog::DialogExt;

type S<'a> = State<'a, AppState>;

#[derive(Serialize)]
pub struct Found {
    path: String,
    name: String,
    files: Vec<FoundFile>,
    extensions: Vec<String>,
}

#[tauri::command(async)]
pub fn pick_folder(app: AppHandle, title: Option<String>) -> Option<String> {
    app.dialog().file().set_title(title.as_deref().unwrap_or("Choose a project folder")).blocking_pick_folder()?.into_path().ok().map(|p| p.to_string_lossy().into_owned())
}

/// Lists model files. Records nothing.
#[tauri::command(async)]
pub fn scan_folder(path: PathBuf, extensions: Option<Vec<String>>) -> Result<Found> {
    if !path.is_dir() {
        return Err(Error::Invalid("Choose a folder, not a file.".into()));
    }
    let extensions = clean_extensions(&extensions.unwrap_or_else(default_extensions))?;
    let files = scan::scan(&path, &extensions, &HashSet::new())?.files;
    let name = path.file_name().map_or_else(|| path.to_string_lossy().into_owned(), |n| n.to_string_lossy().into_owned());
    Ok(Found { path: path.to_string_lossy().into_owned(), name, files, extensions })
}

#[tauri::command(async)]
pub fn list_projects(state: S) -> Result<Vec<Project>> {
    state.store()?.projects()
}

#[tauri::command(async)]
pub fn add_project(state: S, path: PathBuf, extensions: Vec<String>, excluded: Vec<String>) -> Result<Project> {
    let store = state.store()?;
    let project = store.add_project(&path, &extensions, &excluded)?;
    if project.last_saved_at.is_none()
        && let Err(e) = save(&state, &project.id, Some("Starting point"))
    {
        // Nothing was recorded yet, so back out and let the user try again.
        let _ = store.remove_project(&project.id, true);
        return Err(e);
    }
    let _ = state.watcher.send(Message::Refresh);
    let _ = state.copier.send(Ask::Soon);
    store.project(&project.id)
}

#[tauri::command(async)]
pub fn set_project_options(state: S, id: String, extensions: Vec<String>, excluded: Vec<String>) -> Result<Project> {
    let p = state.store()?.set_project_options(&id, &extensions, &excluded)?;
    let _ = state.watcher.send(Message::Changed { project: id, path: None });
    let _ = state.copier.send(Ask::Later);
    Ok(p)
}

#[tauri::command(async)]
pub fn relocate_project(state: S, id: String, path: PathBuf) -> Result<Project> {
    let p = state.store()?.relocate_project(&id, &path)?;
    let _ = state.watcher.send(Message::Refresh);
    Ok(p)
}

#[tauri::command(async)]
pub fn remove_project(state: S, id: String, delete_history: bool) -> Result<()> {
    state.store()?.remove_project(&id, delete_history)?;
    let _ = state.copier.send(Ask::Later);
    let _ = state.watcher.send(Message::Refresh);
    Ok(())
}

#[tauri::command(async)]
pub fn list_snapshots(state: S, project: String) -> Result<Vec<Snapshot>> {
    state.store()?.snapshots(&project)
}

#[tauri::command(async)]
pub fn pending_changes(state: S, project: String) -> Result<Vec<FileChange>> {
    state.store()?.pending_changes(&project)
}

/// A version covers every file, so wait a moment for one that is mid-save.
fn save(state: &S, project: &str, note: Option<&str>) -> Result<String> {
    let store = state.store()?;
    let mut tries = 0;
    loop {
        match store.capture(project, Kind::Version, note) {
            Ok(out) => {
                let _ = store.count_use("version");
                return out.snapshot.ok_or(Error::NotFound("version"));
            }
            Err(e) if e.is_temporary() && tries < 6 => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(500));
            }
            Err(e) => return Err(e),
        }
    }
}

#[tauri::command(async)]
pub fn save_version(app: AppHandle, state: S, project: String, note: Option<String>) -> Result<String> {
    let id = save(&state, &project, note.as_deref())?;
    let _ = app.emit("history-changed", &project);
    let _ = state.copier.send(Ask::Soon);
    Ok(id)
}

#[tauri::command(async)]
pub fn edit_note(state: S, id: String, note: Option<String>) -> Result<()> {
    state.store()?.edit_note(&id, note.as_deref())?;
    let _ = state.copier.send(Ask::Later);
    Ok(())
}

#[tauri::command(async)]
pub fn promote_autosave(state: S, id: String, note: Option<String>) -> Result<()> {
    state.store()?.promote_autosave(&id, note.as_deref())?;
    let _ = state.copier.send(Ask::Soon);
    Ok(())
}

/// With `confirm` false, only says how many bytes deleting would free.
#[tauri::command(async)]
pub fn delete_snapshot(state: S, id: String, confirm: bool) -> Result<u64> {
    let store = state.store()?;
    if !confirm {
        return store.space_freed_by(&id);
    }
    let _ = state.copier.send(Ask::Later);
    store.delete_snapshots(&[id])
}

#[tauri::command(async)]
pub fn read_file_at(state: S, snapshot: String, path: String) -> Result<Response> {
    Ok(Response::new(state.store()?.read_file_at(&snapshot, &path)?))
}

fn remember(state: &S, path: PathBuf) -> String {
    let text = path.to_string_lossy().into_owned();
    lock(&state.restored).insert(path);
    text
}

#[tauri::command(async)]
pub fn restore_file(state: S, snapshot: String, path: String) -> Result<String> {
    let store = state.store()?;
    let to = store.restore_file(&snapshot, &path)?;
    let _ = store.count_use("restore");
    Ok(remember(&state, to))
}

#[tauri::command(async)]
pub fn restore_version(state: S, snapshot: String) -> Result<String> {
    let store = state.store()?;
    let to = store.restore_version(&snapshot)?;
    let _ = store.count_use("restore");
    Ok(remember(&state, to))
}

/// Opens a restored copy in its own app, or shows it in its folder.
#[tauri::command(async)]
pub fn open_restored(state: S, path: PathBuf, reveal: bool) -> Result<()> {
    if !lock(&state.restored).contains(&path) || !path.exists() {
        return Err(Error::NotFound("restored copy"));
    }
    let mut explorer = std::process::Command::new("explorer.exe");
    if reveal {
        use std::os::windows::process::CommandExt;
        explorer.raw_arg(format!("/select,\"{}\"", path.display()));
    } else {
        explorer.arg(&path);
    }
    explorer.spawn()?;
    Ok(())
}

#[tauri::command(async)]
pub fn get_compare(state: S, old: String, new: String, engine: i64) -> Result<Option<String>> {
    state.store()?.get_compare(&old, &new, engine)
}

#[tauri::command(async)]
pub fn put_compare(state: S, old: String, new: String, engine: i64, result: String) -> Result<()> {
    state.store()?.put_compare(&old, &new, engine, &result)
}

/// Empty when nothing is cached.
#[tauri::command(async)]
pub fn get_scene(state: S, hash: String, engine: i64) -> Result<Response> {
    Ok(Response::new(state.store()?.get_scene(&hash, engine)?.unwrap_or_default()))
}

fn raw<'a>(request: &'a Request<'_>) -> Result<&'a [u8]> {
    match request.body() {
        InvokeBody::Raw(b) => Ok(b),
        _ => Err(Error::Invalid("Expected file contents.".into())),
    }
}

fn header<'a>(request: &'a Request<'_>, name: &str) -> &'a str {
    request.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or_default()
}

#[tauri::command(async)]
pub fn put_scene(state: S, request: Request<'_>) -> Result<()> {
    let engine = header(&request, "engine").parse().unwrap_or(0);
    state.store()?.put_scene(header(&request, "hash"), engine, raw(&request)?)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    #[serde(flatten)]
    settings: Settings,
    shortcut_error: Option<String>,
    data_folder: String,
}

fn view(state: &S) -> SettingsView {
    SettingsView { settings: state.settings(), shortcut_error: lock(&state.shortcut_error).clone(), data_folder: state.data().to_string_lossy().into_owned() }
}

#[tauri::command(async)]
pub fn get_settings(state: S) -> SettingsView {
    view(&state)
}

#[tauri::command(async)]
pub fn set_settings(app: AppHandle, state: S, settings: Settings) -> Result<SettingsView> {
    let store = state.store()?;
    let before = state.settings();
    if !(1..=365).contains(&settings.keep_days) || !(0..=3650).contains(&settings.daily_days) {
        return Err(Error::Invalid("Keep autosaves for at least one day.".into()));
    }
    if !THEMES.iter().any(|(name, _)| *name == settings.theme) {
        return Err(Error::Invalid("That color mode doesn't exist.".into()));
    }
    if settings.autostart != before.autostart {
        let auto = app.autolaunch();
        let done = if settings.autostart { auto.enable() } else { auto.disable() };
        done.map_err(|e| Error::Invalid(format!("Windows didn't accept the startup change: {e}")))?;
    }
    if settings.shortcut != before.shortcut {
        apply_shortcut(&app, &settings.shortcut);
        if let Some(e) = lock(&state.shortcut_error).clone() {
            apply_shortcut(&app, &before.shortcut);
            return Err(Error::Invalid(e));
        }
    }
    store.set_setting("settings", &serde_json::to_string(&settings).unwrap())?;
    let _ = app.emit("settings-changed", ());
    Ok(view(&state))
}

#[tauri::command(async)]
pub fn get_status(state: S) -> Trouble {
    lock(&state.trouble).clone()
}

#[tauri::command(async)]
pub fn get_storage(state: S) -> Result<StorageUse> {
    state.store()?.storage_use()
}

/// Ask where to save, then write. Returns nothing if the user cancels.
fn save_as(app: &AppHandle, name: &str, kind: &str, ext: &str, bytes: &[u8]) -> Result<Option<String>> {
    let Some(path) = app.dialog().file().set_file_name(name).add_filter(kind, &[ext]).blocking_save_file().and_then(|p| p.into_path().ok()) else {
        return Ok(None);
    };
    // Whatever was typed, this can only ever write its own kind of file.
    let path = if scan::extension(&path.to_string_lossy()) == ext { path } else { PathBuf::from(format!("{}.{ext}", path.display())) };
    std::fs::write(&path, bytes)?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command(async)]
pub fn export_png(app: AppHandle, request: Request<'_>) -> Result<Option<String>> {
    let bytes = raw(&request)?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err(Error::Invalid("The picture couldn't be created.".into()));
    }
    save_as(&app, "Onionskin compare.png", "PNG image", "png", bytes)
}

#[tauri::command(async)]
pub fn export_usage(app: AppHandle, state: S) -> Result<Option<String>> {
    save_as(&app, "Onionskin usage.txt", "Text", "txt", state.store()?.usage_summary()?.as_bytes())
}

#[tauri::command(async)]
pub fn count_use(state: S, event: String) -> Result<()> {
    if !["compare", "preview", "export"].contains(&event.as_str()) {
        return Err(Error::Invalid("Unknown event.".into()));
    }
    state.store()?.count_use(&event)
}

#[tauri::command(async)]
pub fn get_copy_status(state: S) -> Result<CopyStatus> {
    copier::status(&state)
}

#[tauri::command(async)]
pub fn check_copy_folder(state: S, path: PathBuf) -> Result<Advice> {
    copier::advise(&state, &path)
}

/// Without a path, turns the second copy off. What was copied stays.
#[tauri::command(async)]
pub fn set_second_copy(state: S, path: Option<PathBuf>) -> Result<CopyStatus> {
    copier::choose(&state, path.as_deref())?;
    copier::status(&state)
}

#[tauri::command(async)]
pub fn copy_now(state: S) {
    let _ = state.copier.send(Ask::Now);
}

#[tauri::command(async)]
pub fn find_copies(path: PathBuf) -> Vec<FoundCopy> {
    copier::found(&path)
}

#[tauri::command(async)]
pub fn recover(app: AppHandle, copy: PathBuf, list: String, into: PathBuf, keep_copying: bool) -> Result<Recovered> {
    recover::recover(&app, &copy, &list, &into, keep_copying)
}

pub fn data_folder(app: &AppHandle) -> PathBuf {
    use tauri::Manager;
    std::env::var_os("ONIONSKIN_DATA_DIR")
        .map(PathBuf::from)
        .or_else(|| app.path().app_local_data_dir().ok())
        .unwrap_or_else(|| Path::new("onionskin-data").into())
}
