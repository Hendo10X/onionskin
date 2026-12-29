use serde::ser::{Serialize, SerializeStruct, Serializer};
use std::{fmt, io};

/// Every message here can reach the user, so they are written as plain sentences.
#[derive(Debug)]
pub enum Error {
    LowDisk { free: u64 },
    FolderMissing,
    Locked(String),
    Changing(String),
    Damaged(String),
    NotFound(&'static str),
    /// The drive or folder with the second copy isn't there.
    CopyMissing,
    CopyFull { need: u64 },
    /// Another PC recovered from the second copy and now uses it.
    CopyTaken,
    /// The user changed their mind.
    Stopped,
    Invalid(String),
    Io(io::Error),
    Db(rusqlite::Error),
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Error::LowDisk { .. } => "low_disk",
            Error::FolderMissing => "folder_missing",
            Error::Locked(_) => "locked",
            Error::Changing(_) => "changing",
            Error::Damaged(_) => "damaged",
            Error::NotFound(_) => "not_found",
            Error::CopyMissing => "copy_missing",
            Error::CopyFull { .. } => "copy_full",
            Error::CopyTaken => "copy_taken",
            Error::Stopped => "stopped",
            Error::Invalid(_) => "invalid",
            Error::Io(_) => "io",
            Error::Db(_) => "db",
        }
    }

    /// Worth trying again shortly without telling the user.
    pub fn is_temporary(&self) -> bool {
        matches!(self, Error::Locked(_) | Error::Changing(_))
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::LowDisk { free } => write!(
                f,
                "Only {:.1} GB of disk space is left, so recording is paused. Free up some space and it will carry on.",
                *free as f64 / 1e9
            ),
            Error::FolderMissing => write!(f, "The project folder can't be found. It may have been moved or renamed."),
            Error::Locked(p) => write!(f, "{p} is locked by another app and can't be read right now."),
            Error::Changing(p) => write!(f, "{p} is still being saved."),
            Error::Damaged(what) => write!(f, "Part of the saved history is damaged: {what}."),
            Error::NotFound(what) => write!(f, "That {what} no longer exists."),
            Error::CopyMissing => write!(f, "The second copy's drive or folder isn't connected."),
            Error::CopyFull { need } => write!(f, "The second copy's drive is full. It needs about {} MB more.", need.div_ceil(1_000_000)),
            Error::CopyTaken => write!(f, "Another PC recovered from this second copy and now uses it. Choose a folder again to start a new one."),
            Error::Stopped => write!(f, "Stopped before it finished."),
            Error::Invalid(msg) => write!(f, "{msg}"),
            Error::Io(e) => write!(f, "Windows couldn't finish that: {e}"),
            Error::Db(e) => write!(f, "The history database reported a problem: {e}"),
        }
    }
}

impl std::error::Error for Error {}

impl From<io::Error> for Error {
    fn from(e: io::Error) -> Self {
        Error::Io(e)
    }
}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::Db(e)
    }
}

impl Serialize for Error {
    fn serialize<S: Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        let mut st = s.serialize_struct("Error", 2)?;
        st.serialize_field("code", self.code())?;
        st.serialize_field("message", &self.to_string())?;
        st.end()
    }
}
