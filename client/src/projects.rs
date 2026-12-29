//! Commands of the "Projects" screen and of `skillarium libraries|prefer|disconnect`.
//! Exit codes: 3 the last binding needs a global-access choice (JSON answer); 4 the binding
//! is saved but not applied (see status); 5 the synchronization conflict or the edited skill
//! changed.
use crate::bindings::{Bindings, bindings_lock};
use crate::config::{explicit_library, resolve_library};
use crate::conflicts::{read_resolution, resolve_conflicts, show_conflicts};
use crate::installer::nothing_connected;
use crate::library::git_path;
use crate::locks::wait_for_lock;
use crate::skills::{edit_skill, show_skill};
use crate::sync::set_update_policy;
use crate::system::{Output, Result};

pub const PROJECTS_USAGE: &str = "Usage: skillarium projects [--library <folder|name>] <command> ...
       skillarium projects status
       skillarium projects register <folder> | unregister <folder>
       skillarium projects bind <folder> <skill> [<library>]
       skillarium projects unbind <folder> <skill> [global|library]
       skillarium projects global <skill> on|off
       skillarium projects skill <skill> | edit <skill> <request.json>|-
       skillarium projects conflicts | resolve <request.json>|-
       skillarium projects policy <skill> auto|confirm
       skillarium projects libraries | order <library>... | prefer <skill> <library>|auto
       skillarium projects disconnect <library> [--force]
--library picks the library of skill, edit, policy, conflicts and resolve (a folder or a connected
library's name); links and bindings always cover every connected library.
Exit codes: 3 the last binding needs a global-access choice (JSON on stdout);
            4 the binding is saved but not applied (see status);
            5 the synchronization conflict or the edited skill changed; nothing was done.";

/// given: the library passed to the command, or "".
pub fn run_projects(output: &dyn Output, given: &str, args: &[String]) -> Result<i32> {
    let command = args.first().map_or("", String::as_str);
    // Number of arguments each command takes.
    let range = match command {
        "status" | "conflicts" | "libraries" => 0..=0,
        "register" | "unregister" | "resolve" | "skill" => 1..=1,
        "global" | "policy" | "prefer" | "edit" => 2..=2,
        "bind" | "unbind" => 2..=3,
        "disconnect" => 1..=2,
        "order" => 1..=20,
        _ => {
            output.err(PROJECTS_USAGE);
            return Ok(2);
        }
    };
    let rest = args.get(1..).unwrap_or_default();
    if !range.contains(&rest.len()) {
        output.err(PROJECTS_USAGE);
        return Ok(2);
    }
    let argument = |at: usize| rest.get(at).map_or("", String::as_str);
    let (first, second, third) = (argument(0), argument(1), argument(2));
    // After the last library was disconnected, listings show nothing instead of failing.
    let listing = matches!(command, "status" | "libraries");
    let repo = if listing && nothing_connected(given)? { String::new() } else { resolve_library(given)? };
    // The background client uses the same lock; wait for it instead of skipping.
    let _library = if matches!(command, "resolve" | "policy" | "edit") {
        let refusal = "Synchronization is still running; nothing changed. Retry later.";
        Some(wait_for_lock(&git_path(output, &repo, "agent-skills-sync.lock")?, refusal)?)
    } else {
        None
    };
    // Links and bindings span all libraries; their own lock comes after the library's.
    let _links = if listing || matches!(command, "conflicts" | "skill") { None } else { Some(bindings_lock()?) };
    match command {
        "policy" => return set_update_policy(output, &repo, first, second).map(|()| 0),
        "conflicts" => return show_conflicts(output, &repo),
        "skill" => return show_skill(output, &repo, first),
        "edit" => return edit_skill(output, &repo, first, second),
        _ => {}
    }
    let mut bindings = Bindings::load(output, &repo, if explicit_library(given) { &repo } else { "" })?;
    match command {
        "status" => bindings.status(),
        "libraries" => bindings.libraries(),
        "register" => bindings.register(first),
        "unregister" => bindings.unregister(first),
        "bind" => bindings.bind(first, second, third),
        "unbind" => bindings.unbind(first, second, third),
        "global" => bindings.set_global(first, second),
        "resolve" => resolve_conflicts(output, &repo, &read_resolution(output, first)?, &mut bindings),
        "order" => bindings.order(rest),
        "prefer" => bindings.prefer(first, second),
        _ => bindings.disconnect(first, second),
    }
}
