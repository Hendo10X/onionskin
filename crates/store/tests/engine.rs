use onionskin_store::*;
use std::{fs, path::PathBuf, time::Duration};

const DAY: i64 = 86_400_000;

struct Bench {
    root: PathBuf,
    store: Store,
    id: String,
    /// Last, so it goes after the store has closed its files. Windows won't delete open ones.
    dir: TempDir,
}

struct TempDir(PathBuf);
impl std::ops::Deref for TempDir {
    type Target = PathBuf;
    fn deref(&self) -> &PathBuf {
        &self.0
    }
}

impl Bench {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("onionskin-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let root = dir.join("house");
        fs::create_dir_all(root.join("site")).unwrap();
        fs::write(root.join("house.3dm"), noise(1, 3_000_000)).unwrap();
        fs::write(root.join("site/plot.skp"), noise(2, 50_000)).unwrap();
        let store = Store::open(&dir.join("data"), Options { min_free: 0, ..Default::default() }).unwrap();
        let exts: Vec<String> = DEFAULT_EXTENSIONS.map(Into::into).to_vec();
        let id = store.add_project(&root, &exts, &[]).unwrap().id;
        store.capture(&id, Kind::Version, Some("Starting point")).unwrap();
        Bench { root, store, id, dir: TempDir(dir) }
    }
    fn save(&self, path: &str, seed: u64) {
        fs::write(self.root.join(path), noise(seed, 80_000)).unwrap();
    }
    fn auto(&self) -> Option<String> {
        self.store.capture(&self.id, Kind::Autosave, None).unwrap().snapshot
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn noise(seed: u64, len: usize) -> Vec<u8> {
    let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            x as u8
        })
        .collect()
}

#[test]
fn identical_saves_make_one_autosave() {
    let b = Bench::new("same");
    b.save("house.3dm", 9);
    assert!(b.auto().is_some());
    std::thread::sleep(Duration::from_millis(20));
    b.save("house.3dm", 9);
    assert!(b.auto().is_none());
    assert!(b.auto().is_none());
    // A named version is always kept, even with nothing new.
    assert!(b.store.capture(&b.id, Kind::Version, None).unwrap().snapshot.is_some());
}

#[test]
fn restores_are_exact_and_never_overwrite() {
    let b = Bench::new("restore");
    let original = fs::read(b.root.join("house.3dm")).unwrap();
    let first = b.store.snapshots(&b.id).unwrap()[0].id.clone();
    b.save("house.3dm", 5);
    let one = b.store.restore_file(&first, "house.3dm").unwrap();
    let two = b.store.restore_file(&first, "house.3dm").unwrap();
    assert_ne!(one, two);
    assert!(two.to_string_lossy().ends_with(") 2.3dm"), "{two:?}");
    assert_eq!(fs::read(&one).unwrap(), original);
    assert_eq!(fs::read(&two).unwrap(), original);
    assert_eq!(fs::read(b.root.join("house.3dm")).unwrap(), noise(5, 80_000), "the current file was touched");

    let folder = b.store.restore_version(&first).unwrap();
    assert_eq!(fs::read(folder.join("house.3dm")).unwrap(), original);
    assert_eq!(fs::read(folder.join("site/plot.skp")).unwrap(), noise(2, 50_000));
    assert_ne!(b.store.restore_version(&first).unwrap(), folder);
}

#[test]
fn a_small_edit_shares_most_chunks() {
    let b = Bench::new("share");
    let before = b.store.storage_use().unwrap().stored;
    let mut body = fs::read(b.root.join("house.3dm")).unwrap();
    body.splice(100..100, noise(7, 500));
    fs::write(b.root.join("house.3dm"), body).unwrap();
    b.auto().unwrap();
    let grown = b.store.storage_use().unwrap().stored - before;
    assert!(grown < 2_200_000, "stored {grown} more bytes for a 500 byte edit");
}

