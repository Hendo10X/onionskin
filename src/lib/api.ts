import { invoke } from "@tauri-apps/api/core";

export type ChangeWord = "added" | "changed" | "removed";
export interface Project {
  id: string;
  name: string;
  path: string;
  createdAt: number;
  extensions: string[];
  excluded: string[];
  available: boolean;
  lastSavedAt: number | null;
}
export interface FoundFile {
  path: string;
  size: number;
}
export interface Found {
  path: string;
  name: string;
  files: FoundFile[];
  extensions: string[];
}
export interface SavedFile {
  path: string;
  hash: string;
  size: number;
}
export interface FileChange {
  path: string;
  change: ChangeWord;
}
export interface Snapshot {
  id: string;
  kind: "autosave" | "version";
  note: string | null;
  createdAt: number;
  files: SavedFile[];
  changes: FileChange[];
  comparedWith: string | null;
}
export interface Settings {
  autostart: boolean;
  autostartAsked: boolean;
  shortcut: string;
  keepDays: number;
  dailyDays: number;
  palette: "standard" | "colorblind";
  theme: "dark" | "light" | "monokai" | "solarized";
  shortcutError: string | null;
  dataFolder: string;
}
export interface Trouble {
  damaged: string | null;
  lowDisk: string | null;
  locked: Record<string, string[]>;
  failing: Record<string, string>;
}
export interface CopyStatus {
  folder: string | null;
  finished: number | null;
  /** When the oldest save that isn't copied yet was made. */
  waitingSince: number | null;
  progress: number | null;
  error: string | null;
  errorCode: string | null;
}
export interface FoundCopy {
  path: string;
  computer: string;
  states: { file: string; at: number; beforeDeleting: boolean; projects: { name: string; lastSavedAt: number | null; states: number }[] }[];
}
export interface Recovered {
  projects: { name: string; folder: string | null; kept: boolean; error: string | null }[];
  losses: { project: string; path: string; older: boolean }[];
}
export interface StorageUse {
  stored: number;
  asCopies: number;
  free: number;
}

export const api = {
  scanFolder: (path: string, extensions?: string[]) => invoke<Found>("scan_folder", { path, extensions }),
  pickFolder: (title?: string) => invoke<string | null>("pick_folder", { title }),
  projects: () => invoke<Project[]>("list_projects"),
  addProject: (path: string, extensions: string[], excluded: string[]) => invoke<Project>("add_project", { path, extensions, excluded }),
  setProjectOptions: (id: string, extensions: string[], excluded: string[]) => invoke<Project>("set_project_options", { id, extensions, excluded }),
  relocate: (id: string, path: string) => invoke<Project>("relocate_project", { id, path }),
  removeProject: (id: string, deleteHistory: boolean) => invoke<void>("remove_project", { id, deleteHistory }),
  snapshots: (project: string) => invoke<Snapshot[]>("list_snapshots", { project }),
  pending: (project: string) => invoke<FileChange[]>("pending_changes", { project }),
  saveVersion: (project: string, note: string) => invoke<string>("save_version", { project, note }),
  editNote: (id: string, note: string) => invoke<void>("edit_note", { id, note }),
  promote: (id: string, note: string) => invoke<void>("promote_autosave", { id, note }),
  freedBy: (id: string) => invoke<number>("delete_snapshot", { id, confirm: false }),
  deleteSnapshot: (id: string) => invoke<number>("delete_snapshot", { id, confirm: true }),
  readFile: (snapshot: string, path: string) => invoke<ArrayBuffer>("read_file_at", { snapshot, path }),
  restoreFile: (snapshot: string, path: string) => invoke<string>("restore_file", { snapshot, path }),
  restoreVersion: (snapshot: string) => invoke<string>("restore_version", { snapshot }),
  openRestored: (path: string, reveal: boolean) => invoke<void>("open_restored", { path, reveal }),
  getCompare: (old: string, next: string, engine: number) => invoke<string | null>("get_compare", { old, new: next, engine }),
  putCompare: (old: string, next: string, engine: number, result: string) => invoke<void>("put_compare", { old, new: next, engine, result }),
  getScene: (hash: string, engine: number) => invoke<ArrayBuffer>("get_scene", { hash, engine }),
  putScene: (hash: string, engine: number, bytes: Uint8Array) => invoke<void>("put_scene", bytes, { headers: { hash, engine: String(engine) } }),
  settings: () => invoke<Settings>("get_settings"),
  setSettings: (settings: Settings) => invoke<Settings>("set_settings", { settings }),
  status: () => invoke<Trouble>("get_status"),
  copyStatus: () => invoke<CopyStatus>("get_copy_status"),
  checkCopyFolder: (path: string) => invoke<{ folder: string; sameDrive: boolean; cloud: boolean }>("check_copy_folder", { path }),
  setSecondCopy: (path: string | null) => invoke<CopyStatus>("set_second_copy", { path }),
  copyNow: () => invoke<void>("copy_now"),
  findCopies: (path: string) => invoke<FoundCopy[]>("find_copies", { path }),
  recover: (copy: string, list: string, into: string, keepCopying: boolean) => invoke<Recovered>("recover", { copy, list, into, keepCopying }),
  storage: () => invoke<StorageUse>("get_storage"),
  exportPng: (bytes: Uint8Array) => invoke<string | null>("export_png", bytes),
  exportUsage: () => invoke<string | null>("export_usage"),
  count: (event: "compare" | "preview" | "export") => void invoke("count_use", { event }).catch(() => {}),
};

/** Errors from Rust arrive as { code, message }, already written for the user. */
export const messageOf = (e: unknown) =>
  typeof e === "object" && e && "message" in e ? String((e as { message: unknown }).message) : typeof e === "string" ? e : "Something went wrong.";
