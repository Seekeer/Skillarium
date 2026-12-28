//! Synchronization of one library: local edits of skills are committed under the service
//! identity, merged with the shared branch in a disposable worktree and published through a
//! proposal branch and a pull request. The main branch is never pushed; rebase, reset and
//! force-push are never used.
use std::collections::HashSet;
use std::fs;

use serde::{Deserialize, Serialize};

use crate::git::{Options, QUIET, git, git_agrees, git_lines, git_paths, git_with};
use crate::hosting::Hosting;
use crate::library::{
    Registry, assert_format, assert_writable, check_skill, clone_id, git_as_service, git_folder, git_path, in_worktree, is_automatic, is_local,
    machine_name, skill_folder, tree_hash,
};
use crate::links::{LinkState, create_link, global_links, link_state, link_target, replace_link};
use crate::system::{
    At, Failure, Output, Result, Silent, base_name, cache_dir, copy_tree, create_folder, exists, is_file, is_folder, join, parent, random_id,
    read_text, remove_tree, rename, same_path, timestamp, write_file,
};
use crate::{fail, regex};

pub const CLIENT_TRAILER: &str = "Agent-Skills-Client: 1";

/// A Git command that talks to the hosting without questions to a person.
pub fn git_remote(output: &dyn Output, repo: &str, args: &[&str]) -> Result<String> {
    git(output, repo, &[&QUIET[..], args].concat())
}

pub fn fetch_origin(output: &dyn Output, repo: &str) -> Result<()> {
    git_remote(output, repo, &["fetch", "-q", "--prune", "origin"]).map(drop)
}

fn commit_message(subject: &str) -> String {
    format!("{subject}\n\n{CLIENT_TRAILER}")
}

/// A commit of the client in the clone or in a worktree of it.
pub fn service_commit(output: &dyn Output, repo: &str, args: &[&str], subject: &str) -> Result<()> {
    git_as_service(output, repo, repo, &[args, &["-m", &commit_message(subject)]].concat(), &[]).map(drop)
}

// --- Links of the global folders -----------------------------------------------------

/// A folder of the cache the first clients linked to: versions/<name>/<sha256>.
fn legacy_version(name: &str, target: &str) -> Option<String> {
    let hash = base_name(target);
    let is_legacy = same_path(&parent(target), &join(&cache_dir(), &["versions", name])) && regex!("^[0-9a-f]{64}$").is_match(&hash);
    is_legacy.then_some(hash)
}

fn link_one(link: &str, name: &str, target: &str) -> Result<bool> {
    match link_state(link, target) {
        LinkState::Linked => return Ok(false),
        LinkState::Missing => create_link(link, target)?,
        LinkState::Conflict => {
            let old = link_target(link).and_then(|old| Some((legacy_version(name, &old)?, old)));
            let Some((hash, old)) = old else { fail!("CONFLICT (kept): {link}") };
            let actual = tree_hash(&old)?;
            if actual != hash && actual != tree_hash(target)? {
                fail!("Legacy edits preserved: {link}");
            }
            replace_link(link, target, &old)?;
        }
    }
    Ok(true)
}

/// Links a skill of a library into the global folders; anything foreign there is kept.
pub fn link_skill(output: &dyn Output, repo: &str, name: &str) -> Result<()> {
    check_skill(output, repo, name)?;
    let target = skill_folder(repo, name);
    let mut failed = false;
    for link in global_links(name) {
        match link_one(&link, name, &target) {
            Ok(false) => {}
            Ok(true) => output.out(&format!("LINKED: {link}")),
            Err(error) => {
                output.warn(&error.message);
                failed = true;
            }
        }
    }
    if failed {
        fail!("Link installation incomplete: {name}");
    }
    Ok(())
}

/// Edits made in the old cache are imported into the library; the cache itself stays.
fn migrate_legacy_links(output: &dyn Output, repo: &str) -> Result<()> {
    for (name, entry) in Registry::read(repo)?.skills() {
        let folder = skill_folder(repo, name);
        if !exists(&folder) {
            continue;
        }
        check_skill(output, repo, name)?;
        for link in global_links(name) {
            let Some(old) = link_target(&link) else { continue };
            let Some(baseline) = legacy_version(name, &old) else { continue };
            let actual = tree_hash(&old)?;
            if actual == baseline {
                continue;
            }
            if !is_file(&join(&old, &["SKILL.md"])) {
                fail!("Legacy deletion preserved: {name}");
            }
            let expected = entry["customization"]["content_sha256"].as_str().or(entry["content_sha256"].as_str());
            let current = tree_hash(&folder)?;
            if current != actual {
                if expected != Some(&baseline) || current != baseline {
                    fail!("CONFLICT: legacy edits differ from catalog; preserved: {old}");
                }
                let staged = join(&git_folder(output, repo)?, &[&format!("legacy-{}", random_id(8))]);
                let result = import_legacy(&old, &staged, &folder, &actual);
                remove_tree(&staged)?;
                result?;
            }
            link_skill(output, repo, name)?;
        }
    }
    Ok(())
}

