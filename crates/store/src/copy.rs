//! A second copy of the history on another drive, and getting everything back from one.
//!
//! Layout: `<chosen folder>/Onionskin second copy/<id>/` holds `copy.json`, `objects/` and
//! `history.db`. The database goes last and is swapped in whole, so an interrupted copy leaves the
//! one before it usable. `history-<time>.db` is the list from just before something was deleted.
use crate::{
    MARKER, Options, Store, lock, new_id, now_ms,
    error::{Error, Result},
    objects::{Objects, unpack},
    platform, write_marker,
};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
};

pub const COPY_FOLDER: &str = "Onionskin second copy";
const ABOUT: &str = "copy.json";
const LIST: &str = "history.db";
const PREVIOUS: &str = "history-previous.db";
const KEEP_DELETED: i64 = 30 * crate::DAY_MS;
/// Free space to leave on whichever drive is written to.
pub const ROOM: u64 = 50_000_000;

#[derive(Serialize, Deserialize)]
struct About {
    about: String,
    computer: String,
    /// Whoever wrote here last. After a recovery the new PC takes the copy over, and the old one must stop.
    owner: String,
}

pub struct Target<'a> {
    /// The folder the user chose.
    pub folder: &'a Path,
    pub id: &'a str,
    pub owner: &'a str,
    pub computer: &'a str,
    /// A copy was finished here before. If it's gone, this is the wrong drive, not a fresh start.
    pub started: bool,
    /// Free space to leave there, normally `ROOM`.
    pub room: u64,
    /// Read every piece already there too, and replace any that have gone bad since.
    pub check: bool,
}

impl Target<'_> {
    fn dir(&self) -> PathBuf {
        self.folder.join(COPY_FOLDER).join(self.id)
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundProject {
    pub name: String,
    pub last_saved_at: Option<i64>,
    pub states: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundState {
    pub file: String,
    /// The newest save it holds.
    pub at: i64,
    /// Kept because something was deleted after it.
    pub before_deleting: bool,
    pub projects: Vec<FoundProject>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundCopy {
    pub path: PathBuf,
    pub computer: String,
    pub states: Vec<FoundState>,
}

/// A file whose newest state was damaged in the copy.
#[derive(Clone, Debug)]
pub struct Older {
    pub project: String,
    pub path: String,
    /// The newest undamaged state, if there is one.
    pub hash: Option<String>,
}

fn open_list(path: &Path) -> Result<Connection> {
    let damaged = |_| Error::Damaged("the list of versions in the second copy can't be read".into());
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX).map_err(damaged)?;
    let check: String = db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0)).map_err(damaged)?;
    if check != "ok" {
        return Err(Error::Damaged("the list of versions in the second copy failed its self-check".into()));
    }
    Ok(db)
}

fn column<T: FromIterator<String>>(db: &Connection, sql: &str) -> Result<T> {
    Ok(db.prepare(sql)?.query_map([], |r| r.get(0))?.collect::<rusqlite::Result<_>>()?)
}

const CHUNKS: &str = "SELECT DISTINCT chunk_hash FROM file_chunks";
const STATES: &str = "SELECT id FROM snapshots";

/// Write beside the target, flush, read back, then swap in whole.
fn place(tmp_dir: &Path, to: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = tmp_dir.join(new_id());
    let done = (|| {
        let mut f = File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        drop(f);
        if fs::read(&tmp)? != bytes {
            return Err(io::Error::other("what was written there didn't read back the same"));
        }
        fs::create_dir_all(to.parent().unwrap())?;
        fs::rename(&tmp, to)
    })();
    if done.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    done
}

/// The time in `history-<time>.db`.
fn archive_time(name: &str) -> Option<i64> {
    name.strip_prefix("history-")?.strip_suffix(".db")?.parse().ok()
}

fn archives(dir: &Path) -> io::Result<Vec<(i64, PathBuf)>> {
    Ok(fs::read_dir(dir)?.flatten().filter_map(|e| Some((archive_time(&e.file_name().to_string_lossy())?, e.path()))).collect())
}

