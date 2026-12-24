//! A stopped synchronization: parallel edits of the same lines, shown side by side and
//! settled by a person in the app ("Проекты").
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::bindings::Bindings;
use crate::git::{Options, git, git_agrees, git_answer, git_bytes, try_git};
use crate::library::{assert_writable, check_skill_text, git_as_service, in_worktree, is_skill_name};
use crate::proposals::unmerged_paths;
use crate::sync::{CLIENT_TRAILER, assert_automatic_commits, commit_local_changes, fast_forward, has_origin, is_ancestor, publish_proposal};
use crate::system::{At, Failure, Output, Result, create_folder, is_file, join, parent, read_text, remove_file, write_file};
use crate::fail;

/// The conflict is not the one that was shown; nothing was merged.
pub const CHANGED: i32 = 5;

/// One version of a conflicting file; id is its Git object.
#[derive(Serialize)]
struct ConflictSide {
    id: String,
    binary: bool,
    text: Option<String>,
}

impl ConflictSide {
    fn of(id: String, bytes: Vec<u8>) -> Self {
        let text = if bytes.contains(&0) { None } else { String::from_utf8(bytes).ok() };
        Self { id, binary: text.is_none(), text }
    }
}

/// mine and library are the ids that were shown; the text belongs to take: "edited".
#[derive(Deserialize)]
struct ConflictChoice {
    path: String,
    take: String,
    mine: Option<String>,
    library: Option<String>,
    text: Option<String>,
}

#[derive(Deserialize)]
pub struct ConflictResolution {
    upstream: String,
    files: Vec<ConflictChoice>,
}

fn object_id(repo: &str, revision: &str, file: &str) -> Result<Option<String>> {
    git_answer(repo, &["rev-parse", "--verify", "--quiet", &format!("{revision}:{file}")])
}

fn blob(output: &dyn Output, repo: &str, id: &str) -> Result<Vec<u8>> {
    git_bytes(output, repo, &["cat-file", "blob", id], Options::default())
}

/// skills/<name>/<rest>
fn skill_of(file: &str) -> Option<(&str, &str)> {
    file.strip_prefix("skills/")?.split_once('/').filter(|(name, _)| is_skill_name(name))
}

/// The local and shared heads when each has commits the other lacks.
fn diverged_revisions(output: &dyn Output, repo: &str) -> Result<Option<(String, String)>> {
    if !has_origin(output, repo)? || !git_agrees(repo, &["symbolic-ref", "-q", "HEAD"])? {
        return Ok(None);
    }
    let Some(upstream) = git_answer(repo, &["rev-parse", "--verify", "--quiet", "@{upstream}"])? else { return Ok(None) };
    let head = git(output, repo, &["rev-parse", "HEAD"])?;
    let is_same_line = is_ancestor(repo, &upstream, &head)? || is_ancestor(repo, &head, &upstream)?;
    Ok((!is_same_line).then_some((head, upstream)))
}

/// Repeats the merge of the synchronization in a disposable worktree. The step gets the
/// conflicting paths, the worktree and the setting that turns hooks off.
fn trial_merge<T>(
    output: &dyn Output, repo: &str, head: &str, upstream: &str, step: impl FnOnce(Vec<String>, &str, &str) -> Result<T>,
) -> Result<T> {
    in_worktree(output, repo, "client-merge", head, |worktree, hooks| {
        // The user may have no Git identity; nothing of this merge is kept under this one.
        let identity = ["-c", "user.name=agent-skills", "-c", "user.email=agent-skills@localhost", "-c", hooks];
        let merged = try_git(worktree, &[&identity[..], &["merge", "--quiet", "--no-commit", "--no-ff", upstream]].concat())?;
        let paths = unmerged_paths(output, worktree)?;
        if merged.code != 0 && paths.is_empty() {
            fail!("Trial merge failed without conflicts.");
        }
        step(paths, worktree, hooks)
    })
}

pub fn show_conflicts(output: &dyn Output, repo: &str) -> Result<i32> {
    let revisions = diverged_revisions(output, repo)?;
    let mut files = Vec::new();
    if let Some((head, upstream)) = &revisions {
        for file in trial_merge(output, repo, head, upstream, |paths, _, _| Ok(paths))? {
            let Some((skill, _)) = skill_of(&file) else { fail!("Conflict outside skills/ needs manual Git resolution: {file}") };
            // The local side is the working tree: the next synchronization commits it first.
            let local = join(repo, &[&file]);
            let mine = if is_file(&local) {
                Some(ConflictSide::of(git(output, repo, &["hash-object", "--no-filters", "--", &file])?, fs::read(&local).at(&local)?))
            } else {
                None
            };
            let library = match object_id(repo, upstream, &file)? {
                Some(id) => Some(ConflictSide::of(id.clone(), blob(output, repo, &id)?)),
                None => None,
            };
            files.push(json!({ "path": file, "skill": skill, "mine": mine, "library": library }));
        }
    }
    let state = if files.is_empty() { "ok" } else { "conflict" };
    output.json(json!({ "state": state, "upstream": revisions.map(|(_, upstream)| upstream), "files": files }));
    Ok(0)
}

