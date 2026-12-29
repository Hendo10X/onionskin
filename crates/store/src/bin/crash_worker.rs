//! Used only by tests/crash.rs and tests/copy.rs: edits, captures, restores, cleans up and, given a
//! folder for it, keeps a second copy, until it is killed.
use onionskin_store::{ChunkSizes, Kind, Options, Store, copy::{ROOM, Target}, hash_file};
use std::{fs, io::Write, path::Path};

pub struct Rng(pub u64);
impl Rng {
    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
}

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let (data, root, log, project) = (Path::new(&a[1]), Path::new(&a[2]), &a[3], &a[4]);
    let mut rng = Rng(a[5].parse::<u64>().unwrap() | 1);
    let chunks = ChunkSizes { min: 1 << 10, avg: 4 << 10, max: 16 << 10 };
    let store = Store::open(data, Options { chunks, min_free: 0 }).unwrap();
    let mut log = fs::File::options().append(true).open(log).unwrap();
    let mut mine: Vec<(String, bool)> = Vec::new();
    println!("ready");
    loop {
        // Edit one file the way a modeling app would: patch, grow or rewrite.
        let file = root.join(format!("m{}.3dm", rng.next() % 3));
        let mut body = fs::read(&file).unwrap_or_default();
        if body.is_empty() || rng.next() % 5 == 0 {
            body = (0..20_000 + rng.next() % 60_000).map(|_| rng.next() as u8).collect();
        } else {
            let at = rng.next() as usize % body.len();
            let patch: Vec<u8> = (0..1 + rng.next() % 400).map(|_| rng.next() as u8).collect();
            body.splice(at..at, patch);
        }
        fs::write(&file, &body).unwrap();
        let version = rng.next() % 4 == 0;
        let kind = if version { Kind::Version } else { Kind::Autosave };
        let states: Vec<String> = (0..3)
            .filter_map(|i| hash_file(&root.join(format!("m{i}.3dm"))).ok().map(|h| format!("m{i}.3dm={h}")))
            .collect();
        if let Some(id) = store.capture(project, kind, version.then_some("note")).unwrap().snapshot {
            // Only written once capture has promised the state is safe. One write, so a kill can't cut the line short.
            log.write_all(format!("K {id} {}\n", states.join(" ")).as_bytes()).unwrap();
            mine.push((id, version));
        }
        if rng.next() % 6 == 0 && mine.len() > 2 {
            let i = rng.next() as usize % (mine.len() - 1);
            if !mine[i].1 {
                let (id, _) = mine.remove(i);
                log.write_all(format!("D {id}\n").as_bytes()).unwrap();
                store.delete_snapshots(&[id]).unwrap();
            }
        }
        if let Some(folder) = a.get(6) {
            let t = Target { folder: Path::new(folder), id: "pc", owner: "me", computer: "", started: false, room: ROOM, check: false };
            store.copy_to(&t, &mut |_, _| true).unwrap();
            log.write_all(b"C\n").unwrap();
        }
        if rng.next() % 5 == 0
            && let Some((id, _)) = mine.last()
        {
            let _ = store.restore_file(id, "m0.3dm");
        }
    }
}
