//! The skillarium command. Schedules, the server and the app before 1.0 call it through files
//! they know (install.*, projects.*, scripts/setup-client.*), with the options of the native
//! clients: -Mode Sync and --sync-only mean the same here.
use std::process::Command;

use crate::add::{ADD_USAGE, add};
use crate::config::resolve_library;
use crate::connect::{ConnectOptions, connect};
use crate::engine::{deploy_bundled_engine, engine_home, install, installed_engine, rollback, self_update, show_engine_status, version_of};
use crate::fail;
use crate::installer::{Mode, library_lock, run_installer};
use crate::options::{parse_options, split_library};
use crate::projects::run_projects;
use crate::proposals::{STRATEGIES, approve_update, list_updates, resolve_update, review_update, show_library_status};
use crate::regex;
use crate::schedule::{install_updates, uninstall_sync, uninstall_updates};
use crate::sync::set_update_policy;
use crate::system::{Failure, Output, Result, WINDOWS, join};

const USAGE: &str = "Usage: skillarium <command>
  status                         engine version, channel, library format and mode
  sync                           fetch and publish the connected libraries now
  self-update [--channel C]      install the newest release of the channel (stable|beta)
  rollback                       return to the previous version and skip the current one
  install [--version V] [--channel C]
                                 install a release (first installation or a fixed version)
  enable-updates | disable-updates
                                 hourly self-update (machines without the app)
{server}  client ...                     connect a library; another URL adds one more (see: skillarium client --help)
  libraries                      connected libraries, their order, sync state and name conflicts
  libraries order <library>...   put these libraries first: an earlier one wins a skill name
  prefer <skill> <library>|auto  take this library's copy of a skill on this machine
  disconnect <library> [--force] remove a library's links and connection; its clone stays
  updates                        pending updates of external skills and conflicts
                                 (updates, review, approve, resolve, policy, add take
                                 --library <name>; default: the first library)
  review <skill>                 what an update changes (diff, versions, conflict copy)
  approve <skill> <commit>       accept exactly the reviewed result
  resolve <skill> <commit> keep-ours|take-upstream|merged
                                 settle a conflict
  policy <skill> auto|confirm    take compatible updates automatically or confirm each
  add <folder|link> [--policy auto|confirm]
                                 add a skill: an own folder, or a link to a repository,
                                 a skill folder or its SKILL.md (see: skillarium add --help)
  projects ...                   skills of single projects (see: skillarium projects)";

const CLIENT_USAGE: &str = "Usage: skillarium client --library <url> [--path <folder>] [--name <name>] [--token-file <file>]
                         [--machine <name>] [--no-app] [--no-schedule] [--no-launch]
Connects this machine to a skill library: https://host/owner/name.git. Asks for the Gitea
token unless --token-file gives it. Another URL adds one more library; repeating a connected
one repairs its connection.";

fn usage() -> String {
    let server = "  server ...                     set up the library server (see: skillarium server --help)\n";
    USAGE.replace("{server}", if WINDOWS { "" } else { server })
}

fn text_of(argument: Option<&String>) -> &str {
    argument.map_or("", String::as_str)
}

// --- Commands of one library -----------------------------------------------------------------

/// Commands that work with the updates of external skills, and their arguments.
fn update_arguments(command: &str) -> Option<&'static [&'static str]> {
    Some(match command {
        "updates" | "library-status" => &[],
        "review" => &["skill"],
        "approve" => &["skill", "commit"],
        "resolve" => &["skill", "commit", "strategy"],
        "policy" => &["skill", "auto|confirm"],
        _ => return None,
    })
}

