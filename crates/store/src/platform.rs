//! The few Windows calls the standard library doesn't offer.
use std::{io, path::Path};

#[cfg(windows)]
mod imp {
    use std::{ffi::c_void, io, os::windows::ffi::OsStrExt, path::Path};

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(dir: *const u16, avail: *mut u64, total: *mut u64, free: *mut u64) -> i32;
        fn GetVolumePathNameW(path: *const u16, out: *mut u16, len: u32) -> i32;
        fn CreateFileW(name: *const u16, access: u32, share: u32, security: *const c_void, how: u32, flags: u32, template: isize) -> isize;
        fn DeviceIoControl(file: isize, code: u32, input: *const c_void, in_len: u32, out: *mut c_void, out_len: u32, got: *mut u32, overlapped: *mut c_void) -> i32;
        fn CloseHandle(handle: isize) -> i32;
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

    pub fn drive_number(path: &Path) -> Option<u32> {
        const SHARE_ALL: u32 = 7;
        const OPEN_EXISTING: u32 = 3;
        const IOCTL_STORAGE_GET_DEVICE_NUMBER: u32 = 0x2D_1080;
        let mut root = [0u16; 261];
        // SAFETY: the path is NUL-terminated and the buffer's real length is passed.
        if unsafe { GetVolumePathNameW(wide(path).as_ptr(), root.as_mut_ptr(), root.len() as u32) } == 0 || root[1] != u16::from(b':') {
            return None;
        }
        let device: Vec<u16> = r"\\.\".encode_utf16().chain([root[0], u16::from(b':'), 0]).collect();
        // SAFETY: NUL-terminated name. No access rights are asked for, only the drive's properties.
        let handle = unsafe { CreateFileW(device.as_ptr(), 0, SHARE_ALL, std::ptr::null(), OPEN_EXISTING, 0, 0) };
        if handle == -1 {
            return None;
        }
        // Kind of device, its number, and the partition.
        let (mut out, mut got) = ([0u32; 3], 0);
        // SAFETY: `out` is the 12 bytes this request fills. The handle is open, and closed once.
        let ok = unsafe {
            let ok = DeviceIoControl(handle, IOCTL_STORAGE_GET_DEVICE_NUMBER, std::ptr::null(), 0, out.as_mut_ptr().cast(), 12, &mut got, std::ptr::null_mut());
            CloseHandle(handle);
            ok
        };
        (ok != 0).then_some(out[1])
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

    pub fn drive_number(_path: &Path) -> Option<u32> {
        None
    }

    pub fn move_no_replace(from: &Path, to: &Path) -> io::Result<()> {
        std::fs::hard_link(from, to)?;
        std::fs::remove_file(from)
    }
}

pub fn free_space(dir: &Path) -> io::Result<u64> {
    imp::free_space(dir)
}

/// Which physical drive a folder is on. Partitions of one drive share a number.
pub fn drive_number(path: &Path) -> Option<u32> {
    imp::drive_number(path)
}

/// Rename that fails with `AlreadyExists` instead of overwriting.
pub fn move_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    imp::move_no_replace(from, to)
}
