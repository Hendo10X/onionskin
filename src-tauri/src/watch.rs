//! Notices saves, waits for each file to settle, then records an autosave.
use crate::{
    copier::Ask,
    notify_user, set_tray_busy,
    state::{AppState, lock},
};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use onionskin_store::{Error, Kind, now_ms, scan};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::mpsc::{Receiver, RecvTimeoutError, Sender},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};

/// A file must keep the same size and time for this long before it is read.
const SETTLE: Duration = Duration::from_secs(2);
const TICK: Duration = Duration::from_millis(500);
/// Windows can drop change events, so everything is looked over now and then. This only lists files.
const PATROL: Duration = Duration::from_secs(600);
/// How long a file may stay locked before the user hears about it.
const PATIENCE: Duration = Duration::from_secs(90);

pub enum Message {
    /// Projects were added, removed or moved.
    Refresh,
    Changed { project: String, path: Option<PathBuf> },
}

type Signature = Option<(u64, std::time::SystemTime)>;

struct Pending {
    files: HashMap<PathBuf, Signature>,
    steady_since: Instant,
    not_before: Instant,
    tries: u32,
    failing_since: Option<Instant>,
}

impl Pending {
    fn new() -> Self {
        let now = Instant::now();
        Pending { files: HashMap::new(), steady_since: now, not_before: now, tries: 0, failing_since: None }
    }

    fn retry(&mut self) {
        self.tries += 1;
        self.not_before = Instant::now() + SETTLE * self.tries.min(15);
        self.failing_since.get_or_insert_with(Instant::now);
    }
}

fn signature(path: &Path) -> Signature {
    fs::metadata(path).ok().and_then(|m| Some((m.len(), m.modified().ok()?)))
}

struct Watch {
    app: AppHandle,
    send: Sender<Message>,
    watchers: HashMap<String, (String, RecommendedWatcher)>,
    pending: BTreeMap<String, Pending>,
    cleaned: HashMap<String, i64>,
    /// Projects whose folder is missing, and the user has been told.
    gone: HashSet<String>,
}

