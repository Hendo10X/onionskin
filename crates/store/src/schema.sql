CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL,
    path TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshots (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    parent_id TEXT REFERENCES snapshots(id), -- leaves room for design options
    kind TEXT NOT NULL CHECK (kind IN ('autosave','version')),
    note TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
    hash TEXT PRIMARY KEY, size INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS snapshot_files (
    snapshot_id TEXT NOT NULL REFERENCES snapshots(id),
    path TEXT NOT NULL, -- relative to the project folder
    file_hash TEXT NOT NULL REFERENCES files(hash),
    PRIMARY KEY (snapshot_id, path)
);
CREATE TABLE IF NOT EXISTS file_chunks (
    file_hash TEXT NOT NULL REFERENCES files(hash),
    position INTEGER NOT NULL, chunk_hash TEXT NOT NULL,
    PRIMARY KEY (file_hash, position)
);
CREATE TABLE IF NOT EXISTS compare_cache (
    old_hash TEXT NOT NULL, new_hash TEXT NOT NULL,
    engine_version INTEGER NOT NULL, result TEXT NOT NULL,
    PRIMARY KEY (old_hash, new_hash, engine_version)
);

-- Beyond the PRD's model: per-project choices and bookkeeping.
CREATE TABLE IF NOT EXISTS project_options (
    project_id TEXT PRIMARY KEY REFERENCES projects(id),
    extensions TEXT NOT NULL, excluded TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0
);
-- Lets an unchanged file be skipped without reading it again.
CREATE TABLE IF NOT EXISTS file_state (
    project_id TEXT NOT NULL REFERENCES projects(id),
    path TEXT NOT NULL, size INTEGER NOT NULL, mtime INTEGER NOT NULL,
    file_hash TEXT NOT NULL,
    PRIMARY KEY (project_id, path)
);
-- Restores in progress, so a crash never leaves half a file behind.
CREATE TABLE IF NOT EXISTS pending_restores (path TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage (
    day TEXT NOT NULL, event TEXT NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY (day, event)
);
CREATE INDEX IF NOT EXISTS snapshots_by_project ON snapshots(project_id, created_at);
CREATE INDEX IF NOT EXISTS snapshot_files_by_hash ON snapshot_files(file_hash);
CREATE INDEX IF NOT EXISTS file_chunks_by_chunk ON file_chunks(chunk_hash);
