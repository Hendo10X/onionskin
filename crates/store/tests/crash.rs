//! Milestone 2 gate: 1,000 capture and restore cycles with forced crashes, split into four
//! independent runs so they can go in parallel.
use onionskin_store::{ChunkSizes, Options, Store, hash_file};
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

const CYCLES: u64 = 250;

fn temp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("onionskin-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn options() -> Options {
    Options { chunks: ChunkSizes { min: 1 << 10, avg: 4 << 10, max: 16 << 10 }, min_free: 0 }
}

/// Acknowledged states that were not since deleted: id -> (path, hash).
fn promised(log: &Path) -> Vec<(String, HashMap<String, String>)> {
    let text = fs::read_to_string(log).unwrap();
    let mut out: Vec<(String, HashMap<String, String>)> = Vec::new();
    for line in text.lines() {
        let mut w = line.split(' ');
        match (w.next(), w.next()) {
            (Some("K"), Some(id)) => {
                out.push((id.into(), w.filter_map(|s| s.split_once('=')).map(|(a, b)| (a.into(), b.into())).collect()));
            }
            (Some("D"), Some(id)) => out.retain(|(i, _)| i != id),
            _ => {}
        }
    }
    out
}

fn check(store: &Store, project: &str, states: &[(String, HashMap<String, String>)]) {
    let listed = store.snapshots(project).unwrap();
    for (id, files) in states {
        let s = listed.iter().find(|s| &s.id == id).unwrap_or_else(|| panic!("lost {id}"));
        // Restored copies sit in the project too, so a state may hold more than the three models.
        assert!(files.keys().all(|p| s.files.iter().any(|f| &f.path == p)), "{id} is missing a file");
        for (path, hash) in files {
            let bytes = store.read_file_at(id, path).unwrap();
            assert_eq!(blake3::hash(&bytes).to_hex().as_str(), hash, "{id} {path} came back different");
        }
    }
}

fn run(seed: u64) {
    let dir = temp(&format!("crash{seed}"));
    let (data, root, log) = (dir.join("data"), dir.join("project"), dir.join("log"));
    fs::create_dir_all(&root).unwrap();
    fs::write(&log, "").unwrap();
    let project = Store::open(&data, options()).unwrap().add_project(&root, &["3dm".into()], &[]).unwrap().id;
    let mut dice = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    let mut restores = 0;
    for cycle in 0..CYCLES {
        dice ^= dice << 13;
        dice ^= dice >> 7;
        dice ^= dice << 17;
        let mut child = Command::new(env!("CARGO_BIN_EXE_crash-worker"))
            .args([data.to_str().unwrap(), root.to_str().unwrap(), log.to_str().unwrap(), &project, &dice.to_string()])
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let mut line = String::new();
        BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
        assert_eq!(line.trim(), "ready", "cycle {cycle}: the store didn't reopen");
        std::thread::sleep(Duration::from_micros(20_000 + dice % 300_000));
        assert!(child.try_wait().unwrap().is_none(), "cycle {cycle}: the worker stopped by itself");
        child.kill().unwrap();
        child.wait().unwrap();

        let store = Store::open(&data, options()).unwrap();
        let states = promised(&log);
        // The newest are the ones a crash could hurt. All of them are checked at the end.
        check(&store, &project, &states[states.len().saturating_sub(3)..]);
        assert_eq!(fs::read_dir(data.join("tmp")).unwrap().count(), 0, "half-finished capture left behind");
        for e in fs::read_dir(&root).unwrap().flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            assert!(!name.ends_with(".tmp"), "half-finished restore left behind");
            if name.contains("(restored") {
                let h = hash_file(&e.path()).unwrap();
                let text = fs::read_to_string(&log).unwrap();
                assert!(text.contains(&h), "restored file isn't one that was captured");
                restores += 1;
                fs::remove_file(e.path()).unwrap();
            }
        }
    }
    let store = Store::open(&data, options()).unwrap();
    let states = promised(&log);
    // Without this the test could pass by killing every worker before it did anything.
    let captured = fs::read_to_string(&log).unwrap().lines().filter(|l| l.starts_with('K')).count() as u64;
    assert!(captured > CYCLES / 2 && restores > 5, "too little happened: {captured} captures, {restores} restores");
    check(&store, &project, &states);
    println!("seed {seed}: {CYCLES} crashes, {captured} captures, {} kept states and {restores} restores all intact", states.len());
    drop(store);
    fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn crashes_a() {
    run(1);
}
#[test]
fn crashes_b() {
    run(2);
}
#[test]
fn crashes_c() {
    run(3);
}
#[test]
fn crashes_d() {
    run(4);
}