fn is_copy(dir: &Path) -> Option<About> {
    serde_json::from_str(&fs::read_to_string(dir.join(ABOUT)).ok()?).ok()
}

/// Could one broken drive take both folders? `None` when Windows can't say, as for network folders.
pub fn same_drive(a: &Path, b: &Path) -> Option<bool> {
    Some(platform::drive_number(a)? == platform::drive_number(b)?)
}

impl Store {
    /// Bring the second copy up to date. Recording carries on meanwhile. `progress(done, total)` in
    /// bytes returns false to stop. Returns the time of the newest save that is now covered.
    pub fn copy_to(&self, t: &Target, progress: &mut dyn FnMut(u64, u64) -> bool) -> Result<i64> {
        let mut last = Error::Stopped;
        for _ in 0..3 {
            match self.copy_once(t, progress) {
                // Something was deleted meanwhile. Start from the new list.
                Err(e @ Error::Changing(_)) => last = e,
                Err(Error::Io(e)) if !t.folder.is_dir() => {
                    let _ = e;
                    return Err(Error::CopyMissing);
                }
                Err(Error::Io(e)) if matches!(e.raw_os_error(), Some(39 | 112)) => return Err(Error::CopyFull { need: ROOM }),
                other => return other,
            }
        }
        Err(last)
    }

    fn copy_once(&self, t: &Target, progress: &mut dyn FnMut(u64, u64) -> bool) -> Result<i64> {
        if !t.folder.is_dir() {
            return Err(Error::CopyMissing);
        }
        let dir = t.dir();
        match is_copy(&dir) {
            Some(a) if a.owner != t.owner => return Err(Error::CopyTaken),
            None if t.started => return Err(Error::CopyMissing),
            _ => {}
        }

        // A consistent list, taken while nothing else uses the database.
        let list = Scratch(self.data.join("tmp").join(format!("{}.db", new_id())));
        {
            let db = lock(&self.db);
            let damaged = |_| Error::Damaged("the history database can't be read".into());
            let check: String = db.query_row("PRAGMA quick_check(1)", [], |r| r.get(0)).map_err(damaged)?;
            if check != "ok" {
                return Err(Error::Damaged("the history database failed its self-check".into()));
            }
            db.execute("VACUUM INTO ?1", [list.0.to_string_lossy()])?;
        }
        let (needed, states, covered): (Vec<String>, HashSet<String>, i64) = {
            let db = Connection::open(&list.0)?;
            // Caches, and choices that only make sense on this PC.
            db.execute_batch(
                "DELETE FROM compare_cache; DELETE FROM file_state; DELETE FROM pending_restores;
                 DELETE FROM settings WHERE key = 'second_copy'; VACUUM; PRAGMA journal_mode = DELETE;",
            )?;
            (column(&db, CHUNKS)?, column(&db, STATES)?, db.query_row("SELECT COALESCE(MAX(created_at), 0) FROM snapshots", [], |r| r.get(0))?)
        };

        let there = Objects::new(&dir, self.options.chunks)?;
        there.clear_tmp()?;
        if is_copy(&dir).is_none() {
            let about = About {
                about: "Onionskin's second copy of a history. To get it back, choose \"Recover from a second copy\" in Onionskin.".into(),
                computer: t.computer.into(),
                owner: t.owner.into(),
            };
            place(&dir.join("tmp"), &dir.join(ABOUT), format!("{:#}\n", serde_json::to_value(about).unwrap()).as_bytes())?;
        }
        let mut have = HashMap::new();
        there.each(|h, size| {
            have.insert(h.to_string(), size);
        })?;
        if t.check {
            for h in &needed {
                if !progress(0, 0) {
                    return Err(Error::Stopped);
                }
                if have.contains_key(h) && !fs::read(there.path(h)).is_ok_and(|raw| unpack(&raw, h, self.options.chunks.max).is_ok()) {
                    have.remove(h);
                }
            }
        }
        let missing: Vec<(&String, u64)> =
            needed.iter().map(|h| (h, self.objects.stored_size(h))).filter(|(h, size)| *size == 0 || have.get(*h) != Some(size)).collect();
        let total: u64 = missing.iter().map(|m| m.1).sum();
        let need = total + fs::metadata(&list.0)?.len() * 3 + t.room;
        let free = platform::free_space(&dir).unwrap_or(u64::MAX);
        if free < need {
            return Err(Error::CopyFull { need: need - free });
        }
        let mut done = 0;
        for (hash, size) in missing {
            if !progress(done, total) {
                return Err(Error::Stopped);
            }
            let raw = match fs::read(self.objects.path(hash)) {
                Ok(raw) => raw,
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    let wanted = lock(&self.db).query_row("SELECT 1 FROM file_chunks WHERE chunk_hash = ?1", [hash], |_| Ok(())).optional()?.is_some();
                    return Err(if wanted { Error::Damaged("a stored piece of a file is missing".into()) } else { Error::Changing("The history".into()) });
                }
                Err(e) => return Err(e.into()),
            };
            // Never pass damage on.
            unpack(&raw, hash, self.options.chunks.max)?;
            place(&dir.join("tmp"), &there.path(hash), &raw)?;
            done += size;
        }
        if !progress(total, total) {
            return Err(Error::Stopped);
        }

