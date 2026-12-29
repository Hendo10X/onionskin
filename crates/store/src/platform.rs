//! The two Windows calls the standard library doesn't offer.
use std::{io, path::Path};

#[cfg(windows)]
mod imp {
    use std::{io, os::windows::ffi::OsStrExt, path::Path};

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(dir: *const u16, avail: *mut u64, total: *mut u64, free: *mut u64) -> i32;
        fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    }

    const MOVEFILE_WRITE_THROUGH: u32 = 8;

    fn wide(p: &Path) -> Vec<u16> {
        p.as_os_str().encode_wide().chain(Some(0)).collect()
    }

    pub fn free_space(dir: &Path) -> io::Result<u64> {
        let (mut avail, mut total, mut free) = (0, 0, 0);
        let dir = wide(dir);
        // SAFETY: `dir` is NUL-terminated and the out pointers live for the call.
        let ok = unsafe { GetDiskFreeSpaceExW(dir.as_ptr(), &mut avail, &mut total, &mut free) };
        if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(avail) }
    }

    pub fn move_no_replace(from: &Path, to: &Path) -> io::Result<()> {
        let (from, to) = (wide(from), wide(to));
        // SAFETY: both strings are NUL-terminated. Without REPLACE_EXISTING an existing target is an error.
        let ok = unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) };
        if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::{io, path::Path};

    pub fn free_space(_dir: &Path) -> io::Result<u64> {
        Ok(u64::MAX)
    }

    pub fn move_no_replace(from: &Path, to: &Path) -> io::Result<()> {
        std::fs::hard_link(from, to)?;
        std::fs::remove_file(from)
    }
}

pub fn free_space(dir: &Path) -> io::Result<u64> {
    imp::free_space(dir)
}

/// Rename that fails with `AlreadyExists` instead of overwriting.
pub fn move_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    imp::move_no_replace(from, to)
}