/// From a file, or from standard input when it is "-".
pub fn read_resolution(file: &str) -> Result<ConflictResolution> {
    let mut text = String::new();
    if file == "-" { std::io::stdin().read_to_string(&mut text).at(file).map(drop)? } else { text = read_text(file)? }
    serde_json::from_str(&text).map_err(|_| Failure::new("Invalid resolution request."))
}

/// Settles every file as chosen and commits; None when the conflict is another one by now.
fn merge_choices(
    output: &dyn Output, repo: &str, (head, upstream): (&str, &str), choices: &BTreeMap<&str, &ConflictChoice>, paths: &[String],
    (worktree, hooks): (&str, &str),
) -> Result<Option<String>> {
    if paths.len() != choices.len() || !paths.iter().all(|file| choices.contains_key(file.as_str())) {
        return Ok(None);
    }
    for file in paths {
        let choice = choices[file.as_str()];
        let (mine, library) = (object_id(repo, head, file)?, object_id(repo, upstream, file)?);
        let shown = |id: &Option<String>| id.clone().filter(|id| !id.is_empty());
        if shown(&choice.mine) != mine || shown(&choice.library) != library {
            return Ok(None);
        }
        let side = |id: Option<String>| id.map(|id| blob(output, repo, &id)).transpose();
        let bytes = match (choice.take.as_str(), &choice.text) {
            ("edited", Some(text)) => Some(text.clone().into_bytes()),
            ("edited", None) => fail!("No edited text: {file}"),
            ("mine", _) => side(mine)?,
            ("library", _) => side(library)?,
            _ => fail!("Unknown choice for {file}."),
        };
        let target = join(worktree, &[file]);
        match bytes {
            Some(bytes) => {
                create_folder(&parent(&target))?;
                write_file(&target, &bytes)?;
                // A hand-edited result must still be a valid skill; nothing is merged otherwise.
                if let Some((skill, "SKILL.md")) = skill_of(file) {
                    check_skill_text(skill, &String::from_utf8_lossy(&bytes))?;
                }
            }
            None => remove_file(&target)?,
        }
        git(output, worktree, &["add", "-A", "--", &format!(":(literal){file}")])?;
    }
    if !unmerged_paths(output, worktree)?.is_empty() {
        fail!("Unresolved files remain; nothing merged.");
    }
    let message = format!("Resolve shared skill edits\n\n{CLIENT_TRAILER}");
    git_as_service(output, repo, worktree, &["-c", hooks, "commit", "-q", "--no-edit", "-m", &message], &[])?;
    git(output, worktree, &["rev-parse", "HEAD"]).map(Some)
}

/// The merge is published like any client edit, through the proposal pull request.
pub fn resolve_conflicts(output: &dyn Output, repo: &str, request: &ConflictResolution, bindings: &mut Bindings) -> Result<i32> {
    assert_writable(repo)?;
    assert_automatic_commits(output, repo)?;
    commit_local_changes(output, repo)?;
    let Some((head, upstream)) = diverged_revisions(output, repo)?.filter(|(_, upstream)| *upstream == request.upstream) else {
        output.warn("The library changed; review the conflict again.");
        return Ok(CHANGED);
    };
    let choices = request.files.iter().map(|item| (item.path.as_str(), item)).collect();
    let merged = trial_merge(output, repo, &head, &upstream, |paths, worktree, hooks| {
        merge_choices(output, repo, (&head, &upstream), &choices, &paths, (worktree, hooks))
    })?;
    let Some(merged) = merged else {
        output.warn("The conflict changed; review it again.");
        return Ok(CHANGED);
    };
    fast_forward(output, repo, &merged)?;
    let published = publish_proposal(output, repo);
    if let Err(error) = &published {
        output.warn(&format!("{error} The next synchronization retries it."));
    }
    if !bindings.apply()? {
        output.warn("Some skill links need attention; see status.");
    }
    output.json(json!({ "resolved": true, "published": published.is_ok() }));
    Ok(0)
}
