//! The app: a window (../renderer) over the client, which runs in this process.
#![windows_subsystem = "windows"]

mod invocation;
mod libraries;
mod requests;
mod updates;

use skillarium::app::{Terminal, deploy_bundled_engine, engine_home, join, version_of};
use tauri::window::Color;
use tauri::{App, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// The engine this app works with.
pub struct Engine {
    /// False in a development run: the engine is the repository.
    pub packaged: bool,
    /// The folder schedules and links go through.
    pub folder: String,
}

/// The app carries an engine that becomes current, unless a newer one is installed: schedules
/// and the skillarium command run it. When its client cannot start here, the older one stays.
fn find_engine(app: &App) -> tauri::Result<Engine> {
    let resources = app.path().resource_dir()?.to_string_lossy().into_owned();
    // Not every program that gets this path understands the \\?\ form of Windows.
    let carried = join(resources.strip_prefix(r"\\?\").unwrap_or(&resources), &["engine"]);
    if version_of(&carried).is_none() {
        return Ok(Engine { packaged: false, folder: join(env!("CARGO_MANIFEST_DIR"), &["..", ".."]) });
    }
    if let Err(error) = deploy_bundled_engine(&Terminal, &carried, &engine_home()) {
        eprintln!("{error}");
    }
    let current = join(&engine_home(), &["current"]);
    Ok(Engine { packaged: true, folder: if version_of(&current).is_some() { current } else { carried } })
}

fn open_window(app: &App) -> tauri::Result<()> {
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("Skillarium — скиллы в проектах")
        .inner_size(1180.0, 760.0)
        .min_inner_size(720.0, 480.0)
        .background_color(Color(0xf4, 0xf5, 0xfb, 0xff));
    // The profile of the environment, like every other folder of Skillarium.
    #[cfg(windows)]
    let window = window.data_directory(join(&skillarium::app::local_app_data(), &[&app.config().identifier]).into());
    window.build().map(drop)
}

fn main() {
    // WebKitGTK draws nothing with some graphics drivers otherwise.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // SAFETY: no other thread exists yet.
        unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            requests::about, requests::check_update, requests::connect, requests::default_folder, requests::install_update, requests::library,
            requests::pick_folder, requests::projects, requests::update_state, requests::use_library,
        ])
        .setup(|app| {
            let engine = find_engine(app)?;
            app.manage(updates::Updates::new(engine.packaged));
            app.manage(engine);
            open_window(app)?;
            updates::start(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the app starts")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                updates::install_on_quit(app);
            }
        });
}