#[test]
fn backups_and_lock_files_stay_out() {
    let b = Bench::new("noise");
    for n in ["house.3dmbak", "plot.skb", "x.blend1", "house.3dm.rhl", "~$a.3dm", "house.0003.rvt", ".hidden.3dm", "a_RhinoAutosave.3dm"] {
        fs::write(b.root.join(n), "x").unwrap();
    }
    assert!(b.auto().is_none());
    fs::write(b.root.join("tower.rvt"), "x").unwrap();
    assert!(b.auto().is_some());
}

#[test]
fn a_locked_file_keeps_its_last_state() {
    use std::os::windows::fs::OpenOptionsExt;
    let b = Bench::new("locked");
    b.save("house.3dm", 3);
    b.save("site/plot.skp", 4);
    let held = fs::File::options().read(true).share_mode(0).open(b.root.join("house.3dm")).unwrap();
    let out = b.store.capture(&b.id, Kind::Autosave, None).unwrap();
    assert_eq!(out.skipped.len(), 1);
    let s = &b.store.snapshots(&b.id).unwrap()[0];
    assert_eq!(s.files.len(), 2, "a locked file must not look deleted");
    assert_eq!(s.changes.len(), 1);
    assert_eq!(b.store.capture(&b.id, Kind::Version, None).unwrap_err().code(), "locked");
    drop(held);
    assert!(b.auto().is_some());
}

#[test]
fn a_moved_folder_keeps_its_history() {
    let b = Bench::new("moved");
    let to = b.dir.join("house renamed");
    fs::rename(&b.root, &to).unwrap();
    assert!(!b.store.project(&b.id).unwrap().available);
    assert_eq!(b.store.capture(&b.id, Kind::Autosave, None).unwrap_err().code(), "folder_missing");
    // An unrelated folder in the old place isn't mistaken for the project.
    fs::create_dir(&b.root).unwrap();
    assert!(!b.store.project(&b.id).unwrap().available);
    assert!(b.store.relocate_project(&b.id, &b.root).is_err());
    assert!(b.store.relocate_project(&b.id, &to).unwrap().available);
    assert_eq!(b.store.snapshots(&b.id).unwrap().len(), 1);
}

#[test]
fn removing_a_project_never_touches_models() {
    let b = Bench::new("remove");
    b.store.remove_project(&b.id, false).unwrap();
    assert!(b.store.projects().unwrap().is_empty());
    let back = b.store.add_project(&b.root, &["3dm".into()], &[]).unwrap();
    assert_eq!(back.id, b.id, "kept history is picked up again");
    assert_eq!(b.store.snapshots(&b.id).unwrap().len(), 1);
    b.store.remove_project(&b.id, true).unwrap();
    assert_eq!(b.store.storage_use().unwrap().stored, 0);
    assert!(b.root.join("house.3dm").is_file() && b.root.join("site/plot.skp").is_file());
}

#[test]
fn deleting_frees_what_it_said_it_would() {
    let b = Bench::new("delete");
    b.save("house.3dm", 8);
    let id = b.auto().unwrap();
    let before = b.store.storage_use().unwrap().stored;
    let says = b.store.space_freed_by(&id).unwrap();
    assert!(says > 0);
    assert_eq!(b.store.delete_snapshots(&[id]).unwrap(), says);
    assert_eq!(b.store.storage_use().unwrap().stored, before - says);
    // The file on disk hasn't changed since, but its content must be captured again.
    let again = b.auto().unwrap();
    assert_eq!(b.store.read_file_at(&again, "house.3dm").unwrap(), noise(8, 80_000));
}