fn run_updates(output: &dyn Output, command: &str, library: &str, args: &[String]) -> Result<i32> {
    let names = update_arguments(command).unwrap_or_default();
    if args.len() != names.len() {
        let names: String = names.iter().map(|name| format!(" <{name}>")).collect();
        return Err(Failure::usage(format!("Usage: skillarium {command}{names}")));
    }
    let (skill, commit, strategy) = (text_of(args.first()), text_of(args.get(1)), text_of(args.get(2)));
    if command == "resolve" && !STRATEGIES.contains(&strategy) {
        return Err(Failure::usage("The strategy is keep-ours, take-upstream or merged."));
    }
    let repo = resolve_library(library)?;
    let Some(_lock) = library_lock(output, &repo)? else {
        output.out("Another sync is running; skipped.");
        return Ok(0);
    };
    match command {
        "updates" => list_updates(output, &repo),
        "review" => review_update(output, &repo, skill),
        "approve" => approve_update(output, &repo, skill, commit),
        "resolve" => resolve_update(output, &repo, skill, commit, strategy),
        "policy" => set_update_policy(output, &repo, skill, commit),
        _ => show_library_status(output, &repo),
    }?;
    Ok(0)
}

/// install.sh and install.ps1: --sync-only or -Mode Sync, --review <skill> or -Mode Review -Skill <skill>.
fn run_legacy_installer(output: &dyn Output, engine: &str, args: &[String]) -> Result<i32> {
    let (library, rest) = split_library(args)?;
    let mut mode = "install".to_string();
    let mut positional = Vec::new();
    if rest.iter().any(|item| regex!("(?i)^-(Mode|Skill|Commit|Strategy|Policy)$").is_match(item)) {
        let parsed = parse_options(&rest, &["mode", "skill", "commit", "strategy", "policy"], &[])?;
        if parsed.has("mode") {
            mode = parsed.value("mode").to_lowercase();
        }
        positional.extend(["skill", "commit", "strategy", "policy"].iter().filter_map(|name| parsed.values.get(*name)).cloned());
    } else if let Some((first, others)) = rest.split_first() {
        mode = first.trim_start_matches("--").trim_end_matches("-only").to_string();
        positional.extend_from_slice(others);
    }
    if mode != "library-status" && update_arguments(&mode).is_some() {
        return run_updates(output, &mode, &library, &positional);
    }
    if !positional.is_empty() {
        return Err(Failure::usage(format!("Unexpected arguments: {}", positional.join(" "))));
    }
    let mode = match mode.as_str() {
        "status" => return run_updates(output, "library-status", &library, &[]),
        "uninstall" => return uninstall_sync(output).map(|()| 0),
        "install" => Mode::Install,
        "sync" => Mode::Sync,
        "link" => Mode::Link,
        _ => return Err(Failure::usage(format!("Unknown mode: {mode}"))),
    };
    run_installer(output, engine, mode, &library)
}

/// engine: found, or installed, only once the arguments make sense.
fn run_client(output: &dyn Output, engine: impl FnOnce() -> Result<String>, args: &[String]) -> Result<i32> {
    let switches = ["noapp", "noschedule", "notimers", "nolaunch", "fromapp", "help", "h"];
    let parsed = parse_options(args, &["library", "path", "name", "tokenfile", "machine"], &switches)?;
    if parsed.has("help") || parsed.has("h") {
        output.out(CLIENT_USAGE);
        return Ok(0);
    }
    if !parsed.has("library") || !parsed.positional.is_empty() {
        output.err(CLIENT_USAGE);
        return Ok(2);
    }
    let options = ConnectOptions {
        library: parsed.value("library"),
        path: parsed.value("path"),
        name: parsed.value("name"),
        token_file: parsed.value("tokenfile"),
        machine: parsed.value("machine"),
        no_app: parsed.has("noapp"),
        no_schedule: parsed.has("noschedule") || parsed.has("notimers"),
        no_launch: parsed.has("nolaunch"),
        from_app: parsed.has("fromapp"),
    };
    connect(output, &engine()?, &options)?;
    Ok(0)
}

fn no_arguments(args: &[String], usage: &str) -> Result<()> {
    if args.is_empty() { Ok(()) } else { Err(Failure::usage(format!("Usage: skillarium {usage}"))) }
}

/// The installed engine.
fn require_engine() -> Result<String> {
    installed_engine().ok_or_else(|| Failure::new("Skillarium is not installed: skillarium install."))
}

