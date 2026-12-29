//! Updates of the app: a newer release is downloaded on its own and installed when the app
//! quits, or at once from the window. The app brings the engine of its release. The channel is
//! the one of `skillarium self-update --channel`.
//!
//! SKILLARIUM_NO_UPDATES turns updates off. SKILLARIUM_NO_INSTALL keeps checking and
//! downloading but never installs: a build under verification must not replace a real one.
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::thread;
use std::time::Duration;

use serde::Serialize;
use skillarium::app::{Lock, NewerApp, Result, cache_dir, create_folder, join, names_in, parent, random_id, remove_tree, timestamp, try_lock, variable};
use tauri::{AppHandle, Emitter, Manager};

use crate::operations::Operations;

const CHECK_EVERY: Duration = Duration::from_secs(4 * 60 * 60);

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    /// idle, development, disabled, checking, downloading, current, ready or error.
    state: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    percent: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    checked_at: Option<String>,
    /// False: the update is downloaded but this app never installs it.
    install: bool,
}

pub struct Updates {
    state: Mutex<UpdateState>,
    /// The downloaded installer, until it is started.
    installer: Mutex<Option<String>>,
    /// The folder of this process for downloads, once it needs one.
    folder: Mutex<Option<(String, Lock)>>,
}

impl Updates {
    pub fn new(packaged: bool) -> Self {
        // An unpacked AppImage has no file that an update could replace.
        let is_installed = packaged && (cfg!(windows) || variable("APPIMAGE").is_some());
        let state = match variable("SKILLARIUM_NO_UPDATES") {
            _ if !is_installed => "development",
            Some(_) => "disabled",
            None => "idle",
        };
        let install = variable("SKILLARIUM_NO_INSTALL").is_none();
        Self { state: Mutex::new(UpdateState { state, install, ..Default::default() }), installer: Mutex::default(), folder: Mutex::default() }
    }
}

/// The value stays usable after a panic of another call.
fn lock<T>(value: &Mutex<T>) -> MutexGuard<'_, T> {
    value.lock().unwrap_or_else(PoisonError::into_inner)
}

pub fn state(app: &AppHandle) -> UpdateState {
    lock(&app.state::<Updates>().state).clone()
}

fn publish(app: &AppHandle, change: impl FnOnce(&mut UpdateState)) {
    let next = {
        let updates = app.state::<Updates>();
        let mut state = lock(&updates.state);
        change(&mut state);
        state.clone()
    };
    // Without a window nobody needs to know.
    let _ = app.emit("update", next);
}

/// Two windows are two processes, and each keeps its own download: a folder in here belongs to
/// the process that holds the lock in it.
fn downloads() -> String {
    join(&cache_dir(), &["app-update"])
}

/// Removes the downloads of processes that ended. An installer that still runs keeps its file
/// until the next start.
fn clean() {
    for name in names_in(&downloads()).unwrap_or_default() {
        let folder = join(&downloads(), &[&name]);
        if matches!(try_lock(&join(&folder, &["lock"])), Ok(Some(_))) {
            let _ = remove_tree(&folder);
        }
    }
}

fn own_folder() -> Result<(String, Lock)> {
    let folder = join(&downloads(), &[&random_id(4)]);
    create_folder(&folder)?;
    match try_lock(&join(&folder, &["lock"]))? {
        Some(lock) => Ok((folder, lock)),
        None => own_folder(),
    }
}

/// Where this process downloads to.
fn folder(app: &AppHandle) -> Result<String> {
    let updates = app.state::<Updates>();
    let mut own = lock(&updates.folder);
    if own.is_none() {
        *own = Some(own_folder()?);
    }
    Ok(own.as_ref().map(|(folder, _)| join(folder, &["installer"])).unwrap_or_default())
}