        let current = dir.join(LIST);
        if current.exists()
            && let Ok(old) = open_list(&current).and_then(|db| column::<HashSet<String>>(&db, STATES))
        {
            let bytes = fs::read(&current)?;
            if !old.is_subset(&states) {
                place(&dir.join("tmp"), &dir.join(format!("history-{}.db", now_ms())), &bytes)?;
            }
            place(&dir.join("tmp"), &dir.join(PREVIOUS), &bytes)?;
        }
        place(&dir.join("tmp"), &current, &fs::read(&list.0)?)?;

        // Tidying can wait until next time if anything goes wrong.
        let _ = tidy(&dir, &there, needed.into_iter().collect(), now_ms());
        Ok(covered)
    }

    /// The first save after `at`, which is one that a copy covering `at` lacks.
    pub fn first_save_after(&self, at: i64) -> Result<Option<i64>> {
        Ok(lock(&self.db).query_row("SELECT MIN(created_at) FROM snapshots WHERE created_at > ?1", [at], |r| r.get(0))?)
    }

    /// Put a project's newest files in a new folder inside `parent`, and carry on recording there.
    pub fn put_back(&self, project: &str, parent: &Path, older: &[Older]) -> Result<PathBuf> {
        let p = self.project(project)?;
        let clean: String = p.name.chars().filter(|c| !r#"<>:"/\|?*"#.contains(*c)).collect();
        let name = if clean.trim().is_empty() { "Project" } else { clean.trim() };
        let folder = (1..1000)
            .map(|n| parent.join(if n == 1 { name.to_string() } else { format!("{name} {n}") }))
            .find_map(|f| match fs::create_dir(&f) {
                Ok(()) => Some(Ok(f)),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => None,
                Err(e) => Some(Err(e)),
            })
            .ok_or_else(|| Error::Invalid("There are too many folders with this name.".into()))??;
        let mut files = self.latest_manifest(project)?;
        files.extend(older.iter().filter(|o| o.project == project).filter_map(|o| Some((o.path.clone(), o.hash.clone()?))));
        for (path, hash) in files {
            let to = folder.join(&path);
            let file = to.file_name().unwrap_or_default().to_string_lossy().into_owned();
            self.write_copy(&hash, to.parent().unwrap_or(&folder), |_| file.clone())?;
        }
        debug_assert!(!folder.join(MARKER).exists());
        write_marker(&folder, project)?;
        lock(&self.db).execute("UPDATE projects SET path = ?2 WHERE id = ?1", params![project, folder.to_string_lossy()])?;
        Ok(folder)
    }

    /// Start a new history folder from a copy. Every piece is checked. What is damaged is left out and
    /// listed, and the rest still comes back. Nothing appears at `data` until all of it is there.
    pub fn recover_from(copy: &Path, state: &str, data: &Path, options: Options, progress: &mut dyn FnMut(u64, u64) -> bool) -> Result<(Store, Vec<Older>)> {
        if is_copy(copy).is_none() || !(state == LIST || state == PREVIOUS || archive_time(state).is_some()) {
            return Err(Error::Invalid("That isn't one of Onionskin's second copies.".into()));
        }
        let from = Objects::at(copy, options.chunks);
        let needed: Vec<String> = column(&open_list(&copy.join(state))?, CHUNKS)?;
        let building = data.with_extension("unfinished");
        let _ = fs::remove_dir_all(&building);
        let unfinished = ScratchDir(building.clone());
        let to = Objects::new(&building, options.chunks)?;
        let total: u64 = needed.iter().map(|h| from.stored_size(h)).sum();
        let (need, free) = (total + options.min_free + ROOM, platform::free_space(&building).unwrap_or(u64::MAX));
        if free < need {
            return Err(Error::Invalid(format!("This PC needs {:.1} GB more free space to recover this history.", (need - free) as f64 / 1e9)));
        }
        let (mut done, mut bad) = (0, HashSet::new());
        for hash in &needed {
            if !progress(done, total) {
                return Err(Error::Stopped);
            }
            match fs::read(from.path(hash)) {
                Ok(raw) if unpack(&raw, hash, options.chunks.max).is_ok() => {
                    done += raw.len() as u64;
                    place(&building.join("tmp"), &to.path(hash), &raw)?;
                }
                // A missing drive isn't damage.
                Err(_) if is_copy(copy).is_none() => return Err(Error::CopyMissing),
                _ => drop(bad.insert(hash.as_str())),
            }
        }
        place(&building.join("tmp"), &building.join(LIST), &fs::read(copy.join(state))?)?;
        let older = leave_out(&building.join(LIST), &bad)?;
        progress(total, total);
        if data.exists() {
            return Err(Error::Invalid("There is already a history there.".into()));
        }
        fs::rename(&building, data)?;
        std::mem::forget(unfinished);
        Ok((Store::open(data, options)?, older))
    }

    /// From now on the copy belongs to `owner`.
    pub fn take_over_copy(copy: &Path, owner: &str, computer: &str) -> Result<()> {
        let mut about = is_copy(copy).ok_or(Error::CopyMissing)?;
        about.owner = owner.into();
        about.computer = computer.into();
        place(&copy.join("tmp"), &copy.join(ABOUT), format!("{:#}\n", serde_json::to_value(about).unwrap()).as_bytes())?;
        Ok(())
    }
}

