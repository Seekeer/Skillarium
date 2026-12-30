//! Windows: a minimized window leaves the taskbar for an icon next to the clock.
use tauri::menu::MenuBuilder;
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Window, WindowEvent, include_image};

const ID: &str = "main";

pub fn follow(window: &Window, event: &WindowEvent) {
    match event {
        WindowEvent::Resized(_) if window.is_minimized().unwrap_or(false) && window.is_visible().unwrap_or(false) => {
            // Without the icon nothing would bring the window back.
            if show_icon(window).is_ok() {
                let _ = window.hide();
            }
        }
        // The app may outlive its window, see main.rs; the icon has nothing to open then.
        WindowEvent::Destroyed => hide_icon(window.app_handle()),
        _ => {}
    }
}

/// One icon for the whole life of the app: Windows remembers by its number whether the user
/// wants it next to the clock or behind the arrow.
fn show_icon(window: &Window) -> tauri::Result<()> {
    let app = window.app_handle();
    if let Some(icon) = app.tray_by_id(ID) {
        return icon.set_visible(true);
    }
    let menu = MenuBuilder::new(app).text("open", "Открыть").text("quit", "Выход").build()?;
    // The drawing for 16 pixels is a separate one.
    let small = window.scale_factor()? <= 1.0;
    let image = if small { include_image!("../../assets/brand/png/skillarium-icon-16.png") } else { include_image!("../../assets/brand/png/skillarium-icon-32.png") };
    TrayIconBuilder::with_id(ID)
        .icon(image)
        .tooltip("Skillarium")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|icon, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                open(icon.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => open(app),
            "quit" => quit(app),
            _ => {}
        })
        .build(app)
        .map(drop)
}

fn hide_icon(app: &AppHandle) {
    if let Some(icon) = app.tray_by_id(ID) {
        let _ = icon.set_visible(false);
    }
}

fn open(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    hide_icon(app);
}

/// The same as closing the window: a running command comes to its end, an update is installed.
fn quit(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.close();
    }
}
