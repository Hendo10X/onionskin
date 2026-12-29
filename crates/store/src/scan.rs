//! Finding model files in a project folder.
use crate::{
    error::{Error, Result},
    objects::mtime_of,
};
use serde::Serialize;
use std::{collections::HashSet, fs, path::Path};

pub const DEFAULT_EXTENSIONS: [&str; 8] = ["3dm", "skp", "rvt", "blend", "ifc", "dwg", "obj", "stl"];
pub const MARKER: &str = ".onionskin";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundFile {
    /// Relative to the project folder, with forward slashes.
    pub path: String,
    pub size: u64,
    #[serde(skip)]
    pub mtime: i64,
}

#[derive(Default)]
pub struct Scan {
    pub files: Vec<FoundFile>,
    /// Folders that couldn't be listed. Their files are unknown, not deleted.
    pub unreadable: Vec<String>,
}

pub fn extension(name: &str) -> String {
    name.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default()
}

/// Backup, lock and temporary files that share an extension with real models.
/// Others (.3dmbak, .skb, .blend1, .rhl) never match a tracked extension.
pub fn is_noise(name: &str) -> bool {
    let lower = name.to_lowercase();
    if lower.starts_with("~") || lower.starts_with('.') || lower.contains("rhinoautosave") || lower.starts_with("autosave_") {
        return true;
    }
    // Revit keeps numbered backups such as house.0001.rvt beside the model.
    if let Some(stem) = lower.strip_suffix(".rvt")
        && let Some((_, n)) = stem.rsplit_once('.')
    {
        return n.len() == 4 && n.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

pub fn is_tracked(name: &str, extensions: &[String]) -> bool {
    let ext = extension(name);
    !ext.is_empty() && extensions.contains(&ext) && !is_noise(name)
}

pub fn scan(root: &Path, extensions: &[String], excluded: &HashSet<String>) -> Result<Scan> {
    let mut out = Scan::default();
    if !root.is_dir() {
        return Err(Error::FolderMissing);
    }
    walk(root, "", extensions, excluded, &mut out, 0)?;
    out.files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
}

fn walk(dir: &Path, rel: &str, exts: &[String], excluded: &HashSet<String>, out: &mut Scan, depth: u32) -> Result<()> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) if rel.is_empty() => return Err(Error::FolderMissing),
        Err(_) => {
            out.unreadable.push(rel.to_string());
            return Ok(());
        }
    };
    for entry in entries {
        let Ok(entry) = entry else {
            // The listing broke off, so what we have may be incomplete.
            if rel.is_empty() {
                return Err(Error::FolderMissing);
            }
            out.unreadable.push(rel.to_string());
            return Ok(());
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        let Ok(kind) = entry.file_type() else { continue };
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            if !name.starts_with('.') && name != "$RECYCLE.BIN" && depth < 24 {
                walk(&entry.path(), &path, exts, excluded, out, depth + 1)?;
            }
        } else if is_tracked(&name, exts) && !excluded.contains(&path) {
            // Ask the file itself: folder listings can lag behind for open files.
            match fs::metadata(entry.path()) {
                Ok(m) => out.files.push(FoundFile { path, size: m.len(), mtime: mtime_of(&m) }),
                Err(_) => out.unreadable.push(path),
            }
        }
    }
    Ok(())
}
