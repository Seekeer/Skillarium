//! The app: a window (../renderer) over the client, which runs in this process.
#![windows_subsystem = "windows"]

mod invocation;
mod libraries;
mod operations;
mod requests;
#[cfg(windows)]
mod tray;
mod updates;

use skillarium::app::{Result, Terminal, deploy_bundled_engine, engine_home, join, resolve, version_of};
use operations::Operations;
use tauri::window::Color;
use tauri::{App, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder};

/// The archive this app carries, see build.rs; empty in a development build.
const CARRIED: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/engine"));

/// The engine this app works with: the installed one, or the repository of a development build.
pub struct Engine {
    pub packaged: bool,
    /// The folder schedules and links go through.
    pub folder: String,
}

impl Engine {
    fn find() -> Self {
        if CARRIED.is_empty() {
            return Self { packaged: false, folder: resolve(concat!(env!("CARGO_MANIFEST_DIR"), "/../..")) };
        }
        let engine = Self { packaged: true, folder: join(&engine_home(), &["current"]) };
        // An older engine stays when the client of the carried one cannot start here.
        if let Err(error) = engine.deploy() {
            eprintln!("{error}");
        }
        engine
    }

    /// The engine of the app becomes current, unless a newer one is installed: schedules and the
    /// skillarium command run it.
    fn deploy(&self) -> Result<()> {
        deploy_bundled_engine(&Terminal, CARRIED, &engine_home())
    }

    /// A library is connected to schedules, which need an engine: brings it, or tells why not.
    pub fn require(&self) -> Result<()> {
        if self.packaged && version_of(&self.folder).is_none() { self.deploy() } else { Ok(()) }
    }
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
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.on_window_event(tray::follow);
    builder
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            requests::about, requests::check_update, requests::connect, requests::default_folder, requests::install_update, requests::library,
            requests::pick_folder, requests::projects, requests::update_state, requests::use_library,
        ])
        .setup(|app| {
            let engine = Engine::find();
            app.manage(updates::Updates::new(engine.packaged));
            app.manage(Operations::default());
            app.manage(engine);
            open_window(app)?;
            updates::start(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the app starts")
        .run(|app, event| match event {
            // The window is gone already; the app goes on until its commands have ended.
            RunEvent::ExitRequested { api, code, .. } if app.state::<Operations>().are_running() => {
                api.prevent_exit();
                let app = app.clone();
                std::thread::spawn(move || {
                    app.state::<Operations>().finish();
                    app.exit(code.unwrap_or(0));
                });
            }
            RunEvent::Exit => {
                app.state::<Operations>().finish();
                updates::install_on_quit(app);
            }
            _ => {}
        });
}