pub fn start(app: &AppHandle) {
    if state(app).state != "idle" {
        return;
    }
    let app = app.clone();
    thread::spawn(move || {
        clean();
        // The downloads of the app before 0.9.1; its installer may still run until the next start.
        let _ = remove_tree(&join(&parent(&cache_dir()), &["agent-skills-app-updater"]));
        loop {
            check(&app);
            thread::sleep(CHECK_EVERY);
        }
    });
}

/// Looks for a newer app and downloads it. Nothing happens while a version is on its way or
/// waits for a restart: another check would only fetch it again.
pub fn check(app: &AppHandle) {
    {
        let updates = app.state::<Updates>();
        let mut state = lock(&updates.state);
        if !matches!(state.state, "idle" | "current" | "error") {
            return;
        }
        state.state = "checking";
    }
    publish(app, |_| {});
    let installed = app.package_info().version.to_string();
    match find(app, &installed) {
        Ok(true) => publish(app, |state| state.state = "ready"),
        Ok(false) => publish(app, |state| *state = UpdateState { state: "current", version: Some(installed), ..checked(state) }),
        Err(error) => publish(app, |state| *state = UpdateState { state: "error", message: Some(error.message), ..checked(state) }),
    }
}

/// What stays of a state after a check.
fn checked(state: &UpdateState) -> UpdateState {
    UpdateState { checked_at: Some(timestamp()), install: state.install, ..Default::default() }
}

/// False: there is nothing newer.
fn find(app: &AppHandle, installed: &str) -> Result<bool> {
    let Some(newer) = NewerApp::find(installed)? else { return Ok(false) };
    publish(app, |state| *state = UpdateState { state: "downloading", version: Some(newer.version.clone()), ..checked(state) });
    let installer = newer.download(&folder(app)?, &|percent| {
        if state(app).percent != Some(percent) {
            publish(app, |state| state.percent = Some(percent));
        }
    })?;
    *lock(&app.state::<Updates>().installer) = Some(installer);
    Ok(true)
}

/// Takes the downloaded installer, unless this app must not install.
fn take_installer(app: &AppHandle) -> Option<String> {
    let updates = app.state::<Updates>();
    if !lock(&updates.state).install {
        return None;
    }
    lock(&updates.installer).take()
}

/// Installs the downloaded version and starts it.
pub fn install_now(app: &AppHandle) {
    let Some(installer) = take_installer(app) else { return };
    let operations = app.state::<Operations>();
    // The installer closes the app by itself.
    operations.finish();
    match install(&installer, true) {
        Ok(()) if cfg!(windows) => app.exit(0),
        Ok(()) => app.restart(),
        Err(error) => {
            operations.resume();
            publish(app, |state| *state = UpdateState { state: "error", message: Some(error), ..checked(state) });
        }
    }
}

pub fn install_on_quit(app: &AppHandle) {
    if let Some(installer) = take_installer(app) {
        // There is no window any more to tell about a failure; the next start downloads again.
        let _ = install(&installer, false);
    }
}

/// The installer waits for the app to quit. restart: it shows its progress and starts the app.
#[cfg(windows)]
fn install(installer: &str, restart: bool) -> std::result::Result<(), String> {
    let args: &[&str] = if restart { &["/P", "/R", "/UPDATE"] } else { &["/S", "/UPDATE"] };
    std::process::Command::new(installer).args(args).spawn().map(drop).map_err(|error| error.to_string())
}

/// The new AppImage takes the place of the running one, which keeps its open file.
#[cfg(unix)]
fn install(installer: &str, _: bool) -> std::result::Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let program = variable("APPIMAGE").ok_or("APPIMAGE is not set")?;
    let incoming = format!("{program}.new");
    // The download may be on another file system.
    let copy = || {
        std::fs::copy(installer, &incoming)?;
        std::fs::set_permissions(&incoming, std::fs::Permissions::from_mode(0o755))?;
        std::fs::rename(&incoming, &program)
    };
    copy().map_err(|error: std::io::Error| format!("{error}: {program}"))
}