/// Commands that set up a machine install the engine first.
fn engine_or_install(output: &dyn Output) -> Result<String> {
    if installed_engine().is_none() {
        install(output, "", "")?;
    }
    require_engine()
}

/// engine: the folder this client runs from, spelled as it was called (…/current/…).
pub fn run_command(output: &dyn Output, engine: &str, args: &[String]) -> Result<i32> {
    let (command, rest) = args.split_first().map_or(("help", args), |(command, rest)| (command.as_str(), rest));
    let is_help = |item: &String| regex!("(?i)^--?h(elp)?$").is_match(item);
    match command {
        "--version" => output.out(&version_of(engine).unwrap_or_else(|| "development".into())),
        "status" => {
            no_arguments(rest, "status")?;
            show_engine_status(output)?;
        }
        "install" => {
            let parsed = parse_options(rest, &["version", "channel"], &[])?;
            no_arguments(&parsed.positional, "install [--version V] [--channel stable|beta]")?;
            install(output, parsed.value("version"), parsed.value("channel"))?;
        }
        "self-update" => {
            let parsed = parse_options(rest, &["channel"], &[])?;
            no_arguments(&parsed.positional, "self-update [--channel stable|beta]")?;
            self_update(output, parsed.value("channel"))?;
        }
        "rollback" => {
            no_arguments(rest, "rollback")?;
            rollback(output)?;
        }
        "enable-updates" => {
            no_arguments(rest, "enable-updates")?;
            install_updates(output, &engine_home())?;
        }
        "disable-updates" => {
            no_arguments(rest, "disable-updates")?;
            uninstall_updates(output)?;
        }
        "server" if !WINDOWS => {
            let script = join(&engine_or_install(output)?, &["server", "setup.sh"]);
            return match Command::new("bash").arg(script).args(rest).status() {
                Ok(status) => Ok(status.code().unwrap_or(1)),
                Err(error) => fail!("Cannot run bash: {error}"),
            };
        }
        "client" => return run_client(output, || engine_or_install(output), rest),
        "sync" => {
            let (library, others) = split_library(rest)?;
            no_arguments(&others, "sync [--library <name>]")?;
            return run_installer(output, &require_engine()?, Mode::Sync, &library);
        }
        "libraries" => {
            if !rest.is_empty() && (rest[0] != "order" || rest.len() < 2) {
                return Err(Failure::usage("Usage: skillarium libraries [order <library>...]"));
            }
            require_engine()?;
            return run_projects(output, "", if rest.is_empty() { args } else { rest });
        }
        "prefer" | "disconnect" => {
            let is_right = if command == "prefer" { rest.len() == 2 } else { (1..=2).contains(&rest.len()) };
            if !is_right {
                let usage = if command == "prefer" { "prefer <skill> <library>|auto" } else { "disconnect <library> [--force]" };
                return Err(Failure::usage(format!("Usage: skillarium {usage}")));
            }
            require_engine()?;
            return run_projects(output, "", args);
        }
        "updates" | "review" | "approve" | "resolve" | "policy" => {
            require_engine()?;
            let (library, rest) = split_library(rest)?;
            return run_updates(output, command, &library, &rest);
        }
        "add" if rest.is_empty() || rest.iter().any(is_help) => {
            output.out(ADD_USAGE);
            return Ok(if rest.is_empty() { 2 } else { 0 });
        }
        "add" => return add(output, &engine_or_install(output)?, rest),
        "projects" => {
            let (library, rest) = split_library(rest)?;
            return run_projects(output, &library, &rest);
        }
        // The files schedules and older apps call; they work with the engine they belong to.
        "legacy-install" => return run_legacy_installer(output, engine, rest),
        "legacy-client" => return run_client(output, || Ok(engine.to_string()), rest),
        // The app starts the engine it carries with this.
        "deploy-bundled" => deploy_bundled_engine(output, engine, &engine_home())?,
        _ if command == "help" || is_help(&args[0]) => output.out(&usage()),
        _ => {
            output.err(&usage());
            return Ok(2);
        }
    }
    Ok(0)
}