#[test]
fn clean_up_keeps_versions_and_one_autosave_a_day() {
    let b = Bench::new("clean");
    let now = now_ms();
    let db = rusqlite::Connection::open(b.dir.join("data/history.db")).unwrap();
    let mut n = 0;
    // Two autosaves a day for 60 days, set in the past.
    for day in (0..60).rev() {
        for part in [2, 1] {
            n += 1;
            b.save("house.3dm", 100 + n);
            let id = b.auto().unwrap();
            let noon = chrono::Local::now().date_naive().and_hms_opt(12, 0, 0).unwrap().and_local_timezone(chrono::Local).unwrap().timestamp_millis();
            db.execute("UPDATE snapshots SET created_at = ?1 WHERE id = ?2", (noon.min(now) - day * DAY - part * 60_000, &id)).unwrap();
        }
    }
    db.execute("UPDATE snapshots SET created_at = ?1 WHERE kind = 'version'", [now - 90 * DAY]).unwrap();
    b.store.clean_up_autosaves(&b.id, now, 7, 30).unwrap();
    let left = b.store.snapshots(&b.id).unwrap();
    assert_eq!(left.iter().filter(|s| s.kind == Kind::Version).count(), 1);
    let recent = left.iter().filter(|s| s.kind == Kind::Autosave && now - s.created_at <= 7 * DAY).count();
    let older = left.iter().filter(|s| s.kind == Kind::Autosave && now - s.created_at > 7 * DAY).count();
    assert!((14..=16).contains(&recent), "{recent}");
    assert!((29..=31).contains(&older), "{older}");
    for s in &left {
        b.store.read_file_at(&s.id, "house.3dm").unwrap();
    }
}

#[test]
fn versions_count_changes_since_the_last_version() {
    let b = Bench::new("changes");
    b.save("house.3dm", 21);
    b.auto().unwrap();
    assert_eq!(b.store.pending_changes(&b.id).unwrap().len(), 1);
    b.store.capture(&b.id, Kind::Version, Some("  Moved stair  ")).unwrap();
    let s = &b.store.snapshots(&b.id).unwrap()[0];
    assert_eq!(s.note.as_deref(), Some("Moved stair"));
    assert_eq!(s.changes.len(), 1);
}

#[test]
fn low_disk_pauses_capture() {
    let b = Bench::new("disk");
    let s = Store::open(&b.dir.join("data2"), Options { min_free: u64::MAX, ..Default::default() }).unwrap();
    let other = b.dir.join("other");
    fs::create_dir(&other).unwrap();
    let id = s.add_project(&other, &["3dm".into()], &[]).unwrap().id;
    assert_eq!(s.capture(&id, Kind::Autosave, None).unwrap_err().code(), "low_disk");
}

#[test]
fn damage_is_reported_not_restored() {
    let b = Bench::new("damage");
    let id = b.store.snapshots(&b.id).unwrap()[0].id.clone();
    for d in fs::read_dir(b.dir.join("data/objects")).unwrap().flatten() {
        for f in fs::read_dir(d.path()).unwrap().flatten() {
            let mut x = fs::read(f.path()).unwrap();
            let mid = x.len() / 2;
            x[mid] ^= 0xFF;
            fs::write(f.path(), x).unwrap();
        }
    }
    assert_eq!(b.store.restore_file(&id, "house.3dm").unwrap_err().code(), "damaged");
    let left: Vec<_> = fs::read_dir(&b.root).unwrap().flatten().map(|e| e.file_name()).collect();
    assert_eq!(left.len(), 3, "a failed restore left something behind: {left:?}");

    fs::write(b.dir.join("bad.db"), "x").unwrap();
    let bad = b.dir.join("data3");
    fs::create_dir(&bad).unwrap();
    fs::write(bad.join("history.db"), noise(1, 9000)).unwrap();
    assert_eq!(Store::open(&bad, Options::default()).err().unwrap().code(), "damaged");
}

/// Target: under 5 seconds for 100 MB.
#[test]
fn captures_100_mb_quickly() {
    let b = Bench::new("speed");
    fs::write(b.root.join("big.3dm"), noise(77, 100_000_000)).unwrap();
    let t = std::time::Instant::now();
    b.auto().unwrap();
    let took = t.elapsed();
    println!("100 MB captured in {took:?}");
    assert!(took < Duration::from_secs(5), "{took:?}");
}