fn import_legacy(old: &str, staged: &str, folder: &str, hash: &str) -> Result<()> {
    copy_tree(old, staged)?;
    if tree_hash(staged)? != hash || tree_hash(old)? != hash {
        fail!("Legacy skill changed during migration.");
    }
    remove_tree(folder)?;
    rename(staged, folder)
}

// --- Commits ---------------------------------------------------------------------------

/// Adds a line to an exclude file of Git; false when it was there already.
pub fn add_exclude_line(file: &str, line: &str) -> Result<bool> {
    let text = if exists(file) { fs::read(file).at(file)? } else { Vec::new() };
    let known = String::from_utf8_lossy(&text).split('\n').any(|item| item.strip_suffix('\r').unwrap_or(item) == line);
    if known {
        return Ok(false);
    }
    create_folder(&parent(file))?;
    let start = if text.is_empty() || text.ends_with(b"\n") { "" } else { "\n" };
    write_file(file, [&text, start.as_bytes(), line.as_bytes(), b"\n"].concat())?;
    Ok(true)
}

/// Agents run the scripts of a skill through its link, and Python leaves its cache next to
/// them: this clone ignores it, so it never reaches the library and the other machines.
fn hide_generated_files(output: &dyn Output, repo: &str) -> Result<()> {
    let file = git_path(output, repo, "info/exclude")?;
    for line in ["__pycache__/", "*.pyc"] {
        add_exclude_line(&file, line)?;
    }
    Ok(())
}

pub fn assert_nothing_staged(output: &dyn Output, repo: &str, message: &str) -> Result<()> {
    if !git(output, repo, &["diff", "--cached", "--name-only"])?.is_empty() {
        fail!("{message}");
    }
    Ok(())
}

