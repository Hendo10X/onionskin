//! Chunks on disk: split by content, compressed, named by hash, stored once.
use crate::error::{Error, Result};
use fastcdc::v2020::StreamCDC;
use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering::Relaxed},
        mpsc,
    },
    thread,
};

const WRITERS: usize = 6;

#[derive(Clone, Copy, Debug)]
pub struct ChunkSizes {
    pub min: usize,
    pub avg: usize,
    pub max: usize,
}

impl Default for ChunkSizes {
    fn default() -> Self {
        ChunkSizes { min: 256 << 10, avg: 1 << 20, max: 4 << 20 }
    }
}

pub struct Ingested {
    pub hash: String,
    pub size: u64,
    pub mtime: i64,
    pub chunks: Vec<String>,
}

pub struct Objects {
    root: PathBuf,
    tmp: PathBuf,
    sizes: ChunkSizes,
}

pub fn mtime_of(m: &fs::Metadata) -> i64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos() as i64)
}

fn is_locked(e: &io::Error) -> bool {
    // ERROR_SHARING_VIOLATION and ERROR_LOCK_VIOLATION
    matches!(e.raw_os_error(), Some(32 | 33))
}

fn read_error(e: io::Error, label: &str) -> Error {
    if is_locked(&e) || e.kind() == io::ErrorKind::PermissionDenied {
        Error::Locked(label.into())
    } else if e.kind() == io::ErrorKind::NotFound {
        // Apps that save by swapping files make the original vanish for a moment.
        Error::Changing(label.into())
    } else {
        Error::Io(e)
    }
}

/// Decompress a stored chunk and check it against its name.
pub fn unpack(raw: &[u8], hash: &str, max: usize) -> Result<Vec<u8>> {
    let bad = || Error::Damaged("a stored piece of a file doesn't match its fingerprint".into());
    let data = zstd::bulk::decompress(raw, max.max(ChunkSizes::default().max)).map_err(|_| bad())?;
    if blake3::hash(&data).to_hex().as_str() != hash { Err(bad()) } else { Ok(data) }
}

impl Objects {
    pub fn new(data: &Path, sizes: ChunkSizes) -> Result<Self> {
        let o = Objects { root: data.join("objects"), tmp: data.join("tmp"), sizes };
        fs::create_dir_all(&o.root)?;
        fs::create_dir_all(&o.tmp)?;
        Ok(o)
    }

    /// Without creating anything, for reading from a copy.
    pub fn at(data: &Path, sizes: ChunkSizes) -> Self {
        Objects { root: data.join("objects"), tmp: data.join("tmp"), sizes }
    }

    pub fn path(&self, hash: &str) -> PathBuf {
        self.root.join(&hash[..2]).join(hash)
    }

    pub fn stored_size(&self, hash: &str) -> u64 {
        fs::metadata(self.path(hash)).map_or(0, |m| m.len())
    }

