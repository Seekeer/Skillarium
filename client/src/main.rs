//! Entry point of the client: one program without dependencies, started from client/dist of
//! an engine folder.
use std::process::ExitCode;

use serde_json::{Value, json};

use system::{Collected, Failure, Output, Result, Terminal, base_name, is_folder, join, parent, resolve, text_of, variable};

mod add;
mod archive;
mod bindings;
mod cli;
mod config;
mod conflicts;
mod connect;
mod engine;
mod git;
mod hosting;
mod http;
mod installer;
mod library;
mod links;
mod locks;
mod options;
#[cfg_attr(windows, path = "os_windows.rs")]
#[cfg_attr(unix, path = "os_unix.rs")]
mod os;
mod projects;
mod proposals;
mod schedule;
mod source;
mod sync;
mod system;
mod terminal;

/// The folder of this program's engine, spelled as it was called: schedules and links must
/// keep following "current". Linux resolves that link in the path it gives, but not in the
/// name the program was started by.
fn engine_folder() -> String {
    if let Some(folder) = variable("SKILLARIUM_ENGINE") {
        return resolve(&folder);
    }
    let called = std::env::args().next().filter(|name| cfg!(unix) && name.contains('/'));
    let program = called.unwrap_or_else(|| std::env::current_exe().map(|path| text_of(&path)).unwrap_or_default());
    parent(&parent(&parent(&resolve(&program))))
}

/// PowerShell 5.1 breaks quotes and trailing backslashes of arguments it hands to a program,
/// so its launcher passes them in this variable.
fn command_line() -> Result<Vec<String>> {
    match std::env::var("SKILLARIUM_ARGUMENTS") {
        Ok(passed) => serde_json::from_str(&passed).map_err(|_| Failure::new("Invalid SKILLARIUM_ARGUMENTS.")),
        Err(_) => Ok(std::env::args_os().skip(1).map(|item| item.to_string_lossy().into_owned()).collect()),
    }
}

/// One plain line for a person and for the app.
fn run(output: &dyn Output, engine: &str, args: Result<Vec<String>>) -> i32 {
    args.and_then(|args| cli::run_command(output, engine, &args)).unwrap_or_else(|error| {
        output.err(&format!("ERROR: {error}"));
        error.code
    })
}

fn main() -> ExitCode {
    #[cfg(windows)]
    os::silence_error_windows();
    let engine = engine_folder();
    let args = command_line();
    // The app wants one JSON document instead of text for a person.
    let for_app = variable("SKILLARIUM_ANSWER").as_deref() == Some("json");
    let home = parent(&engine);
    // SAFETY: no other thread exists yet.
    unsafe {
        for name in ["SKILLARIUM_ARGUMENTS", "SKILLARIUM_ANSWER", "SKILLARIUM_ENGINE"] {
            std::env::remove_var(name);
        }
        // An engine installed elsewhere (SKILLARIUM_HOME) stays there when a schedule runs it.
        if variable("SKILLARIUM_HOME").is_none() && base_name(&engine) == "current" && is_folder(&join(&home, &["versions"])) {
            std::env::set_var("SKILLARIUM_HOME", &home);
        }
    }
    let code = if for_app {
        let output = Collected::default();
        let code = run(&output, &engine, args);
        let (messages, value): (Vec<String>, Value) = (output.messages.take(), output.value.take());
        Terminal.json(json!({ "code": code, "json": value, "messages": messages }));
        code
    } else {
        run(&Terminal, &engine, args)
    };
    ExitCode::from(u8::try_from(code).unwrap_or(1))
}