pub fn run(app: AppHandle, send: Sender<Message>, receive: Receiver<Message>) {
    let mut w = Watch { app, send, watchers: HashMap::new(), pending: BTreeMap::new(), cleaned: HashMap::new(), gone: HashSet::new() };
    if let Err(e) = w.state().store() {
        notify_user(&w.app, "Recording has stopped", &e.to_string());
    }
    w.refresh(true);
    let mut patrolled = Instant::now();
    loop {
        // With nothing pending the thread sleeps, so idle costs no processor time.
        let wait = if w.pending.is_empty() { PATROL.saturating_sub(patrolled.elapsed()) } else { TICK };
        match receive.recv_timeout(wait) {
            Ok(m) => {
                w.take(m);
                while let Ok(m) = receive.try_recv() {
                    w.take(m);
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        if patrolled.elapsed() >= PATROL {
            patrolled = Instant::now();
            w.refresh(true);
        }
        w.settle();
    }
}

impl Watch {
    fn state(&self) -> tauri::State<'_, AppState> {
        self.app.state::<AppState>()
    }

    fn take(&mut self, m: Message) {
        match m {
            Message::Refresh => self.refresh(false),
            Message::Changed { project, path } => {
                let p = self.pending.entry(project).or_insert_with(Pending::new);
                p.steady_since = Instant::now();
                if let Some(path) = path {
                    p.files.insert(path.clone(), signature(&path));
                }
            }
        }
    }

    /// Match watchers to the current projects. `look` also checks each one for missed changes.
    fn refresh(&mut self, look: bool) {
        let Ok(store) = self.state().store() else { return };
        let Ok(projects) = store.projects() else { return };
        self.watchers.retain(|id, (path, _)| projects.iter().any(|p| &p.id == id && &p.path == path && p.available));
        for p in &projects {
            if p.available {
                self.gone.remove(&p.id);
            } else if self.gone.insert(p.id.clone()) {
                notify_user(&self.app, &format!("Recording has stopped for {}", p.name), &format!("Its folder isn't at {} any more.", p.path));
            }
        }
        for p in projects.iter().filter(|p| p.available) {
            let new = !self.watchers.contains_key(&p.id);
            if new && let Some(w) = self.watch(&p.id, &p.path, p.extensions.clone()) {
                self.watchers.insert(p.id.clone(), (p.path.clone(), w));
            }
            if new || look {
                self.pending.entry(p.id.clone()).or_insert_with(Pending::new);
            }
        }
        let _ = self.app.emit("projects-changed", ());
    }

    fn watch(&self, id: &str, path: &str, extensions: Vec<String>) -> Option<RecommendedWatcher> {
        let (send, id) = (self.send.clone(), id.to_string());
        let mut w = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
            let changed = |path| {
                let _ = send.send(Message::Changed { project: id.clone(), path });
            };
            match event {
                Ok(e) if e.kind.is_access() => {}
                Ok(e) => {
                    for path in e.paths {
                        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                        if scan::is_tracked(&name, &extensions) {
                            changed(Some(path));
                        } else if !e.kind.is_modify() && scan::extension(&name).is_empty() {
                            changed(None); // a folder came or went
                        } else if matches!(e.kind, notify::EventKind::Modify(notify::event::ModifyKind::Name(_))) {
                            changed(None);
                        }
                    }
                }
                Err(_) => changed(None), // events were lost, so look at everything
            }
        })
        .ok()?;
        w.watch(Path::new(path), RecursiveMode::Recursive).ok()?;
        Some(w)
    }

    fn settle(&mut self) {
        let now = Instant::now();
        let mut ready = Vec::new();
        for (id, p) in &mut self.pending {
            for (path, was) in &mut p.files {
                let is = signature(path);
                if is != *was {
                    *was = is;
                    p.steady_since = now;
                }
            }
            if now.duration_since(p.steady_since) >= SETTLE && now >= p.not_before {
                ready.push(id.clone());
            }
        }
        for id in ready {
            self.record(&id);
        }
    }

    fn record(&mut self, id: &str) {
        let Ok(store) = self.state().store() else { return };
        set_tray_busy(&self.app, true);
        let result = store.capture(id, Kind::Autosave, None);
        set_tray_busy(&self.app, false);
        match result {
            Ok(out) => {
                if out.snapshot.is_some() {
                    let _ = store.count_use("autosave");
                    let _ = self.app.emit("history-changed", id);
                    let _ = self.state().copier.send(Ask::Later);
                }
                self.trouble(|t| {
                    t.low_disk = None;
                    t.failing.remove(id);
                });
                if out.skipped.is_empty() {
                    self.pending.remove(id);
                    self.trouble(|t| drop(t.locked.remove(id)));
                } else if let Some(p) = self.pending.get_mut(id) {
                    p.retry();
                    if p.failing_since.is_some_and(|t| t.elapsed() > PATIENCE) {
                        let names: Vec<String> = out.skipped.iter().map(|s| s.path.clone()).collect();
                        if !lock(&self.state().trouble).locked.contains_key(id) {
                            notify_user(&self.app, "A file isn't being recorded", &format!("{} is locked by another app. We'll keep trying.", names.join(", ")));
                        }
                        self.trouble(|t| drop(t.locked.insert(id.into(), names)));
                    }
                }
                self.clean_up(id, &store);
            }
            Err(Error::FolderMissing) | Err(Error::NotFound(_)) => {
                self.pending.remove(id);
                self.watchers.remove(id);
                self.refresh(false);
            }
            Err(e) => {
                let mut lasting = false;
                if let Some(p) = self.pending.get_mut(id) {
                    p.retry();
                    lasting = p.failing_since.is_some_and(|t| t.elapsed() > PATIENCE);
                }
                if let Error::LowDisk { .. } = e {
                    let message = e.to_string();
                    let first = lock(&self.state().trouble).low_disk.is_none();
                    self.trouble(|t| t.low_disk = Some(message.clone()));
                    if first {
                        notify_user(&self.app, "Recording is paused", &message);
                    }
                } else if lasting {
                    let message = e.to_string();
                    if !lock(&self.state().trouble).failing.contains_key(id) {
                        notify_user(&self.app, "Recording has stopped", &message);
                    }
                    self.trouble(|t| drop(t.failing.insert(id.into(), message)));
                }
            }
        }
    }

    /// Once a day per project, after a capture.
    fn clean_up(&mut self, id: &str, store: &onionskin_store::Store) {
        let now = now_ms();
        if self.cleaned.get(id).is_some_and(|t| now - t < 86_400_000) {
            return;
        }
        self.cleaned.insert(id.into(), now);
        let s = self.state().settings();
        if store.clean_up_autosaves(id, now, s.keep_days, s.daily_days).is_ok_and(|freed| freed > 0) {
            let _ = self.app.emit("history-changed", id);
            let _ = self.state().copier.send(Ask::Later);
        }
    }

    fn trouble(&self, change: impl FnOnce(&mut crate::state::Trouble)) {
        let state = self.state();
        let mut t = lock(&state.trouble);
        let before = t.clone();
        change(&mut t);
        if *t != before {
            drop(t);
            let _ = self.app.emit("status-changed", ());
        }
    }
}
