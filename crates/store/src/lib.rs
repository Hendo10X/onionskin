//! Onionskin's storage engine. It only ever reads the user's model files.
pub mod copy;
mod error;
mod objects;
pub mod platform;
pub mod scan;

pub use error::{Error, Result};
pub use objects::{ChunkSizes, hash_file};
pub use scan::{DEFAULT_EXTENSIONS, FoundFile, MARKER};

use chrono::{Local, NaiveDate, TimeZone};
use objects::{Objects, mtime_of};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs::{self, File},
    io::{BufWriter, Write},
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

const DAY_MS: i64 = 86_400_000;
const SCENE_CACHE_LIMIT: u64 = 1 << 30;

#[derive(Clone, Copy)]
pub struct Options {
    pub chunks: ChunkSizes,
    /// Capture pauses below this much free space.
    pub min_free: u64,
}

impl Default for Options {
    fn default() -> Self {
        Options { chunks: ChunkSizes::default(), min_free: 2_000_000_000 }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Autosave,
    Version,
}

impl Kind {
    fn as_str(self) -> &'static str {
        if self == Kind::Version { "version" } else { "autosave" }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub id: String,
    pub name: String,
    pub path: String,
    pub created_at: i64,
    pub extensions: Vec<String>,
    pub excluded: Vec<String>,
    /// False when the folder has been moved, renamed or unplugged.
    pub available: bool,
    pub last_saved_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotFile {
    pub path: String,
    pub hash: String,
    pub size: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Change {
    Added,
    Changed,
    Removed,
}

#[derive(Clone, Debug, Serialize)]
pub struct FileChange {
    pub path: String,
    pub change: Change,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub id: String,
    pub kind: Kind,
    pub note: Option<String>,
    pub created_at: i64,
    pub files: Vec<SnapshotFile>,
    /// Versions are measured against the version before, autosaves against the state before.
    pub changes: Vec<FileChange>,
    pub compared_with: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct Skipped {
    pub path: String,
    pub reason: String,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Outcome {
    /// `None` when nothing had changed.
    pub snapshot: Option<String>,
    pub skipped: Vec<Skipped>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageUse {
    /// Disk space the history takes up.
    pub stored: u64,
    /// What full copies of every saved state would take up.
    pub as_copies: u64,
    pub free: u64,
}

pub struct Store {
    data: PathBuf,
    db: Mutex<Connection>,
    objects: Objects,
    options: Options,
    /// Held while the set of stored chunks changes, so clean-up never races a capture.
    writing: Mutex<()>,
}

type Manifest = BTreeMap<String, String>;

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    // A panic while holding the lock leaves SQLite to roll back, so the data is still sound.
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn local_day(ms: i64) -> NaiveDate {
    Local.timestamp_millis_opt(ms).earliest().map_or(NaiveDate::MIN, |t| t.date_naive())
}

fn time_label(ms: i64) -> String {
    Local.timestamp_millis_opt(ms).earliest().map_or("unknown time".into(), |t| t.format("%-d %b %H.%M").to_string())
}

impl Store {
    pub fn open(data: &Path, options: Options) -> Result<Self> {
        fs::create_dir_all(data)?;
        let objects = Objects::new(data, options.chunks)?;
        fs::create_dir_all(data.join("scenes"))?;
        let db = Connection::open(data.join("history.db"))?;
        db.busy_timeout(std::time::Duration::from_secs(5))?;
        let damaged = |_| Error::Damaged("the history database can't be read".into());
        db.pragma_update(None, "journal_mode", "WAL").map_err(damaged)?;
        db.pragma_update(None, "synchronous", "FULL")?;
        db.pragma_update(None, "foreign_keys", "ON")?;
        let check: String = db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0)).map_err(damaged)?;
        if check != "ok" {
            return Err(Error::Damaged("the history database failed its self-check".into()));
        }
        db.execute_batch(include_str!("schema.sql")).map_err(damaged)?;
        let store = Store { data: data.into(), db: Mutex::new(db), objects, options, writing: Mutex::new(()) };
        store.recover()?;
        Ok(store)
    }

    /// Remove whatever a crash left half-finished. Completed captures are untouched.
    fn recover(&self) -> Result<()> {
        self.objects.clear_tmp()?;
        let db = lock(&self.db);
        let pending: Vec<String> =
            db.prepare("SELECT path FROM pending_restores")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        for p in pending {
            let _ = fs::remove_file(&p);
        }
        db.execute("DELETE FROM pending_restores", [])?;
        let known: HashSet<String> =
            db.prepare("SELECT DISTINCT chunk_hash FROM file_chunks")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        drop(db);
        let mut orphans = Vec::new();
        self.objects.each(|h, _| {
            if !known.contains(h) {
                orphans.push(h.to_string());
            }
        })?;
        for h in orphans.iter().filter(|h| h.len() == 64) {
            self.objects.remove(h);
        }
        Ok(())
    }

    // ---- Projects ----

    pub fn projects(&self) -> Result<Vec<Project>> {
        let ids: Vec<String> = lock(&self.db)
            .prepare("SELECT p.id FROM projects p JOIN project_options o ON o.project_id = p.id WHERE archived = 0 ORDER BY p.name COLLATE NOCASE")?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        ids.iter().map(|id| self.project(id)).collect()
    }

    pub fn project(&self, id: &str) -> Result<Project> {
        let mut p = lock(&self.db)
            .query_row(
                "SELECT p.id, p.name, p.path, p.created_at, o.extensions, o.excluded,
                        (SELECT MAX(created_at) FROM snapshots WHERE project_id = p.id)
                 FROM projects p JOIN project_options o ON o.project_id = p.id WHERE p.id = ?1",
                [id],
                |r| {
                    Ok(Project {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        path: r.get(2)?,
                        created_at: r.get(3)?,
                        extensions: serde_json::from_str(&r.get::<_, String>(4)?).unwrap_or_default(),
                        excluded: serde_json::from_str(&r.get::<_, String>(5)?).unwrap_or_default(),
                        available: false,
                        last_saved_at: r.get(6)?,
                    })
                },
            )
            .optional()?
            .ok_or(Error::NotFound("project"))?;
        p.available = self.is_here(&p)?;
        Ok(p)
    }

    /// Is the folder at the saved path still this project?
    fn is_here(&self, p: &Project) -> Result<bool> {
        let root = Path::new(&p.path);
        if !root.is_dir() {
            return Ok(false);
        }
        match read_marker(root) {
            Some(id) => Ok(id == p.id),
            None => {
                // The marker was deleted. Accept the folder only if it still holds a known file.
                let known = self.latest_manifest(&p.id)?;
                let same = known.is_empty() || known.keys().any(|f| root.join(f).is_file());
                if same {
                    let _ = write_marker(root, &p.id);
                }
                Ok(same)
            }
        }
    }

    pub fn add_project(&self, path: &Path, extensions: &[String], excluded: &[String]) -> Result<Project> {
        if !path.is_absolute() || !path.is_dir() {
            return Err(Error::Invalid("Choose a folder that exists.".into()));
        }
        if self.data.starts_with(path) || path.starts_with(&self.data) {
            return Err(Error::Invalid("That folder holds Onionskin's own history. Choose the folder with your models.".into()));
        }
        let extensions = clean_extensions(extensions)?;
        let path_text = path.to_string_lossy().into_owned();
        let marker = read_marker(path);
        for p in self.projects()? {
            if Path::new(&p.path) == path || (marker.as_deref() == Some(&p.id) && !p.available) {
                if p.path != path_text {
                    return self.relocate_project(&p.id, path);
                }
                return Err(Error::Invalid(format!("{} is already a project.", p.name)));
            }
        }
        let known = |id: &String| -> Result<bool> {
            Ok(lock(&self.db)
                .query_row("SELECT 1 FROM projects p JOIN project_options o ON o.project_id = p.id WHERE p.id = ?1 AND archived = 1", [id], |_| Ok(()))
                .optional()?
                .is_some())
        };
        let options = (serde_json::to_string(&extensions).unwrap(), serde_json::to_string(excluded).unwrap());
        let id = match marker {
            // A project whose history was kept when it was removed: pick it up again.
            Some(id) if known(&id)? => {
                let mut db = lock(&self.db);
                let tx = db.transaction()?;
                tx.execute("UPDATE projects SET path = ?2 WHERE id = ?1", params![id, path_text])?;
                tx.execute(
                    "UPDATE project_options SET archived = 0, extensions = ?2, excluded = ?3 WHERE project_id = ?1",
                    params![id, options.0, options.1],
                )?;
                tx.commit()?;
                id
            }
            _ => {
                let id = new_id();
                write_marker(path, &id)?;
                let name = path.file_name().map_or(path_text.clone(), |n| n.to_string_lossy().into_owned());
                let mut db = lock(&self.db);
                let tx = db.transaction()?;
                tx.execute("INSERT INTO projects VALUES (?1, ?2, ?3, ?4)", params![id, name, path_text, now_ms()])?;
                tx.execute("INSERT INTO project_options VALUES (?1, ?2, ?3, 0)", params![id, options.0, options.1])?;
                tx.commit()?;
                id
            }
        };
        self.project(&id)
    }

    pub fn set_project_options(&self, id: &str, extensions: &[String], excluded: &[String]) -> Result<Project> {
        let extensions = clean_extensions(extensions)?;
        lock(&self.db).execute(
            "UPDATE project_options SET extensions = ?2, excluded = ?3 WHERE project_id = ?1",
            params![id, serde_json::to_string(&extensions).unwrap(), serde_json::to_string(excluded).unwrap()],
        )?;
        self.project(id)
    }

    pub fn relocate_project(&self, id: &str, path: &Path) -> Result<Project> {
        if !path.is_absolute() || !path.is_dir() {
            return Err(Error::Invalid("Choose a folder that exists.".into()));
        }
        let known = self.latest_manifest(id)?;
        let matches = match read_marker(path) {
            Some(found) => found == id,
            None => known.keys().any(|f| path.join(f).is_file()),
        };
        if !matches {
            return Err(Error::Invalid("That folder doesn't look like this project. Choose the folder that was moved or renamed.".into()));
        }
        write_marker(path, id)?;
        lock(&self.db).execute("UPDATE projects SET path = ?2 WHERE id = ?1", params![id, path.to_string_lossy()])?;
        self.project(id)
    }

    /// Never touches model files. Only our own marker goes, and only with the history.
    pub fn remove_project(&self, id: &str, delete_history: bool) -> Result<()> {
        let project = self.project(id)?;
        if !delete_history {
            lock(&self.db).execute("UPDATE project_options SET archived = 1 WHERE project_id = ?1", [id])?;
            return Ok(());
        }
        let _writing = lock(&self.writing);
        let mut db = lock(&self.db);
        let tx = db.transaction()?;
        let ids: Vec<String> =
            tx.prepare("SELECT id FROM snapshots WHERE project_id = ?1")?.query_map([id], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
        let doomed = doomed_by(&tx, &ids)?;
        delete_rows(&tx, &ids, &doomed)?;
        for t in ["file_state", "project_options"] {
            tx.execute(&format!("DELETE FROM {t} WHERE project_id = ?1"), [id])?;
        }
        tx.execute("DELETE FROM projects WHERE id = ?1", [id])?;
        tx.commit()?;
        drop(db);
        self.erase(&doomed);
        if project.available {
            let _ = fs::remove_file(Path::new(&project.path).join(MARKER));
        }
        Ok(())
    }

    // ---- Capture ----

    pub fn free_space(&self) -> u64 {
        platform::free_space(&self.data).unwrap_or(u64::MAX)
    }

    fn check_space(&self) -> Result<()> {
        let free = self.free_space();
        if free < self.options.min_free { Err(Error::LowDisk { free }) } else { Ok(()) }
    }

    fn latest(&self, project: &str) -> Result<Option<String>> {
        Ok(lock(&self.db)
            .query_row("SELECT id FROM snapshots WHERE project_id = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1", [project], |r| r.get(0))
            .optional()?)
    }

    fn manifest(&self, snapshot: &str) -> Result<Manifest> {
        Ok(lock(&self.db)
            .prepare("SELECT path, file_hash FROM snapshot_files WHERE snapshot_id = ?1")?
            .query_map([snapshot], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?)
    }

    fn latest_manifest(&self, project: &str) -> Result<Manifest> {
        self.latest(project)?.map_or(Ok(Manifest::new()), |id| self.manifest(&id))
    }

    /// Record the project's current state.
    ///
    /// An autosave with nothing new is skipped, and a file that can't be read keeps its last
    /// recorded state and is reported. A version must cover every file, so there it is an error.
    pub fn capture(&self, project_id: &str, kind: Kind, note: Option<&str>) -> Result<Outcome> {
        let _writing = lock(&self.writing);
        let project = self.project(project_id)?;
        if !project.available {
            return Err(Error::FolderMissing);
        }
        self.check_space()?;
        let root = Path::new(&project.path);
        let parent = self.latest(project_id)?;
        let previous = self.latest_manifest(project_id)?;
        let excluded: HashSet<String> = project.excluded.iter().cloned().collect();
        let scan = scan::scan(root, &project.extensions, &excluded)?;

        // Joined with `files`, so a state whose content was cleaned up is read again.
        let known: HashMap<String, (u64, i64, String)> = lock(&self.db)
            .prepare("SELECT s.path, s.size, s.mtime, s.file_hash FROM file_state s JOIN files f ON f.hash = s.file_hash WHERE project_id = ?1")?
            .query_map([project_id], |r| Ok((r.get(0)?, (r.get::<_, i64>(1)? as u64, r.get(2)?, r.get(3)?))))?
            .collect::<rusqlite::Result<_>>()?;

        let mut manifest = Manifest::new();
        let mut fresh = Vec::new();
        let mut states = Vec::new();
        let mut out = Outcome::default();
        for f in &scan.files {
            if let Some((size, mtime, hash)) = known.get(&f.path)
                && (*size, *mtime) == (f.size, f.mtime)
            {
                manifest.insert(f.path.clone(), hash.clone());
                continue;
            }
            self.check_space()?;
            match self.objects.ingest(&root.join(&f.path), &f.path) {
                Ok(got) => {
                    manifest.insert(f.path.clone(), got.hash.clone());
                    // A very recent file could change again within the clock's resolution.
                    if now_ms() - got.mtime / 1_000_000 > 3_000 {
                        states.push((f.path.clone(), got.size, got.mtime, got.hash.clone()));
                    }
                    fresh.push(got);
                }
                Err(e) if e.is_temporary() && kind == Kind::Autosave => {
                    if let Some(h) = previous.get(&f.path) {
                        manifest.insert(f.path.clone(), h.clone());
                    }
                    out.skipped.push(Skipped { path: f.path.clone(), reason: e.to_string() });
                }
                Err(e) => return Err(e),
            }
        }
        // Files in a folder we couldn't list are unknown, not deleted.
        for (path, hash) in &previous {
            if scan.unreadable.iter().any(|u| path == u || path.starts_with(&format!("{u}/"))) {
                manifest.entry(path.clone()).or_insert_with(|| hash.clone());
            }
        }

        let nothing_new = manifest == previous && (parent.is_some() || manifest.is_empty());
        let mut db = lock(&self.db);
        let tx = db.transaction()?;
        for f in &fresh {
            let added = tx.execute("INSERT OR IGNORE INTO files VALUES (?1, ?2)", params![f.hash, f.size as i64])?;
            if added == 1 {
                let mut q = tx.prepare_cached("INSERT INTO file_chunks VALUES (?1, ?2, ?3)")?;
                for (i, c) in f.chunks.iter().enumerate() {
                    q.execute(params![f.hash, i as i64, c])?;
                }
            }
        }
        for (path, size, mtime, hash) in &states {
            tx.execute("INSERT OR REPLACE INTO file_state VALUES (?1, ?2, ?3, ?4, ?5)", params![project_id, path, *size as i64, mtime, hash])?;
        }
        if kind == Kind::Version || !nothing_new {
            let id = new_id();
            // Keep order even if the computer's clock was set back.
            let last: Option<i64> = tx.query_row("SELECT MAX(created_at) FROM snapshots WHERE project_id = ?1", [project_id], |r| r.get(0))?;
            let at = now_ms().max(last.map_or(0, |t| t + 1));
            tx.execute("INSERT INTO snapshots VALUES (?1, ?2, ?3, ?4, ?5, ?6)", params![id, project_id, parent, kind.as_str(), clean_note(note), at])?;
            let mut q = tx.prepare_cached("INSERT INTO snapshot_files VALUES (?1, ?2, ?3)")?;
            for (path, hash) in &manifest {
                q.execute(params![id, path, hash])?;
            }
            out.snapshot = Some(id);
        }
        tx.commit()?;
        Ok(out)
    }

    // ---- History ----

    /// Newest first.
    pub fn snapshots(&self, project: &str) -> Result<Vec<Snapshot>> {
        let db = lock(&self.db);
        let mut files: HashMap<String, Vec<SnapshotFile>> = HashMap::new();
        let mut q = db.prepare(
            "SELECT sf.snapshot_id, sf.path, sf.file_hash, f.size FROM snapshot_files sf
             JOIN files f ON f.hash = sf.file_hash JOIN snapshots s ON s.id = sf.snapshot_id
             WHERE s.project_id = ?1 ORDER BY sf.path",
        )?;
        let mut rows = q.query([project])?;
        while let Some(r) = rows.next()? {
            files.entry(r.get(0)?).or_default().push(SnapshotFile { path: r.get(1)?, hash: r.get(2)?, size: r.get::<_, i64>(3)? as u64 });
        }
        let mut list: Vec<Snapshot> = db
            .prepare("SELECT id, kind, note, created_at FROM snapshots WHERE project_id = ?1 ORDER BY created_at, rowid")?
            .query_map([project], |r| {
                Ok(Snapshot {
                    id: r.get(0)?,
                    kind: if r.get::<_, String>(1)? == "version" { Kind::Version } else { Kind::Autosave },
                    note: r.get(2)?,
                    created_at: r.get(3)?,
                    files: vec![],
                    changes: vec![],
                    compared_with: None,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let mut last_version: Option<usize> = None;
        for i in 0..list.len() {
            list[i].files = files.remove(&list[i].id).unwrap_or_default();
            let base = if list[i].kind == Kind::Version { last_version } else { i.checked_sub(1) };
            let empty = Vec::new();
            list[i].changes = differences(base.map_or(&empty, |b| &list[b].files), &list[i].files);
            list[i].compared_with = base.map(|b| list[b].id.clone());
            if list[i].kind == Kind::Version {
                last_version = Some(i);
            }
        }
        list.reverse();
        Ok(list)
    }

    /// What a version saved now would record as changed. Compares sizes and times only.
    pub fn pending_changes(&self, project_id: &str) -> Result<Vec<FileChange>> {
        let project = self.project(project_id)?;
        if !project.available {
            return Err(Error::FolderMissing);
        }
        let last_version: Option<String> = lock(&self.db)
            .query_row("SELECT id FROM snapshots WHERE project_id = ?1 AND kind = 'version' ORDER BY created_at DESC LIMIT 1", [project_id], |r| r.get(0))
            .optional()?;
        let base = last_version.map_or(Ok(Manifest::new()), |id| self.manifest(&id))?;
        let scan = scan::scan(Path::new(&project.path), &project.extensions, &project.excluded.iter().cloned().collect())?;
        let latest = self.latest_manifest(project_id)?;
        let states: HashMap<String, (u64, i64, String)> = lock(&self.db)
            .prepare("SELECT path, size, mtime, file_hash FROM file_state WHERE project_id = ?1")?
            .query_map([project_id], |r| Ok((r.get(0)?, (r.get::<_, i64>(1)? as u64, r.get(2)?, r.get(3)?))))?
            .collect::<rusqlite::Result<_>>()?;
        let mut out = Vec::new();
        for f in &scan.files {
            let current = match states.get(&f.path) {
                Some((s, m, h)) if (*s, *m) == (f.size, f.mtime) => Some(h),
                // Saved moments ago: the latest autosave is the best answer we have.
                _ => latest.get(&f.path),
            };
            match base.get(&f.path) {
                None => out.push(FileChange { path: f.path.clone(), change: Change::Added }),
                Some(h) if current != Some(h) => out.push(FileChange { path: f.path.clone(), change: Change::Changed }),
                _ => {}
            }
        }
        let here: HashSet<&str> = scan.files.iter().map(|f| f.path.as_str()).collect();
        out.extend(base.keys().filter(|p| !here.contains(p.as_str())).map(|p| FileChange { path: p.clone(), change: Change::Removed }));
        Ok(out)
    }

    pub fn edit_note(&self, snapshot: &str, note: Option<&str>) -> Result<()> {
        let n = lock(&self.db).execute("UPDATE snapshots SET note = ?2 WHERE id = ?1", params![snapshot, clean_note(note)])?;
        if n == 0 { Err(Error::NotFound("version")) } else { Ok(()) }
    }

    pub fn promote_autosave(&self, snapshot: &str, note: Option<&str>) -> Result<()> {
        let n = lock(&self.db).execute("UPDATE snapshots SET kind = 'version', note = ?2 WHERE id = ?1", params![snapshot, clean_note(note)])?;
        if n == 0 { Err(Error::NotFound("autosave")) } else { Ok(()) }
    }

    /// How many bytes deleting this would free.
    pub fn space_freed_by(&self, snapshot: &str) -> Result<u64> {
        let mut db = lock(&self.db);
        let tx = db.transaction()?;
        let doomed = doomed_by(&tx, &[snapshot.to_string()])?;
        Ok(doomed.chunks.iter().map(|c| self.objects.stored_size(c)).sum())
    }

    pub fn delete_snapshots(&self, ids: &[String]) -> Result<u64> {
        let _writing = lock(&self.writing);
        let mut db = lock(&self.db);
        let tx = db.transaction()?;
        let doomed = doomed_by(&tx, ids)?;
        delete_rows(&tx, ids, &doomed)?;
        tx.commit()?;
        drop(db);
        // The database goes first: a crash here leaves only unused chunks, removed at next launch.
        Ok(self.erase(&doomed))
    }

    fn erase(&self, doomed: &Doomed) -> u64 {
        let mut freed = 0;
        for c in &doomed.chunks {
            freed += self.objects.stored_size(c);
            self.objects.remove(c);
        }
        if let Ok(entries) = fs::read_dir(self.data.join("scenes")) {
            for e in entries.flatten() {
                if doomed.files.iter().any(|h| e.file_name().to_string_lossy().starts_with(h.as_str())) {
                    let _ = fs::remove_file(e.path());
                }
            }
        }
        freed
    }

    /// Keep every autosave for `keep_days`, then the last of each day for `daily_days` more.
    /// Versions and the newest state always stay.
    pub fn clean_up_autosaves(&self, project: &str, now: i64, keep_days: i64, daily_days: i64) -> Result<u64> {
        let rows: Vec<(String, String, i64)> = lock(&self.db)
            .prepare("SELECT id, kind, created_at FROM snapshots WHERE project_id = ?1 ORDER BY created_at DESC, rowid DESC")?
            .query_map([project], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut days = HashSet::new();
        let mut ids = Vec::new();
        for (id, kind, at) in rows.into_iter().skip(1) {
            let age = now - at;
            if kind == "version" || age <= keep_days * DAY_MS {
                continue;
            }
            if age > (keep_days + daily_days) * DAY_MS || !days.insert(local_day(at)) {
                ids.push(id);
            }
        }
        if ids.is_empty() { Ok(0) } else { self.delete_snapshots(&ids) }
    }

    // ---- Reading and restoring ----

    fn file_in(&self, snapshot: &str, path: &str) -> Result<(String, i64, String)> {
        lock(&self.db)
            .query_row(
                "SELECT sf.file_hash, s.created_at, p.path FROM snapshot_files sf JOIN snapshots s ON s.id = sf.snapshot_id
                 JOIN projects p ON p.id = s.project_id WHERE sf.snapshot_id = ?1 AND sf.path = ?2",
                [snapshot, path],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
            .ok_or(Error::NotFound("saved file"))
    }

    fn chunks_of(&self, hash: &str) -> Result<Vec<String>> {
        let db = lock(&self.db);
        db.query_row("SELECT 1 FROM files WHERE hash = ?1", [hash], |_| Ok(())).optional()?.ok_or(Error::NotFound("saved file"))?;
        Ok(db
            .prepare_cached("SELECT chunk_hash FROM file_chunks WHERE file_hash = ?1 ORDER BY position")?
            .query_map([hash], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?)
    }

    pub fn read_file_at(&self, snapshot: &str, path: &str) -> Result<Vec<u8>> {
        let (hash, ..) = self.file_in(snapshot, path)?;
        let mut out = Vec::new();
        self.objects.rebuild(&hash, &self.chunks_of(&hash)?, &mut out)?;
        Ok(out)
    }

    /// Write a checked copy to a name `name(n)` that doesn't exist yet.
    fn write_copy(&self, hash: &str, dir: &Path, name: impl Fn(u32) -> String) -> Result<PathBuf> {
        fs::create_dir_all(dir)?;
        let tmp = dir.join(format!(".onionskin-{}.tmp", new_id()));
        let tmp_text = tmp.to_string_lossy().into_owned();
        lock(&self.db).execute("INSERT INTO pending_restores VALUES (?1)", [&tmp_text])?;
        let written = (|| -> Result<PathBuf> {
            let mut f = BufWriter::new(File::options().write(true).create_new(true).open(&tmp)?);
            self.objects.rebuild(hash, &self.chunks_of(hash)?, &mut f)?;
            f.flush()?;
            f.get_ref().sync_all()?;
            drop(f);
            // Prove what landed on disk, not just what we sent there.
            if hash_file(&tmp)? != hash {
                return Err(Error::Damaged("the restored copy didn't match the original, so it was discarded".into()));
            }
            for n in 1..1000 {
                let to = dir.join(name(n));
                if to.exists() {
                    continue;
                }
                match platform::move_no_replace(&tmp, &to) {
                    Ok(()) => return Ok(to),
                    Err(_) if to.exists() => continue,
                    Err(e) => return Err(e.into()),
                }
            }
            Err(Error::Invalid("There are too many restored copies with this name.".into()))
        })();
        if written.is_err() {
            let _ = fs::remove_file(&tmp);
        }
        lock(&self.db).execute("DELETE FROM pending_restores WHERE path = ?1", [&tmp_text])?;
        written
    }

    /// `house.3dm` comes back as `house (restored 12 Jan 14.30).3dm` beside the original.
    pub fn restore_file(&self, snapshot: &str, path: &str) -> Result<PathBuf> {
        let (hash, at, root) = self.file_in(snapshot, path)?;
        let root = Path::new(&root);
        if !root.is_dir() {
            return Err(Error::FolderMissing);
        }
        let full = root.join(path);
        let stem = full.file_stem().unwrap_or_default().to_string_lossy().into_owned();
        let ext = full.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
        let label = time_label(at);
        self.write_copy(&hash, full.parent().unwrap_or(root), |n| {
            let count = if n == 1 { String::new() } else { format!(" {n}") };
            format!("{stem} (restored {label}){count}{ext}")
        })
    }

    /// Every file of a state, in a new folder beside the project.
    pub fn restore_version(&self, snapshot: &str) -> Result<PathBuf> {
        let (at, root, name): (i64, String, String) = lock(&self.db)
            .query_row("SELECT s.created_at, p.path, p.name FROM snapshots s JOIN projects p ON p.id = s.project_id WHERE s.id = ?1", [snapshot], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?
            .ok_or(Error::NotFound("version"))?;
        let root = Path::new(&root);
        let beside = root.parent().unwrap_or(root);
        if !beside.is_dir() {
            return Err(Error::FolderMissing);
        }
        let label = time_label(at);
        let folder = (1..1000)
            .map(|n| beside.join(if n == 1 { format!("{name} (restored {label})") } else { format!("{name} (restored {label}) {n}") }))
            .find_map(|p| match fs::create_dir(&p) {
                Ok(()) => Some(Ok(p)),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => None,
                Err(e) => Some(Err(e)),
            })
            .ok_or_else(|| Error::Invalid("There are too many restored copies of this version.".into()))??;
        for (path, hash) in self.manifest(snapshot)? {
            let to = folder.join(&path);
            let file = to.file_name().unwrap_or_default().to_string_lossy().into_owned();
            self.write_copy(&hash, to.parent().unwrap_or(&folder), |_| file.clone())?;
        }
        Ok(folder)
    }

    // ---- Caches ----

    fn has_file(&self, hash: &str) -> Result<bool> {
        Ok(lock(&self.db).query_row("SELECT 1 FROM files WHERE hash = ?1", [hash], |_| Ok(())).optional()?.is_some())
    }

    pub fn get_compare(&self, old: &str, new: &str, engine: i64) -> Result<Option<String>> {
        Ok(lock(&self.db)
            .query_row("SELECT result FROM compare_cache WHERE old_hash = ?1 AND new_hash = ?2 AND engine_version = ?3", params![old, new, engine], |r| r.get(0))
            .optional()?)
    }

    pub fn put_compare(&self, old: &str, new: &str, engine: i64, result: &str) -> Result<()> {
        if !self.has_file(old)? || !self.has_file(new)? {
            return Err(Error::NotFound("saved file"));
        }
        let db = lock(&self.db);
        db.execute("DELETE FROM compare_cache WHERE engine_version < ?1", [engine])?;
        db.execute("INSERT OR REPLACE INTO compare_cache VALUES (?1, ?2, ?3, ?4)", params![old, new, engine, result])?;
        Ok(())
    }

    fn scene_path(&self, hash: &str, engine: i64) -> Result<PathBuf> {
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) || !self.has_file(hash)? {
            return Err(Error::NotFound("saved file"));
        }
        Ok(self.data.join("scenes").join(format!("{hash}-{engine}")))
    }

    /// Drawable geometry read from a file earlier, so it opens without parsing again.
    pub fn get_scene(&self, hash: &str, engine: i64) -> Result<Option<Vec<u8>>> {
        let p = self.scene_path(hash, engine)?;
        Ok(fs::read(&p).ok().filter(|b| !b.is_empty()))
    }

    pub fn put_scene(&self, hash: &str, engine: i64, bytes: &[u8]) -> Result<()> {
        let p = self.scene_path(hash, engine)?;
        if bytes.len() as u64 > SCENE_CACHE_LIMIT / 2 || self.free_space() < self.options.min_free + bytes.len() as u64 {
            return Ok(());
        }
        let tmp = self.data.join("tmp").join(new_id());
        fs::write(&tmp, bytes)?;
        fs::rename(&tmp, &p)?;
        let mut all: Vec<_> = fs::read_dir(self.data.join("scenes"))?
            .flatten()
            .filter_map(|e| e.metadata().ok().map(|m| (mtime_of(&m), m.len(), e.path())))
            .collect();
        all.sort_by_key(|a| std::cmp::Reverse(a.0));
        let mut total = 0;
        for (_, size, path) in all {
            total += size;
            if total > SCENE_CACHE_LIMIT {
                let _ = fs::remove_file(path);
            }
        }
        Ok(())
    }

    // ---- Settings and usage ----

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        Ok(lock(&self.db).query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| r.get(0)).optional()?)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        lock(&self.db).execute("INSERT OR REPLACE INTO settings VALUES (?1, ?2)", [key, value])?;
        Ok(())
    }

    /// Counts stay on this computer. The user can export them.
    pub fn count_use(&self, event: &str) -> Result<()> {
        lock(&self.db).execute(
            "INSERT INTO usage VALUES (?1, ?2, 1) ON CONFLICT (day, event) DO UPDATE SET count = count + 1",
            [&Local::now().date_naive().to_string(), event],
        )?;
        Ok(())
    }

    /// Counts by day. Holds no names, notes or paths.
    pub fn usage_summary(&self) -> Result<String> {
        let db = lock(&self.db);
        let mut out = String::from("Onionskin usage summary\nCounts only. No file names, notes or folders are included.\n\n");
        for (label, sql) in [
            ("Projects", "SELECT COUNT(*) FROM projects"),
            ("Versions kept", "SELECT COUNT(*) FROM snapshots WHERE kind = 'version'"),
            ("Autosaves kept", "SELECT COUNT(*) FROM snapshots WHERE kind = 'autosave'"),
        ] {
            let n: i64 = db.query_row(sql, [], |r| r.get(0))?;
            out.push_str(&format!("{label}: {n}\n"));
        }
        out.push_str("\nday,event,count\n");
        let mut q = db.prepare("SELECT day, event, count FROM usage ORDER BY day, event")?;
        let mut rows = q.query([])?;
        while let Some(r) = rows.next()? {
            out.push_str(&format!("{},{},{}\n", r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?));
        }
        Ok(out)
    }

    pub fn storage_use(&self) -> Result<StorageUse> {
        let mut stored = 0;
        self.objects.each(|_, size| stored += size)?;
        let as_copies: i64 =
            lock(&self.db).query_row("SELECT COALESCE(SUM(f.size), 0) FROM snapshot_files s JOIN files f ON f.hash = s.file_hash", [], |r| r.get(0))?;
        Ok(StorageUse { stored, as_copies: as_copies as u64, free: self.free_space() })
    }
}

// ---- Deleting ----

struct Doomed {
    files: Vec<String>,
    chunks: Vec<String>,
}

/// Files, then chunks, that only these snapshots use.
fn doomed_by(tx: &Transaction, ids: &[String]) -> Result<Doomed> {
    tx.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS gone_snapshots (id TEXT PRIMARY KEY); DELETE FROM gone_snapshots;
         CREATE TEMP TABLE IF NOT EXISTS gone_files (hash TEXT PRIMARY KEY); DELETE FROM gone_files;",
    )?;
    for id in ids {
        tx.execute("INSERT OR IGNORE INTO gone_snapshots VALUES (?1)", [id])?;
    }
    tx.execute(
        "INSERT INTO gone_files SELECT DISTINCT a.file_hash FROM snapshot_files a
         WHERE a.snapshot_id IN (SELECT id FROM gone_snapshots) AND NOT EXISTS
         (SELECT 1 FROM snapshot_files b WHERE b.file_hash = a.file_hash AND b.snapshot_id NOT IN (SELECT id FROM gone_snapshots))",
        [],
    )?;
    let files = tx.prepare("SELECT hash FROM gone_files")?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?;
    let chunks = tx
        .prepare(
            "SELECT DISTINCT a.chunk_hash FROM file_chunks a WHERE a.file_hash IN (SELECT hash FROM gone_files) AND NOT EXISTS
             (SELECT 1 FROM file_chunks b WHERE b.chunk_hash = a.chunk_hash AND b.file_hash NOT IN (SELECT hash FROM gone_files))",
        )?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(Doomed { files, chunks })
}

fn delete_rows(tx: &Transaction, ids: &[String], doomed: &Doomed) -> Result<()> {
    for id in ids {
        tx.execute("UPDATE snapshots SET parent_id = (SELECT parent_id FROM snapshots WHERE id = ?1) WHERE parent_id = ?1", [id])?;
        tx.execute("DELETE FROM snapshot_files WHERE snapshot_id = ?1", [id])?;
        tx.execute("DELETE FROM snapshots WHERE id = ?1", [id])?;
    }
    for h in &doomed.files {
        tx.execute("DELETE FROM file_chunks WHERE file_hash = ?1", [h])?;
        tx.execute("DELETE FROM file_state WHERE file_hash = ?1", [h])?;
        tx.execute("DELETE FROM compare_cache WHERE old_hash = ?1 OR new_hash = ?1", [h])?;
        tx.execute("DELETE FROM files WHERE hash = ?1", [h])?;
    }
    Ok(())
}

// ---- Small helpers ----

fn differences(old: &[SnapshotFile], new: &[SnapshotFile]) -> Vec<FileChange> {
    let before: HashMap<&str, &str> = old.iter().map(|f| (f.path.as_str(), f.hash.as_str())).collect();
    let after: HashSet<&str> = new.iter().map(|f| f.path.as_str()).collect();
    let mut out = Vec::new();
    for f in new {
        match before.get(f.path.as_str()) {
            None => out.push(FileChange { path: f.path.clone(), change: Change::Added }),
            Some(h) if *h != f.hash => out.push(FileChange { path: f.path.clone(), change: Change::Changed }),
            _ => {}
        }
    }
    out.extend(old.iter().filter(|f| !after.contains(f.path.as_str())).map(|f| FileChange { path: f.path.clone(), change: Change::Removed }));
    out
}

fn clean_note(note: Option<&str>) -> Option<&str> {
    note.map(str::trim).filter(|n| !n.is_empty())
}

pub fn clean_extensions(list: &[String]) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for e in list {
        let e = e.trim().trim_start_matches('.').to_lowercase();
        if e.is_empty() || e.len() > 12 || !e.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(Error::Invalid(format!("\"{e}\" isn't a file extension. Use letters and numbers, such as 3dm.")));
        }
        if !out.contains(&e) {
            out.push(e);
        }
    }
    if out.is_empty() { Err(Error::Invalid("Track at least one file type.".into())) } else { Ok(out) }
}

fn read_marker(root: &Path) -> Option<String> {
    let text = fs::read_to_string(root.join(MARKER)).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    v["project"].as_str().map(Into::into)
}

fn write_marker(root: &Path, id: &str) -> Result<()> {
    if read_marker(root).as_deref() == Some(id) {
        return Ok(());
    }
    let text = serde_json::json!({ "about": "Onionskin uses this file to recognize the project if the folder moves.", "project": id });
    fs::write(root.join(MARKER), format!("{text:#}\n"))?;
    Ok(())
}
