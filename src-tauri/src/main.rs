#![windows_subsystem = "windows"]

mod commands;
mod copier;
mod recover;
mod state;
mod watch;

use state::{AppState, lock};
use std::{
    sync::atomic::{AtomicU64, Ordering::Relaxed},
    time::Duration,
};
use tauri::{
    AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder,
    image::Image,
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    window::Color,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_notification::NotificationExt;

const HIDDEN: &str = "--hidden";

/// Closing the window destroys it, so nothing but this process stays in memory. Opening builds it again.
fn open_window(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        return;
    }
    // Building a window from inside an event handler can deadlock on Windows.
    let (app, label) = (app.clone(), label.to_string());
    std::thread::spawn(move || {
        let page = WebviewUrl::App(if label == "save" { "index.html#save" } else { "index.html" }.into());
        let (theme, (r, g, b)) = app.state::<AppState>().settings().theme();
        let b = WebviewWindowBuilder::new(&app, &label, page)
            .title("Onionskin")
            .decorations(false)
            .background_color(Color(r, g, b, 255))
            .initialization_script(format!("window.onionskinTheme = '{theme}'"));
        let b = if label == "save" {
            b.inner_size(420.0, 400.0).resizable(false).always_on_top(true).skip_taskbar(true).center()
        } else {
            b.inner_size(1200.0, 800.0).min_inner_size(880.0, 560.0).center()
        };
        if let Ok(w) = b.build() {
            let _ = w.set_focus();
        }
    });
}

/// Only for things that need the user, and only when they aren't already looking at the app.
fn notify_user(app: &AppHandle, title: &str, body: &str) {
    let looking = app.get_webview_window("main").is_some_and(|w| w.is_focused().unwrap_or(false));
    if !looking {
        let _ = app.notification().builder().title(title).body(body).show();
    }
}

fn set_tray_busy(app: &AppHandle, busy: bool) {
    static TURN: AtomicU64 = AtomicU64::new(0);
    let turn = TURN.fetch_add(1, Relaxed) + 1;
    let show = |app: &AppHandle, bytes: &'static [u8]| {
        if let (Some(tray), Ok(icon)) = (app.tray_by_id("tray"), Image::from_bytes(bytes)) {
            let _ = tray.set_icon(Some(icon));
        }
    };
    if busy {
        show(app, include_bytes!("../icons/tray-active.png"));
    } else {
        // Long enough to notice, and skipped if another capture has started.
        let app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(900));
            if TURN.load(Relaxed) == turn {
                show(&app, include_bytes!("../icons/tray.png"));
            }
        });
    }
}

fn apply_shortcut(app: &AppHandle, keys: &str) {
    let shortcuts = app.global_shortcut();
    let _ = shortcuts.unregister_all();
    let result = if keys.is_empty() {
        Ok(())
    } else {
        shortcuts.on_shortcut(keys, |app, _, event| {
            if event.state == ShortcutState::Pressed {
                open_window(app, "save");
            }
        })
    };
    *lock(&app.state::<AppState>().shortcut_error) =
        result.err().map(|_| format!("{keys} is already used by another app, or isn't a valid shortcut. Choose a different one."));
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| open_window(app, "main")))
        .plugin(tauri_plugin_autostart::Builder::new().arg(HIDDEN).build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            commands::scan_folder,
            commands::pick_folder,
            commands::list_projects,
            commands::add_project,
            commands::set_project_options,
            commands::relocate_project,
            commands::remove_project,
            commands::list_snapshots,
            commands::pending_changes,
            commands::save_version,
            commands::edit_note,
            commands::promote_autosave,
            commands::delete_snapshot,
            commands::read_file_at,
            commands::restore_file,
            commands::restore_version,
            commands::open_restored,
            commands::get_compare,
            commands::put_compare,
            commands::get_scene,
            commands::put_scene,
            commands::get_settings,
            commands::set_settings,
            commands::get_status,
            commands::get_storage,
            commands::export_png,
            commands::export_usage,
            commands::count_use,
            commands::get_copy_status,
            commands::check_copy_folder,
            commands::set_second_copy,
            commands::copy_now,
            commands::find_copies,
            commands::recover,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let (send, receive) = std::sync::mpsc::channel();
            let (ask, asked) = std::sync::mpsc::channel();
            app.manage(AppState::new(&commands::data_folder(&handle), send.clone(), ask));

            let menu = MenuBuilder::new(app)
                .items(&[
                    &MenuItemBuilder::with_id("open", "Open Onionskin").build(app)?,
                    &MenuItemBuilder::with_id("save", "Save a version…").build(app)?,
                ])
                .separator()
                .item(&MenuItemBuilder::with_id("quit", "Quit").build(app)?)
                .build()?;
            TrayIconBuilder::with_id("tray")
                .icon(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
                .tooltip("Onionskin")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id().as_ref() {
                    "open" => open_window(app, "main"),
                    "save" => open_window(app, "save"),
                    _ => app.exit(0),
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
                        open_window(tray.app_handle(), "main");
                    }
                })
                .build(app)?;

            apply_shortcut(&handle, &app.state::<AppState>().settings().shortcut);
            if !std::env::args().any(|a| a == HIDDEN) {
                open_window(&handle, "main");
            }
            let copying = handle.clone();
            std::thread::spawn(move || copier::run(copying, asked));
            std::thread::spawn(move || watch::run(handle, send, receive));
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Onionskin couldn't start")
        .run(|_, event| {
            // Closing the last window leaves the tray running. Only Quit carries an exit code.
            if let RunEvent::ExitRequested { api, code: None, .. } = event {
                api.prevent_exit();
            }
        });
}
