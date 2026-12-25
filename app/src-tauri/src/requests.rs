//! What the window may ask for (../renderer/src/api.ts). It never touches files or processes
//! itself: every change of files and Git is a command of the client.
use serde::Deserialize;
use serde_json::{Value, json};
use skillarium::app::{Answer, call, channel_of, engine_home, home_dir, is_library, join, version_of};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::Engine;
use crate::invocation::add_invocation;
use crate::libraries::{Selection, choose, forget_lost_choice, selection};
use crate::operations::Operations;
use crate::updates::{self, UpdateState};

type Reply<T> = Result<T, String>;

/// Git and the network take their time: never on the threads of the window.
async fn work<T: Send + 'static>(action: impl FnOnce() -> T + Send + 'static) -> Reply<T> {
    tauri::async_runtime::spawn_blocking(action).await.map_err(|error| error.to_string())
}

/// A command of the client: the app does not end while it runs.
async fn operation(app: AppHandle, action: impl FnOnce(&Engine) -> Answer + Send + 'static) -> Reply<Answer> {
    work(move || match app.state::<Operations>().begin() {
        Some(_running) => action(&app.state::<Engine>()),
        None => refusal(1, vec!["Приложение закрывается.".into()]),
    })
    .await
}

fn refusal(code: i32, messages: Vec<String>) -> Answer {
    Answer { code, json: Value::Null, messages }
}

// --- Which library ------------------------------------------------------------------------------

#[tauri::command]
pub async fn library() -> Reply<Selection> {
    work(selection).await
}

/// A folder instead of the connected libraries, or none of them any more; false: it is no library.
#[tauri::command]
pub async fn use_library(folder: Option<String>) -> Reply<bool> {
    if folder.as_deref().is_some_and(|folder| !is_library(folder)) {
        return Ok(false);
    }
    choose(folder.as_deref()).map(|()| true).map_err(|error| error.message)
}

#[tauri::command]
pub async fn pick_folder(window: WebviewWindow, title: String) -> Reply<Option<String>> {
    let dialog = window.dialog().file().set_title(title).set_parent(&window);
    let picked = work(move || dialog.blocking_pick_folder()).await?;
    Ok(picked.and_then(|folder| folder.into_path().ok()).map(|folder| folder.to_string_lossy().into_owned()))
}

#[tauri::command]
pub fn default_folder() -> String {
    join(&home_dir(), &["Skillarium", "library"])
}

#[derive(Deserialize)]
pub struct ConnectRequest {
    url: String,
    token: String,
    folder: String,
    name: String,
}

/// What is wrong with the form of a connection.
fn problems(url: &str, token: &str, folder: &str, name: &str) -> Vec<String> {
    let mut problems = Vec::new();
    let address = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://")).unwrap_or_default().trim_end_matches('/');
    let is_address = address.split('/').count() >= 3 && address.split('/').all(|part| !part.is_empty());
    if !is_address || url.contains(char::is_whitespace) || url.contains('@') {
        problems.push("Адрес библиотеки — ссылка вида https://сервер/владелец/репозиторий.git, без пробелов.".into());
    }
    if token.is_empty() || token.contains(char::is_whitespace) {
        problems.push("Токен — одна строка без пробелов.".into());
    }
    if !folder.is_empty() && !std::path::Path::new(folder).is_absolute() {
        problems.push(format!("Папка должна быть полным путём, например {}.", default_folder()));
    }
    if name.starts_with(['.', '_', '-']) || !name.bytes().all(|letter| letter.is_ascii_alphanumeric() || b"._-".contains(&letter)) {
        problems.push("Имя библиотеки — латинские буквы, цифры, точка, дефис или подчёркивание, без пробелов.".into());
    }
    problems
}

/// The same steps as `skillarium client`, without downloading the app again: the first
/// library, or one more added to the end of the connected ones.
#[tauri::command]
pub async fn connect(app: AppHandle, request: ConnectRequest) -> Reply<Answer> {
    operation(app, move |engine| {
        let [url, token, folder, name] = [&request.url, &request.token, &request.folder, &request.name].map(|text| text.trim());
        let problems = problems(url, token, folder, name);
        if !problems.is_empty() {
            return refusal(2, problems);
        }
        if let Err(error) = engine.require() {
            return refusal(1, vec![format!("ERROR: {error}")]);
        }
        let mut args = vec!["legacy-client", "--from-app", "--library", url, "--token-file", "-"];
        for (option, value) in [("--path", folder), ("--name", name)] {
            if !value.is_empty() {
                args.extend([option, value]);
            }
        }
        let mut answer = call(&engine.folder, &args, token);
        if answer.code == 0 && let Err(error) = forget_lost_choice() {
            answer.messages.push(error.message);
        }
        answer
    })
    .await
}

// --- Commands of the client ------------------------------------------------------------------------

/// `skillarium projects <args>`. library: the folder of the one library the command is about;
/// input: what the command reads instead of standard input.
#[tauri::command]
pub async fn projects(app: AppHandle, args: Vec<String>, library: Option<String>, input: Option<String>) -> Reply<Answer> {
    operation(app, move |engine| {
        let found = selection();
        let Some(base) = found.base else { return refusal(1, vec!["Библиотека скиллов не подключена.".into()]) };
        // Connected libraries need no argument: an explicit one would bring back a library that a
        // disconnect running at the same time removes. Only a chosen folder has to be passed on.
        let library = library.or_else(|| (!found.source.is_empty()).then_some(base));
        let mut words = vec!["projects"];
        words.extend(library.iter().flat_map(|library| ["--library", library]));
        words.extend(args.iter().map(String::as_str));
        let mut answer = call(&engine.folder, &words, input.as_deref().unwrap_or_default());
        if args == ["status"] {
            add_invocation(&mut answer.json);
        }
        answer
    })
    .await
}

// --- The app itself -----------------------------------------------------------------------------------

#[tauri::command]
pub fn about(app: AppHandle, engine: State<Engine>) -> Value {
    json!({
        "app": app.package_info().version.to_string(),
        "packaged": engine.packaged,
        "engine": { "path": engine.folder, "version": version_of(&engine.folder) },
        "channel": channel_of(&engine_home()),
    })
}

#[tauri::command]
pub fn update_state(app: AppHandle) -> UpdateState {
    updates::state(&app)
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Reply<UpdateState> {
    work(move || {
        updates::check(&app);
        updates::state(&app)
    })
    .await
}

#[tauri::command]
pub async fn install_update(app: AppHandle) -> Reply<()> {
    work(move || updates::install_now(&app)).await
}

#[cfg(test)]
mod tests {
    use super::problems;

    #[test]
    fn the_form_of_a_connection() {
        let folder = if cfg!(windows) { "C:\\skills" } else { "/skills" };
        for url in ["https://host/owner/skills.git", "http://127.0.0.1:9/owner/skills", "https://host/git/owner/skills.git"] {
            assert!(problems(url, "secret", folder, "team-1").is_empty(), "{url}");
        }
        for url in ["", "host/owner/skills", "https://host/skills", "https://host//skills", "https://user@host/owner/skills", "https://host/own er/skills"] {
            assert_eq!(problems(url, "secret", "", "").len(), 1, "{url}");
        }
        assert_eq!(problems("https://host/owner/skills", "a b", "skills", "моя").len(), 3);
        assert_eq!(problems("", "", "", "-x").len(), 3);
    }
}
