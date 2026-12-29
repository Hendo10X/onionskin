/// The whole list of what the interface may ask for. Anything else is refused.
const COMMANDS: &[&str] = &[
    "scan_folder", "pick_folder", "list_projects", "add_project", "set_project_options", "relocate_project", "remove_project",
    "list_snapshots", "pending_changes", "save_version", "edit_note", "promote_autosave", "delete_snapshot",
    "read_file_at", "restore_file", "restore_version", "open_restored",
    "get_compare", "put_compare", "get_scene", "put_scene",
    "get_settings", "set_settings", "get_status", "get_storage", "export_png", "export_usage", "count_use",
    "get_copy_status", "check_copy_folder", "set_second_copy", "copy_now", "find_copies", "recover",
];

fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("failed to prepare the app manifest");
}