/// Forget file states that can't be rebuilt, noting what the newest state of each project lost.
fn leave_out(list: &Path, bad: &HashSet<&str>) -> Result<Vec<Older>> {
    let mut older = Vec::new();
    if bad.is_empty() {
        return Ok(older);
    }
    let mut db = Connection::open(list)?;
    let tx = db.transaction()?;
    tx.execute_batch("CREATE TEMP TABLE bad (hash TEXT PRIMARY KEY); CREATE TEMP TABLE lost (hash TEXT PRIMARY KEY);")?;
    for h in bad {
        tx.execute("INSERT INTO bad VALUES (?1)", [h])?;
    }
    tx.execute("INSERT INTO lost SELECT DISTINCT file_hash FROM file_chunks WHERE chunk_hash IN (SELECT hash FROM bad)", [])?;
    {
        let mut q = tx.prepare(
            "SELECT s.project_id, f.path,
                (SELECT f2.file_hash FROM snapshot_files f2 JOIN snapshots s2 ON s2.id = f2.snapshot_id
                 WHERE s2.project_id = s.project_id AND f2.path = f.path AND f2.file_hash NOT IN (SELECT hash FROM lost)
                 ORDER BY s2.created_at DESC LIMIT 1)
             FROM snapshots s JOIN snapshot_files f ON f.snapshot_id = s.id
             WHERE f.file_hash IN (SELECT hash FROM lost)
               AND s.created_at = (SELECT MAX(created_at) FROM snapshots x WHERE x.project_id = s.project_id)",
        )?;
        for row in q.query_map([], |r| Ok(Older { project: r.get(0)?, path: r.get(1)?, hash: r.get(2)? }))? {
            older.push(row?);
        }
    }
    tx.execute_batch(
        "DELETE FROM snapshot_files WHERE file_hash IN (SELECT hash FROM lost);
         DELETE FROM file_chunks WHERE file_hash IN (SELECT hash FROM lost);
         DELETE FROM files WHERE hash IN (SELECT hash FROM lost);",
    )?;
    tx.commit()?;
    Ok(older)
}

