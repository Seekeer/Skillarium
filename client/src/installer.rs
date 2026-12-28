//! The hourly run and its installation: fetch and publish every connected library, bring
//! the links to the saved choices, keep the schedule on this engine.
use crate::bindings::{Bindings, bindings_lock};
use crate::config::{
    ConfiguredLibrary, configured_libraries, explicit_library, is_library, libraries_configured, new_library_name, origin_of, preferred_libraries,
    resolve_library, write_config,
};
use crate::fail;
use crate::library::{git_path, is_skill_name, skill_folder};
use crate::links::{create_link, global_links, link_target, replace_link};
use crate::locks::{Lock, try_lock};
use crate::schedule::{install_sync, repair_sync};
use crate::sync::{sync_repository, write_sync_status};
use crate::system::{Output, Result, canonical_path, exists, is_file, is_folder, is_present, join, names_in, path_key, same_path};

#[derive(Clone, Copy, PartialEq)]
pub enum Mode {
    Install,
    Sync,
    Link,
}

pub fn library_lock(output: &dyn Output, repo: &str) -> Result<Option<Lock>> {
    try_lock(&git_path(output, repo, "agent-skills-sync.lock")?)
}

/// Nothing is connected any more, unlike a machine that never was.
pub fn nothing_connected(given: &str) -> Result<bool> {
    Ok(!explicit_library(given) && libraries_configured()? && configured_libraries()?.is_empty())
}

/// Fetches and publishes one library; false: another run is doing it.
fn sync_library(output: &dyn Output, repo: &str) -> Result<bool> {
    // Git may refuse the clone already here.
    let Some(_lock) = library_lock(output, repo)? else {
        output.out(&format!("Another sync of {repo} is running; skipped."));
        return Ok(false);
    };
    sync_repository(output, repo)?;
    write_sync_status(output, repo, None);
    Ok(true)
}

/// Whether a link leads into client/skills of some copy of the engine.
fn is_builtin(target: &str, name: &str) -> bool {
    let skill = join(std::path::MAIN_SEPARATOR_STR, &["client", "skills", name]);
    path_key(target).ends_with(&path_key(&skill))
}

/// Links one skill of the engine; false: it is linked already.
fn link_builtin(link: &str, name: &str, target: &str) -> Result<bool> {
    match link_target(link) {
        Some(found) if same_path(&found, target) => return Ok(false),
        Some(found) if !exists(&found) || is_builtin(&found, name) => replace_link(link, target, &found)?,
        None if !is_present(link) => create_link(link, target)?,
        _ => fail!("CONFLICT (kept): {link}"),
    }
    Ok(true)
}

/// Skills of the engine itself (client/skills/<name>), linked through the engine path so
/// they follow its updates. A library skill of the same name wins; a link left dangling by a
/// skill the library dropped, or one into another engine copy, is replaced.
fn link_builtin_skills(output: &dyn Output, engine: &str, repo: &str, bindings: &Bindings) -> Result<bool> {
    let root = join(engine, &["client", "skills"]);
    let mut ok = true;
    for name in if is_folder(&root) { names_in(&root)? } else { Vec::new() } {
        let target = join(&root, &[&name]);
        if !is_skill_name(&name) || !is_file(&join(&target, &["SKILL.md"])) || exists(&skill_folder(repo, &name)) || bindings.has_skill(&name) {
            continue;
        }
        for link in global_links(&name) {
            match link_builtin(&link, &name, &target) {
                Ok(false) => {}
                Ok(true) => output.out(&format!("LINKED: {link}")),
                Err(error) => {
                    output.warn(&error.message);
                    ok = false;
                }
            }
        }
    }
    Ok(ok)
}

pub fn run_installer(output: &dyn Output, engine: &str, mode: Mode, given: &str) -> Result<i32> {
    if mode != Mode::Install && nothing_connected(given)? {
        output.out("No library is connected; nothing to sync.");
        return Ok(0);
    }
    let repo = resolve_library(given)?;
    // Without an explicit library a synchronization covers every connected library. A
    // disconnected one must not come back through a run that only started with it.
    let explicit = explicit_library(given);
    let mut failed = false;
    if mode != Mode::Link {
        let mut targets = if explicit { vec![repo.clone()] } else { Vec::new() };
        for item in if explicit { Vec::new() } else { configured_libraries()? } {
            if is_library(&item.path) {
                targets.push(canonical_path(&item.path)?);
            } else {
                output.warn(&format!("Library {} is unavailable: {}", item.name, item.path));
                failed = true;
            }
        }
        for target in targets {
            match sync_library(output, &target) {
                // The one library given to this command is being synced by another run, which also links.
                Ok(false) if explicit => return Ok(0),
                Ok(_) => {}
                // Its failure is recorded without stopping the others.
                Err(error) => {
                    output.warn(&format!("{error} ({target})"));
                    write_sync_status(output, &target, Some(&error.message));
                    failed = true;
                }
            }
        }
    }
    let lock = bindings_lock()?;
    let mut configured = configured_libraries()?;
    let is_connected = |item: &ConfiguredLibrary| is_library(&item.path) && canonical_path(&item.path).is_ok_and(|path| same_path(&path, &repo));
    let mut connected = configured.iter().any(is_connected);
    if mode == Mode::Install && explicit && !connected {
        // A library installed by hand joins the connected ones, so the schedule needs no
        // argument and keeps syncing all of them.
        let name = new_library_name(&repo, configured.iter().map(|item| item.name.as_str()))?;
        output.out(&format!("CONNECTED: {repo} as {name}"));
        configured.push(ConfiguredLibrary { name, path: repo.clone(), url: origin_of(&repo)? });
        write_config(&configured, &preferred_libraries()?)?;
        connected = true;
    }
    let mut bindings = Bindings::load(output, &repo, if explicit { &repo } else { "" })?;
    if !bindings.apply()? {
        output.warn("Some skill links could not be applied; existing files were preserved.");
        failed = true;
    }
    if !link_builtin_skills(output, engine, &repo, &bindings)? {
        output.warn("Some built-in skills could not be linked; existing files were preserved.");
        failed = true;
    }
    drop(lock);
    if failed {
        fail!("Synchronization incomplete; existing files were preserved.");
    }
    match mode {
        Mode::Install => install_sync(output, engine, if connected { "" } else { &repo })?,
        // A sync of a library given only to this command must not narrow the schedule to it.
        Mode::Sync if connected => repair_sync(output, engine)?,
        _ => {}
    }
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skills_of_another_engine_copy() {
        for (folders, expected) in [(["engine", "client", "skills", "a"], true), (["engine", "myclient", "skills", "a"], false),
            (["engine", "client", "skills", "b"], false), (["client", "skills", "x", "a"], false)] {
            assert_eq!(is_builtin(&join(std::path::MAIN_SEPARATOR_STR, &folders), "a"), expected, "{folders:?}");
        }
    }
}