/// Any valid edit of a skill folder, including a new own skill, is committed for publication.
pub fn commit_local_changes(output: &dyn Output, repo: &str) -> Result<()> {
    Registry::read(repo)?;
    hide_generated_files(output, repo)?;
    // A manually staged change belongs to the user, not to this automatic commit.
    assert_nothing_staged(output, repo, "Staged changes preserved.")?;
    let rows = git_paths(output, repo, &["-c", "status.renames=false", "status", "--porcelain", "--untracked-files=all", "-z"])?;
    let paths: Vec<&str> = rows.iter().filter_map(|row| row.get(3..)).collect();
    let mut checked = HashSet::new();
    for item in &paths {
        let Some((name, _)) = item.strip_prefix("skills/").and_then(|rest| rest.split_once('/')) else {
            fail!("Unrelated local changes preserved: {item}");
        };
        if checked.insert(name) {
            check_skill(output, repo, name)?;
        }
    }
    if paths.is_empty() {
        return Ok(());
    }
    // Through a file: many paths do not fit on a command line of Windows.
    let list = paths.iter().map(|item| format!(":(literal){item}")).collect::<Vec<_>>().join("\0");
    git_with(output, repo, &["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], Options::input(list.as_bytes()))?;
    service_commit(output, repo, &["commit", "-q"], "Share local skill edits")
}

/// Commits the shared branch does not have.
fn unpublished(output: &dyn Output, repo: &str) -> Result<Vec<String>> {
    git_lines(output, repo, &["rev-list", "@{upstream}..HEAD"])
}

pub fn assert_automatic_commits(output: &dyn Output, repo: &str) -> Result<()> {
    for revision in unpublished(output, repo)? {
        if !git(output, repo, &["show", "-s", "--format=%B", &revision])?.lines().any(|line| line == CLIENT_TRAILER) {
            fail!("Unpublished manual commits preserved.");
        }
    }
    Ok(())
}

pub fn is_ancestor(repo: &str, older: &str, newer: &str) -> Result<bool> {
    git_agrees(repo, &["merge-base", "--is-ancestor", older, newer])
}

pub fn fast_forward(output: &dyn Output, repo: &str, revision: &str) -> Result<()> {
    git(output, repo, &["merge", "-q", "--ff-only", "--no-overwrite-ignore", revision]).map(drop)
}

/// Merges in a disposable worktree, so conflicts never enter installed skills.
fn reconcile(output: &dyn Output, repo: &str) -> Result<()> {
    if is_ancestor(repo, "@{upstream}", "HEAD")? {
        return Ok(());
    }
    if is_ancestor(repo, "HEAD", "@{upstream}")? {
        return fast_forward(output, repo, "@{upstream}");
    }
    in_worktree(output, repo, "client-merge", "HEAD", |worktree, hooks| {
        let upstream = git(output, repo, &["rev-parse", "@{upstream}"])?;
        let merge = ["-c", hooks, "merge", "-q", "--no-ff", "--no-edit", &upstream];
        service_commit(output, worktree, &merge, "Reconcile shared skill edits")
            .map_err(|_| Failure::new("CONFLICT: local commit preserved; installed files unchanged. Resolve Git history manually."))?;
        fast_forward(output, repo, &git(output, worktree, &["rev-parse", "HEAD"])?)
    })
}

// --- Publication -------------------------------------------------------------------------

pub fn publication_file(output: &dyn Output, repo: &str) -> Result<String> {
    Ok(join(&git_folder(output, repo)?, &["agent-skills-publication"]))
}

fn set_publication_state(output: &dyn Output, repo: &str, text: &str) -> Result<()> {
    write_file(&publication_file(output, repo)?, format!("{} {text}\n", timestamp()))
}

/// Pushes local automatic commits to this clone's proposal branch and makes sure exactly
/// one pull request with automatic merge exists for it.
pub fn publish_proposal(output: &dyn Output, repo: &str) -> Result<()> {
    assert_writable(repo)?;
    let head = git(output, repo, &["rev-parse", "HEAD"])?;
    let machine = machine_name(repo)?;
    let branch = format!("agent-skills/sync/{machine}-{}", clone_id(output, repo)?);
    if git_remote(output, repo, &["push", "-q", "origin", &format!("HEAD:refs/heads/{branch}")]).is_err() {
        set_publication_state(output, repo, &format!("pending: push of {branch} failed; local commits preserved"))?;
        fail!("Proposal branch push failed; local commits preserved for retry.");
    }
    let publish = || {
        let hosting = Hosting::new(output, repo);
        let about = "Automatic publication of client skill edits; the hosting runs the technical checks.";
        let pull = hosting.ensure_pull(&branch, &format!("Skill edits from {machine}"), about)?;
        hosting.schedule_merge(pull.number, &head)?;
        Ok(pull)
    };
    match publish() {
        Ok(pull) => {
            set_publication_state(output, repo, &format!("pending: pull request #{} {} head {head}", pull.number, pull.url))?;
            output.out(&format!("PUBLISHED: pull request #{} scheduled for automatic merge", pull.number));
            Ok(())
        }
        Err(error) => {
            let error: Failure = error;
            set_publication_state(output, repo, &format!("pending: {error}"))?;
            Err(error)
        }
    }
}

pub fn has_origin(output: &dyn Output, repo: &str) -> Result<bool> {
    Ok(git_lines(output, repo, &["remote"])?.iter().any(|name| name == "origin"))
}

pub fn sync_repository(output: &dyn Output, repo: &str) -> Result<()> {
    if !has_origin(output, repo)? {
        output.warn("No origin; linking local catalog only.");
        return Ok(());
    }
    git(output, repo, &["symbolic-ref", "-q", "HEAD"])?;
    git(output, repo, &["rev-parse", "--verify", "-q", "@{upstream}"])?;
    // A library migrated past this engine is used as is: no commits, merges or publications.
    assert_writable(repo)?;
    assert_automatic_commits(output, repo)?;
    migrate_legacy_links(output, repo)?;
    commit_local_changes(output, repo)?;
    for _ in 0..2 {
        fetch_origin(output, repo)?;
        assert_format(repo, "@{upstream}")?;
        assert_automatic_commits(output, repo)?;
        reconcile(output, repo)?;
        migrate_legacy_links(output, repo)?;
        commit_local_changes(output, repo)?;
        if unpublished(output, repo)?.is_empty() {
            return set_publication_state(output, repo, "current");
        }
        match publish_proposal(output, repo) {
            Ok(()) => return Ok(()),
            Err(error) => output.warn(&error.message),
        }
    }
    fail!("Publication pending; local commits preserved for the next synchronization.")
}

// --- Update policy -------------------------------------------------------------------------

/// Changes one line of sources.json and nothing else; the file keeps its line endings.
pub fn switch_policy(text: &str, name: &str, automatic: bool) -> Result<String> {
    let mut lines: Vec<String> = text.split('\n').map(str::to_string).collect();
    let plain = |line: &String| line.strip_suffix('\r').unwrap_or(line).to_string();
    let first = format!("    {}: {{", serde_json::Value::from(name));
    let start = lines.iter().position(|line| plain(line) == first);
    let at = start.and_then(|start| {
        let entry = lines[start + 1..].iter().map(plain).take_while(|line| !matches!(line.as_str(), "    }" | "    },"));
        let found = entry.enumerate().find(|(_, line)| regex!(r#"^ {6}"auto_update": (true|false),?$"#).is_match(line));
        found.map(|(index, _)| start + 1 + index)
    });
    let Some(at) = at else { fail!("sources.json has an unexpected layout; change the policy on the server.") };
    lines[at] = regex!("true|false").replace(&lines[at], if automatic { "true" } else { "false" }).into_owned();
    let changed = lines.join("\n");
    let mut expected = Registry::parse(text)?;
    if let Some(entry) = expected.skills_mut().get_mut(name) {
        entry["auto_update"] = automatic.into();
    }
    if Registry::parse(&changed)? != expected {
        fail!("Policy change would touch more than auto_update; nothing changed.");
    }
    Ok(changed)
}

/// The update policy of an external skill (auto: compatible updates are taken by the
/// server; confirm: each waits for a person). Any machine may switch it both ways: the
/// PR rule accepts a change of auto_update alone.
pub fn set_update_policy(output: &dyn Output, repo: &str, name: &str, policy: &str) -> Result<()> {
    if policy != "auto" && policy != "confirm" {
        fail!("The policy is auto or confirm.");
    }
    sync_repository(output, repo)?;
    // Checked here too: without origin the synchronization above returns before its own checks.
    assert_writable(repo)?;
    assert_nothing_staged(output, repo, "Staged changes preserved; nothing changed.")?;
    if !git(output, repo, &["status", "--porcelain", "--", "sources.json"])?.is_empty() {
        fail!("Local changes of sources.json preserved; nothing changed.");
    }
    let file = join(repo, &["sources.json"]);
    let text = read_text(&file)?;
    let registry = Registry::parse(&text)?;
    let Some(entry) = registry.skills().get(name) else { fail!("No skill {name} in the library.") };
    if is_local(entry) {
        fail!("{name} has no external source and no update policy.");
    }
    let automatic = policy == "auto";
    if is_automatic(entry) == automatic {
        output.out(&format!("{name}: update policy already {policy}"));
        return Ok(());
    }
    write_file(&file, switch_policy(&text, name, automatic)?)?;
    git(output, repo, &["add", "--", "sources.json"])?;
    service_commit(output, repo, &["commit", "-q"], &format!("Set {name} update policy to {policy}"))?;
    output.out(&format!("{name}: update policy {policy}; publishing"));
    sync_repository(output, repo)
}

// --- Result of the last synchronization -------------------------------------------------------

#[derive(Serialize, Deserialize)]
pub struct SyncStatus {
    pub time: String,
    pub ok: bool,
    pub error: Option<String>,
}

fn sync_status_file(repo: &str) -> Option<String> {
    // Not through Git where possible: the failure to record may be its refusal to read the clone.
    let folder = join(repo, &[".git"]);
    let folder = if is_folder(&folder) { folder } else { git_folder(&Silent, repo).ok()? };
    Some(join(&folder, &["agent-skills-sync-status.json"]))
}

pub fn write_sync_status(output: &dyn Output, repo: &str, error: Option<&str>) {
    let Some(file) = sync_status_file(repo) else { return };
    let status = SyncStatus { time: timestamp(), ok: error.is_none(), error: error.map(str::to_string) };
    let temporary = format!("{file}.{}.tmp", std::process::id());
    let text = serde_json::to_string(&status).unwrap_or_default();
    if let Err(failure) = write_file(&temporary, text).and_then(|()| rename(&temporary, &file)) {
        let _ = fs::remove_file(&temporary);
        output.warn(&format!("Synchronization status not saved: {failure}"));
    }
}

pub fn read_sync_status(repo: &str) -> Option<SyncStatus> {
    serde_json::from_str(&read_text(&sync_status_file(repo)?).ok()?).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_policy_switch_changes_one_line_and_keeps_line_endings() {
        let registry = |b: bool| json!({ "version": 2, "skills": {
            "a": { "source": { "kind": "git" }, "auto_update": true }, "b": { "source": { "kind": "git" }, "auto_update": b } } });
        let (before, after) = (format!("{:#}\n", registry(true)), format!("{:#}\n", registry(false)));
        assert_eq!(switch_policy(&before, "b", false).unwrap(), after);
        assert_eq!(switch_policy(&before.replace('\n', "\r\n"), "b", false).unwrap(), after.replace('\n', "\r\n"));
        for (text, name) in [(registry(true).to_string(), "b"), (before, "c")] {
            assert!(switch_policy(&text, name, false).unwrap_err().message.contains("unexpected layout"));
        }
    }
}