/// Drop lists kept longer than promised, then pieces no list mentions.
fn tidy(dir: &Path, there: &Objects, mut keep: HashSet<String>, now: i64) -> Result<()> {
    let mut lists = vec![dir.join(PREVIOUS)];
    for (at, path) in archives(dir)? {
        if now - at > KEEP_DELETED { fs::remove_file(path)? } else { lists.push(path) }
    }
    for list in lists.iter().filter(|l| l.exists()) {
        // If one can't be read, there's no telling what it needs, so remove nothing.
        keep.extend(column::<Vec<String>>(&open_list(list)?, CHUNKS)?);
    }
    let mut spare = Vec::new();
    there.each(|h, _| if !keep.contains(h) { spare.push(h.to_string()) })?;
    for h in spare.iter().filter(|h| h.len() == 64) {
        there.remove(h);
    }
    Ok(())
}

fn describe(path: &Path, before_deleting: bool) -> Result<FoundState> {
    let db = open_list(path)?;
    let projects = db
        .prepare(
            "SELECT p.name, MAX(s.created_at), COUNT(s.id) FROM projects p JOIN project_options o ON o.project_id = p.id
             LEFT JOIN snapshots s ON s.project_id = p.id WHERE o.archived = 0 GROUP BY p.id ORDER BY p.name COLLATE NOCASE",
        )?
        .query_map([], |r| Ok(FoundProject { name: r.get(0)?, last_saved_at: r.get(1)?, states: r.get(2)? }))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let at = db.query_row("SELECT COALESCE(MAX(created_at), 0) FROM snapshots", [], |r| r.get(0))?;
    Ok(FoundState { file: path.file_name().unwrap_or_default().to_string_lossy().into_owned(), at, before_deleting, projects })
}

/// Second copies in a folder the user chose, whichever level of it they picked. Newest first.
pub fn find_copies(folder: &Path) -> Vec<FoundCopy> {
    let inside = |d: &Path| -> Vec<PathBuf> { fs::read_dir(d).map(|l| l.flatten().map(|e| e.path()).collect()).unwrap_or_default() };
    let mut dirs = vec![folder.to_path_buf()];
    dirs.extend(inside(&folder.join(COPY_FOLDER)));
    dirs.extend(inside(folder));
    let mut out: Vec<FoundCopy> = Vec::new();
    for dir in dirs {
        let Some(about) = is_copy(&dir) else { continue };
        let mut states: Vec<FoundState> = describe(&dir.join(LIST), false).or_else(|_| describe(&dir.join(PREVIOUS), false)).into_iter().collect();
        let mut kept = archives(&dir).unwrap_or_default();
        kept.sort_by_key(|a| std::cmp::Reverse(a.0));
        states.extend(kept.iter().filter_map(|(_, p)| describe(p, true).ok()));
        if !states.is_empty() {
            out.push(FoundCopy { path: dir, computer: about.computer, states });
        }
    }
    out.sort_by_key(|c| std::cmp::Reverse(c.states[0].at));
    out
}

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
struct ScratchDir(PathBuf);
impl Drop for ScratchDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
