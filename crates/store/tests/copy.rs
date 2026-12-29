//! The second copy: kept up to date, never spoiled, and enough to get everything back.
use onionskin_store::{copy::*, *};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

struct TempDir(PathBuf);
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn options() -> Options {
    Options { chunks: ChunkSizes { min: 1 << 10, avg: 4 << 10, max: 16 << 10 }, min_free: 0 }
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

struct Bench {
    store: Store,
    id: String,
    root: PathBuf,
    usb: PathBuf,
    dir: TempDir,
}

impl Bench {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("onionskin-copy-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let (root, usb) = (dir.join("House"), dir.join("usb"));
        fs::create_dir_all(root.join("site")).unwrap();
        fs::create_dir_all(&usb).unwrap();
        fs::write(root.join("house.3dm"), noise(1, 200_000)).unwrap();
        fs::write(root.join("site/plan.dwg"), noise(2, 90_000)).unwrap();
        let store = Store::open(&dir.join("data"), options()).unwrap();
        let id = store.add_project(&root, &["3dm".into(), "dwg".into()], &[]).unwrap().id;
        store.capture(&id, Kind::Version, Some("Starting point")).unwrap();
        Bench { store, id, root, usb, dir: TempDir(dir) }
    }
    fn copy_as(&self, owner: &str, started: bool) -> Result<i64> {
        self.store.copy_to(&Target { folder: &self.usb, id: "pc", owner, computer: "Old PC", started, room: ROOM, check: false }, &mut |_, _| true)
    }
    fn copy(&self) -> i64 {
        self.copy_as("me", false).unwrap()
    }
    fn at(&self) -> PathBuf {
        self.usb.join(COPY_FOLDER).join("pc")
    }
    fn save(&self, seed: u64) -> String {
        fs::write(self.root.join("house.3dm"), noise(seed, 200_000)).unwrap();
        self.store.capture(&self.id, Kind::Autosave, None).unwrap().snapshot.unwrap()
    }
    fn recover(&self, state: &str) -> Result<(Store, Vec<Older>)> {
        let to = self.dir.0.join(format!("new-{}", now_ms()));
        Store::recover_from(&self.at(), state, &to, options(), &mut |_, _| true)
    }
}

fn pieces(copy: &Path) -> Vec<PathBuf> {
    fs::read_dir(copy.join("objects")).unwrap().flatten().flat_map(|d| fs::read_dir(d.path()).unwrap().flatten().map(|e| e.path())).collect()
}

#[test]
fn a_new_pc_gets_everything_back() {
    let b = Bench::new("back");
    b.save(3);
    let first = b.copy();
    assert_eq!(b.store.first_save_after(first).unwrap(), None);
    b.save(4);
    assert!(b.store.first_save_after(first).unwrap().is_some());
    b.copy();

    let found = find_copies(&b.usb);
    assert_eq!((found.len(), found[0].computer.as_str(), found[0].states.len()), (1, "Old PC", 1));
    assert_eq!((found[0].states[0].projects[0].name.as_str(), found[0].states[0].projects[0].states), ("House", 3));
    // Whichever level was picked.
    assert_eq!(find_copies(&b.usb.join(COPY_FOLDER)).len(), 1);
    assert_eq!(find_copies(&b.at()).len(), 1);
    assert!(find_copies(&b.root).is_empty());

    let (new, older) = b.recover("history.db").unwrap();
    assert!(older.is_empty());
    let (was, is) = (b.store.snapshots(&b.id).unwrap(), new.snapshots(&b.id).unwrap());
    assert_eq!(was.iter().map(|s| &s.id).collect::<Vec<_>>(), is.iter().map(|s| &s.id).collect::<Vec<_>>());
    for s in &was {
        for f in &s.files {
            assert!(b.store.read_file_at(&s.id, &f.path).unwrap() == new.read_file_at(&s.id, &f.path).unwrap());
        }
    }
    // Files come back under their own names, beside anything already there.
    let desk = b.dir.0.join("desk");
    fs::create_dir_all(desk.join("House")).unwrap();
    fs::write(desk.join("House/house.3dm"), "mine").unwrap();
    let to = new.put_back(&b.id, &desk, &older).unwrap();
    assert_eq!(to, desk.join("House 2"));
    assert_eq!(fs::read(desk.join("House/house.3dm")).unwrap(), b"mine");
    for f in ["house.3dm", "site/plan.dwg"] {
        assert!(fs::read(to.join(f)).unwrap() == fs::read(b.root.join(f)).unwrap());
    }
    // And recording carries on there.
    assert!(new.project(&b.id).unwrap().available);
    assert!(new.capture(&b.id, Kind::Autosave, None).unwrap().snapshot.is_none());
    fs::write(to.join("house.3dm"), noise(5, 1000)).unwrap();
    assert!(new.capture(&b.id, Kind::Autosave, None).unwrap().snapshot.is_some());
}

#[test]
fn only_new_pieces_are_written() {
    let b = Bench::new("less");
    b.copy();
    let mut total = 1;
    b.store.copy_to(&Target { folder: &b.usb, id: "pc", owner: "me", computer: "", started: true, room: ROOM, check: false }, &mut |_, t| { total = t; true }).unwrap();
    assert_eq!(total, 0);
    // A piece cut short, as by a pulled drive, is written again.
    let victim = pieces(&b.at()).remove(0);
    fs::write(&victim, "x").unwrap();
    b.copy();
    b.recover("history.db").map(|r| assert!(r.1.is_empty())).unwrap();
}

#[test]
fn a_piece_that_went_bad_is_found_and_replaced() {
    let b = Bench::new("rot");
    b.copy();
    let victim = pieces(&b.at()).remove(0);
    let good = fs::read(&victim).unwrap();
    fs::write(&victim, vec![0; good.len()]).unwrap();
    b.copy(); // the same size, so an ordinary run can't tell
    assert!(fs::read(&victim).unwrap() != good);
    b.store.copy_to(&Target { folder: &b.usb, id: "pc", owner: "me", computer: "", started: true, room: ROOM, check: true }, &mut |_, _| true).unwrap();
    assert!(fs::read(&victim).unwrap() == good);
}

#[test]
fn deleted_versions_can_still_be_recovered() {
    let b = Bench::new("deleted");
    let gone = b.save(3);
    b.save(4);
    b.copy();
    b.store.delete_snapshots(std::slice::from_ref(&gone)).unwrap();
    b.copy();
    b.copy();
    b.copy();
    let states = find_copies(&b.usb).remove(0).states;
    assert_eq!(states.len(), 2);
    assert!(!states[0].before_deleting && states[1].before_deleting);
    let has = |s: &Store| s.snapshots(&b.id).unwrap().iter().any(|x| x.id == gone);
    assert!(!has(&b.recover(&states[0].file).unwrap().0));
    let (old, older) = b.recover(&states[1].file).unwrap();
    assert!(has(&old) && older.is_empty());
    assert!(old.read_file_at(&gone, "house.3dm").unwrap() == noise(3, 200_000));
    // After 30 days it goes, and so do its pieces.
    let n = pieces(&b.at()).len();
    fs::rename(b.at().join(&states[1].file), b.at().join(format!("history-{}.db", now_ms() - 31 * 86_400_000))).unwrap();
    b.copy();
    assert_eq!(find_copies(&b.usb)[0].states.len(), 1);
    assert!(pieces(&b.at()).len() < n);
    assert!(b.recover("history.db").unwrap().1.is_empty());
}

#[test]
fn a_wrong_or_missing_drive_is_noticed() {
    let b = Bench::new("wrong");
    b.copy();
    let away = b.dir.0.join("away");
    fs::rename(&b.usb, &away).unwrap();
    assert!(matches!(b.copy_as("me", true), Err(Error::CopyMissing)));
    // Another stick with the same letter.
    fs::create_dir_all(&b.usb).unwrap();
    assert!(matches!(b.copy_as("me", true), Err(Error::CopyMissing)));
    assert_eq!(fs::read_dir(&b.usb).unwrap().count(), 0);
    fs::remove_dir(&b.usb).unwrap();
    fs::rename(&away, &b.usb).unwrap();
    b.copy_as("me", true).unwrap();
    // Once a new PC has taken over, the old one leaves it alone.
    Store::take_over_copy(&b.at(), "new pc", "New PC").unwrap();
    assert!(matches!(b.copy_as("me", true), Err(Error::CopyTaken)));
    b.copy_as("new pc", true).unwrap();
    assert_eq!(find_copies(&b.usb)[0].computer, "New PC");
}

#[test]
fn damage_on_the_pc_never_reaches_the_copy() {
    let b = Bench::new("damage");
    b.copy();
    b.save(3);
    let good = b.at().join("history.db");
    let before = fs::read(&good).unwrap();
    let have = pieces(&b.at());
    let mine = pieces(&b.dir.0.join("data")).into_iter().find(|p| !have.iter().any(|h| h.file_name() == p.file_name())).unwrap();
    fs::write(&mine, "damaged").unwrap();
    assert!(matches!(b.copy_as("me", true), Err(Error::Damaged(_))));
    fs::remove_file(&mine).unwrap();
    assert!(matches!(b.copy_as("me", true), Err(Error::Damaged(_))));
    assert!(fs::read(&good).unwrap() == before);
    assert!(b.recover("history.db").unwrap().1.is_empty());
}

#[test]
fn a_damaged_copy_gives_back_what_it_can() {
    let b = Bench::new("partly");
    b.copy();
    let had = pieces(&b.at());
    b.save(3);
    b.copy();
    let new = pieces(&b.at()).into_iter().find(|p| !had.contains(p)).unwrap();
    fs::write(&new, "damaged").unwrap();
    let (store, older) = b.recover("history.db").unwrap();
    assert_eq!((older.len(), older[0].path.as_str()), (1, "house.3dm"));
    let to = store.put_back(&b.id, &b.dir.0, &older).unwrap();
    assert!(fs::read(to.join("house.3dm")).unwrap() == noise(1, 200_000), "the newest good state comes back");
    assert!(fs::read(to.join("site/plan.dwg")).unwrap() == noise(2, 90_000));
    // The recovered history is whole, so it can be copied in turn.
    let usb2 = b.dir.0.join("usb2");
    fs::create_dir(&usb2).unwrap();
    store.copy_to(&Target { folder: &usb2, id: "x", owner: "x", computer: "", started: false, room: ROOM, check: false }, &mut |_, _| true).unwrap();
    // A damaged list falls back to the one before.
    fs::write(b.at().join("history.db"), "damaged").unwrap();
    assert_eq!(find_copies(&b.usb)[0].states[0].file, "history-previous.db");
    b.copy();
    assert_eq!(find_copies(&b.usb)[0].states[0].file, "history.db");
}

#[test]
fn stopping_or_running_out_of_room_leaves_the_copy_usable() {
    let b = Bench::new("stop");
    b.copy();
    b.save(3);
    let t = Target { folder: &b.usb, id: "pc", owner: "me", computer: "", started: true, room: ROOM, check: false };
    let mut left = 3;
    let stop = b.store.copy_to(&t, &mut |_, _| { left -= 1; left > 0 });
    assert!(matches!(stop, Err(Error::Stopped)));
    let r = b.recover("history.db").unwrap();
    assert_eq!(r.0.snapshots(&b.id).unwrap().len(), 1);
    let full = b.store.copy_to(&Target { room: u64::MAX / 4, ..t }, &mut |_, _| true);
    assert!(matches!(full, Err(Error::CopyFull { .. })));
    assert_eq!(b.recover("history.db").unwrap().0.snapshots(&b.id).unwrap().len(), 1);
    let unfinished = b.dir.0.join("half");
    assert!(matches!(Store::recover_from(&b.at(), "history.db", &unfinished, options(), &mut |_, _| false), Err(Error::Stopped)));
    assert!(!unfinished.exists() && !unfinished.with_extension("unfinished").exists());
    let greedy = Options { min_free: u64::MAX / 4, ..options() };
    assert!(matches!(Store::recover_from(&b.at(), "history.db", &unfinished, greedy, &mut |_, _| true), Err(Error::Invalid(_))));
    assert!(Store::recover_from(&b.at(), "../history.db", &unfinished, options(), &mut |_, _| true).is_err());
}

#[test]
fn partitions_of_one_drive_count_as_one() {
    let t = std::env::temp_dir();
    assert_eq!(same_drive(&t, &std::env::current_exe().unwrap()), Some(true));
    assert_eq!(same_drive(&t, Path::new(r"\\nowhere\share")), None);
}

/// Every piece the copy's current list needs is there and sound.
fn whole(copy: &Path) -> usize {
    let Some(found) = find_copies(copy).into_iter().next() else { return 0 };
    assert_eq!(found.states[0].file, "history.db", "the current list is unreadable");
    let to = copy.join("check");
    let (store, older) = Store::recover_from(copy, "history.db", &to, options(), &mut |_, _| true).unwrap();
    assert!(older.is_empty(), "pieces are missing: {older:?}");
    let n = store.projects().unwrap().iter().map(|p| store.snapshots(&p.id).unwrap().len()).sum();
    drop(store);
    fs::remove_dir_all(&to).unwrap();
    n
}

fn crashes(seed: u64) {
    const CYCLES: u64 = 100;
    let b = Bench::new(&format!("crash{seed}"));
    let log = b.dir.0.join("log");
    fs::write(&log, "").unwrap();
    let Bench { store, id, root, usb, dir } = b;
    drop(store);
    let copy = usb.join(COPY_FOLDER).join("pc");
    let mut dice = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let (mut most, mut finished) = (0, 0);
    for cycle in 0..CYCLES {
        dice ^= dice << 13;
        dice ^= dice >> 7;
        dice ^= dice << 17;
        let mut child = Command::new(env!("CARGO_BIN_EXE_crash-worker"))
            .args([dir.0.join("data").to_str().unwrap(), root.to_str().unwrap(), log.to_str().unwrap(), &id, &dice.to_string(), usb.to_str().unwrap()])
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_micros(60_000 + dice % 500_000));
        assert!(child.try_wait().unwrap().is_none(), "cycle {cycle}: the worker stopped by itself");
        child.kill().unwrap();
        child.wait().unwrap();
        // A list that was once finished must always be there and whole. Checking is slow, so not each time.
        let done = fs::read_to_string(&log).unwrap().lines().filter(|l| *l == "C").count();
        if done > 0 {
            assert!(!find_copies(&copy).is_empty(), "cycle {cycle}: the copy vanished");
        }
        if cycle % 8 == 7 || cycle + 1 == CYCLES {
            most = most.max(whole(&copy));
        }
        finished = done;
    }
    assert!(finished > 20 && most > 10, "too little happened: {finished} copies, {most} states");
    println!("seed {seed}: {CYCLES} crashes, {finished} finished copies, up to {most} states, always whole");
}

#[test]
fn crashes_a() {
    crashes(1);
}
#[test]
fn crashes_b() {
    crashes(2);
}
#[test]
fn crashes_c() {
    crashes(3);
}