    /// Write to a temporary file, flush, read it back against its hash, then move into place.
    fn put(&self, data: &[u8]) -> Result<String> {
        let hash = blake3::hash(data).to_hex().to_string();
        let dest = self.path(&hash);
        if dest.exists() {
            return Ok(hash);
        }
        let tmp = self.tmp.join(uuid::Uuid::new_v4().to_string());
        let mut f = File::create(&tmp)?;
        f.write_all(&zstd::bulk::compress(data, 3)?)?;
        f.sync_all()?;
        drop(f);
        if let Err(e) = Self::load(&tmp, &hash, self.sizes.max) {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        fs::create_dir_all(dest.parent().unwrap())?;
        fs::rename(&tmp, &dest)?;
        Ok(hash)
    }

    fn load(path: &Path, hash: &str, max: usize) -> Result<Vec<u8>> {
        let raw = fs::read(path).map_err(|e| match e.kind() {
            io::ErrorKind::NotFound => Error::Damaged("a stored piece of a file is missing".into()),
            _ => Error::Io(e),
        })?;
        unpack(&raw, hash, max)
    }

    pub fn get(&self, hash: &str) -> Result<Vec<u8>> {
        Self::load(&self.path(hash), hash, self.sizes.max)
    }

    /// Store a file. Fails with `Changing` if it was modified while being read.
    pub fn ingest(&self, path: &Path, label: &str) -> Result<Ingested> {
        let file = File::open(path).map_err(|e| read_error(e, label))?;
        let before = file.metadata()?;
        let mut hasher = blake3::Hasher::new();
        let mut size = 0u64;
        // One thread reads and hashes; a few others compress, flush and verify. Most of the time
        // goes on waiting for the disk to flush, which overlaps well. The short queue caps memory.
        let (send, receive) = mpsc::sync_channel::<(usize, Vec<u8>)>(WRITERS);
        let receive = Mutex::new(receive);
        let failed = AtomicBool::new(false);
        let (read, stored) = thread::scope(|scope| {
            let writers: Vec<_> = (0..WRITERS)
                .map(|_| {
                    scope.spawn(|| -> Result<Vec<(usize, String)>> {
                        let mut done = Vec::new();
                        loop {
                            let next = receive.lock().unwrap().recv();
                            let Ok((i, data)) = next else { return Ok(done) };
                            // After a failure keep draining, so the reader is never left waiting.
                            if failed.load(Relaxed) {
                                continue;
                            }
                            match self.put(&data) {
                                Ok(hash) => done.push((i, hash)),
                                Err(e) => {
                                    failed.store(true, Relaxed);
                                    while receive.lock().unwrap().recv().is_ok() {}
                                    return Err(e);
                                }
                            }
                        }
                    })
                })
                .collect();
            let read = (|| -> Result<()> {
                for (i, chunk) in StreamCDC::new(&file, self.sizes.min, self.sizes.avg, self.sizes.max).enumerate() {
                    let chunk = chunk.map_err(|e| read_error(e.into(), label))?;
                    hasher.update(&chunk.data);
                    size += chunk.data.len() as u64;
                    if failed.load(Relaxed) || send.send((i, chunk.data)).is_err() {
                        break;
                    }
                }
                Ok(())
            })();
            drop(send);
            let stored: Vec<_> = writers.into_iter().map(|w| w.join().expect("a chunk writer panicked")).collect();
            (read, stored)
        });
        read?;
        let mut chunks = Vec::new();
        for part in stored {
            chunks.extend(part?);
        }
        chunks.sort_unstable();
        let chunks = chunks.into_iter().map(|(_, hash)| hash).collect();
        // Ask by path, not by handle: a swapped-in file has a new handle.
        let after = fs::metadata(path).map_err(|e| read_error(e, label))?;
        if size != after.len() || before.len() != after.len() || mtime_of(&before) != mtime_of(&after) {
            return Err(Error::Changing(label.into()));
        }
        Ok(Ingested { hash: hasher.finalize().to_hex().to_string(), size, mtime: mtime_of(&after), chunks })
    }

    /// Rebuild a file into `out`, checking the whole against `hash`.
    pub fn rebuild(&self, hash: &str, chunks: &[String], out: &mut dyn Write) -> Result<()> {
        let mut hasher = blake3::Hasher::new();
        for c in chunks {
            let data = self.get(c)?;
            hasher.update(&data);
            out.write_all(&data)?;
        }
        if hasher.finalize().to_hex().as_str() != hash {
            return Err(Error::Damaged("a file doesn't match its original fingerprint".into()));
        }
        Ok(())
    }

    pub fn remove(&self, hash: &str) {
        let _ = fs::remove_file(self.path(hash));
    }

    pub fn clear_tmp(&self) -> Result<()> {
        for e in fs::read_dir(&self.tmp)?.flatten() {
            let _ = fs::remove_file(e.path());
        }
        Ok(())
    }

    /// Calls `f(hash, size)` for every stored chunk.
    pub fn each(&self, mut f: impl FnMut(&str, u64)) -> Result<()> {
        for dir in fs::read_dir(&self.root)?.flatten() {
            let Ok(entries) = fs::read_dir(dir.path()) else { continue };
            for e in entries.flatten() {
                f(&e.file_name().to_string_lossy(), e.metadata().map_or(0, |m| m.len()));
            }
        }
        Ok(())
    }
}

pub fn hash_file(path: &Path) -> io::Result<String> {
    let mut f = File::open(path)?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            return Ok(hasher.finalize().to_hex().to_string());
        }
        hasher.update(&buf[..n]);
    }
}
