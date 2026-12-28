//! Pending updates of external skills: proposal branches prepared by the server. A person
//! looks at one, then accepts exactly the result shown or settles its conflict.
use std::fs;

use serde_json::Value;

use crate::git::{git, git_agrees, git_answer, git_lines, git_paths};
use crate::hosting::Hosting;
use crate::library::{
    Registry, SHARED, SUPPORTED_FORMAT, assert_format, assert_writable, check_skill, git_folder, in_worktree, is_automatic, library_format,
    machine_name,
};
use crate::sync::{fetch_origin, git_remote, is_ancestor, publication_file, service_commit};
use crate::system::{At, Failure, Output, Result, exists, is_file, join, read_text, sleep, walk};
use crate::{fail, regex};

const ORIGIN: &str = "refs/remotes/origin/";
const CHANGED: &str = "Proposal changed since review; review it again.";

pub const STRATEGIES: [&str; 3] = ["keep-ours", "take-upstream", "merged"];

struct Proposal {
    branch: String,
    commit: String,
    message: String,
}

impl Proposal {
    fn read(output: &dyn Output, repo: &str, reference: &str) -> Result<Self> {
        let commit = git(output, repo, &["rev-parse", reference])?;
        let message = git(output, repo, &["log", "--first-parent", "--grep=^Agent-Skills-Proposal: ", "-1", "--format=%B", &commit])?;
        Ok(Self { branch: reference[ORIGIN.len()..].to_string(), commit, message })
    }

    /// The last proposal for a skill after a fetch.
    fn newest(output: &dyn Output, repo: &str, name: &str) -> Result<Self> {
        fetch_origin(output, repo)?;
        match proposal_refs(output, repo, &format!("{name}/"))?.first() {
            Some(reference) => Self::read(output, repo, reference),
            None => fail!("No pending update proposal for {name}."),
        }
    }

    /// Value of "Agent-Skills-<key>: <value>", or "".
    fn trailer(&self, key: &str) -> &str {
        let start = format!("Agent-Skills-{key}: ");
        self.message.lines().find_map(|line| line.strip_prefix(&start)?.split_whitespace().next()).unwrap_or_default()
    }
}

fn proposal_refs(output: &dyn Output, repo: &str, part: &str) -> Result<Vec<String>> {
    let pattern = format!("{ORIGIN}agent-skills/update/{part}");
    git_lines(output, repo, &["for-each-ref", "--sort=-committerdate", "--format=%(refname)", &pattern])
}

/// The Git tree of a folder in a commit, or None.
fn tree_of(repo: &str, revision: &str, folder: &str) -> Result<Option<String>> {
    git_answer(repo, &["rev-parse", "-q", "--verify", &format!("{revision}:{folder}")])
}

fn show_updates(output: &dyn Output, repo: &str) -> Result<()> {
    let refs = proposal_refs(output, repo, "")?;
    if refs.is_empty() {
        output.out("No pending external updates.");
    }
    for reference in refs {
        let proposal = Proposal::read(output, repo, &reference)?;
        let incoming: String = proposal.trailer("Incoming-Revision").chars().take(12).collect();
        output.out(&format!(
            "UPDATE {}: {}, policy {}, incoming {incoming}, commit {}",
            proposal.trailer("Proposal"),
            proposal.trailer("Status"),
            proposal.trailer("Policy"),
            proposal.commit
        ));
    }
    Ok(())
}

pub fn list_updates(output: &dyn Output, repo: &str) -> Result<()> {
    if fetch_origin(output, repo).is_err() {
        output.warn("Offline: showing known proposals.");
    }
    show_updates(output, repo)
}

pub fn show_library_status(output: &dyn Output, repo: &str) -> Result<()> {
    let config = git_answer(repo, &["show", &format!("{SHARED}:agent-skills.json")])?;
    let assigned = match config.and_then(|text| serde_json::from_str::<Value>(&text).ok()) {
        Some(config) => config["server"]["machine"].as_str().unwrap_or("none").to_string(),
        None => "unknown".into(),
    };
    output.out(&format!("Machine: {}; assigned server: {assigned}", machine_name(repo)?));
    let format = library_format(repo, "").map_or("unknown".into(), |format| format.to_string());
    output.out(&format!("Library: {repo}; format {format}, engine supports {SUPPORTED_FORMAT}"));
    let count = git_answer(repo, &["rev-list", "--count", "@{upstream}..HEAD"])?;
    output.out(&format!("Unpublished automatic commits: {}", count.unwrap_or_else(|| "unknown".into())));
    let publication = publication_file(output, repo)?;
    if is_file(&publication) {
        output.out(&format!("Publication: {}", read_text(&publication)?.trim()));
    }
    show_updates(output, repo)
}

fn review_folder(output: &dyn Output, repo: &str, name: &str) -> Result<String> {
    Ok(join(&git_folder(output, repo)?, &["agent-skills-review", name]))
}

/// Shows what an update changes and prepares a copy outside the installation to work in.
pub fn review_update(output: &dyn Output, repo: &str, name: &str) -> Result<()> {
    let proposal = Proposal::newest(output, repo, name)?;
    let Proposal { branch, commit, .. } = &proposal;
    let status = proposal.trailer("Status");
    let skill = format!("skills/{name}");
    output.out(&format!("Proposal: {name} ({status}), policy {}", proposal.trailer("Policy")));
    output.out(&format!("Incoming revision: {}", proposal.trailer("Incoming-Revision")));
    output.out(&format!("Proposal commit: {commit} (branch {branch})"));
    output.out(&format!(
        "Base (upstream/{name} in main), ours (skills/{name} in main) and incoming (upstream/{name} in the proposal) are Git trees:"
    ));
    output.out(&format!("  base: {SHARED}:upstream/{name}  ours: {SHARED}:skills/{name}  incoming: {commit}:upstream/{name}"));
    output.out("--- Result compared with the current shared version ---");
    output.out(&git(output, repo, &["--no-pager", "diff", "--stat", SHARED, commit, "--", &skill, "sources.json"])?);
    output.out(&git(output, repo, &["--no-pager", "diff", SHARED, commit, "--", &skill])?);
    let worktree = review_folder(output, repo, name)?;
    if exists(&worktree) && git_answer(&worktree, &["rev-parse", "HEAD"])?.as_ref() != Some(commit) {
        if git_answer(&worktree, &["status", "--porcelain"])?.is_some_and(|changes| !changes.is_empty()) {
            fail!("Review copy with edits for an older proposal preserved: {worktree}");
        }
        git(output, repo, &["worktree", "remove", "--force", &worktree])?;
    }
    if !exists(&worktree) {
        git(output, repo, &["worktree", "add", "-q", "--detach", &worktree, commit])?;
        let materials = format!("{ORIGIN}agent-skills/materials/{name}/{}", proposal.trailer("Key"));
        if status == "conflict" && git_agrees(repo, &["rev-parse", "-q", "--verify", &materials])? {
            git(output, &worktree, &["checkout", "-q", &materials, "--", &skill])?;
            git(output, &worktree, &["reset", "-q"])?;
        }
    }
    output.out(&format!("Review copy outside the installation: {}", join(&worktree, &[&skill])));
    if status == "confirm" {
        output.out(&format!("Accept exactly this result: skillarium approve {name} {commit}"));
    } else {
        output.out("Conflict markers (if any) are in the review copy. Resolve with one of:");
        output.out(&format!("  skillarium resolve {name} {commit} keep-ours|take-upstream|merged"));
    }
    Ok(())
}

/// The proposal a person looked at, unless it or its inputs changed since.
fn reviewed_proposal(output: &dyn Output, repo: &str, name: &str, commit: &str) -> Result<Proposal> {
    assert_writable(repo)?;
    assert_format(repo, commit)?;
    let proposal = Proposal::newest(output, repo, name)?;
    if proposal.commit != commit {
        fail!("{CHANGED}");
    }
    if tree_of(repo, SHARED, &format!("skills/{name}"))?.as_deref().unwrap_or("none") != proposal.trailer("Shared-Tree") {
        fail!("Shared skill changed since the proposal; the server will prepare a new one.");
    }
    let registry = Registry::parse(&git(output, repo, &["show", &format!("{SHARED}:sources.json")])?)?;
    let policy = if registry.skills().get(name).is_some_and(is_automatic) { "auto" } else { "confirm" };
    if policy != proposal.trailer("Policy") {
        fail!("Update policy changed since the proposal; the server will prepare a new one.");
    }
    Ok(proposal)
}

/// Merges the reviewed proposal only if its inputs and result are unchanged.
fn accept_proposal(output: &dyn Output, repo: &str, name: &str, proposal: &Proposal, reviewed: &str, result: &str) -> Result<()> {
    let hosting = Hosting::new(output, repo);
    let open = || hosting.open_pull(&proposal.branch)?.ok_or_else(|| Failure::new("The pull request of this proposal is not open."));
    let mut pull = open()?;
    if pull.head != reviewed {
        fail!("{CHANGED}");
    }
    if !is_ancestor(repo, SHARED, reviewed)? {
        hosting.update_pull(pull.number)?;
        for _ in 0..30 {
            pull = open()?;
            if pull.head != reviewed {
                break;
            }
            sleep(1000);
        }
        git_remote(output, repo, &["fetch", "-q", "origin", &proposal.branch])?;
        let is_same = |folder: &str, tree: &str| -> Result<bool> { Ok(tree_of(repo, &pull.head, &format!("{folder}/{name}"))?.as_deref() == Some(tree)) };
        if !is_same("skills", result)? || !is_same("upstream", proposal.trailer("Incoming-Tree"))? {
            fail!("Updated proposal differs from the reviewed result; review it again.");
        }
    }
    hosting.schedule_merge(pull.number, &pull.head)?;
    output.out(&format!("ACCEPTED: {name} pull request #{} at {}", pull.number, pull.head));
    Ok(())
}

pub fn approve_update(output: &dyn Output, repo: &str, name: &str, commit: &str) -> Result<()> {
    let proposal = reviewed_proposal(output, repo, name, commit)?;
    if proposal.trailer("Status") != "confirm" {
        fail!("Conflicts need skillarium resolve with keep-ours, take-upstream or merged.");
    }
    accept_proposal(output, repo, name, &proposal, commit, proposal.trailer("Result-Tree"))
}

/// Tree of the merged result a person left in the review copy.
fn merged_tree(output: &dyn Output, worktree: &str, name: &str, commit: &str) -> Result<String> {
    let folder = join(worktree, &["skills", name]);
    if !exists(worktree) || git_answer(worktree, &["rev-parse", "HEAD"])?.as_deref() != Some(commit) {
        fail!("Run skillarium review {name} and edit {folder} first.");
    }
    for item in walk(&folder)? {
        // Bytes of any encoding: only the markers matter.
        if item.kind.is_file() && regex!(r"(?m)^(<<<<<<<|>>>>>>>)( |\r?$)").is_match(&String::from_utf8_lossy(&fs::read(&item.full).at(&item.full)?)) {
            fail!("Conflict markers remain in the merged result; nothing published.");
        }
    }
    check_skill(output, worktree, name)?;
    git(output, worktree, &["add", "-A", "--", &format!("skills/{name}")])?;
    git(output, worktree, &["write-tree", &format!("--prefix=skills/{name}/")])
}

pub fn resolve_update(output: &dyn Output, repo: &str, name: &str, commit: &str, strategy: &str) -> Result<()> {
    if !STRATEGIES.contains(&strategy) {
        fail!("The strategy is keep-ours, take-upstream or merged.");
    }
    let proposal = reviewed_proposal(output, repo, name, commit)?;
    let worktree = review_folder(output, repo, name)?;
    let is_merged = strategy == "merged";
    let target = match strategy {
        "merged" => merged_tree(output, &worktree, name, commit)?,
        "keep-ours" => proposal.trailer("Shared-Tree").to_string(),
        _ => proposal.trailer("Incoming-Tree").to_string(),
    };
    let skill = format!("skills/{name}");
    let mut head = commit.to_string();
    if tree_of(repo, commit, &skill)?.as_ref() != Some(&target) {
        // A commit of the content only, on top of the server's proposal: pins stay server-authored.
        head = in_worktree(output, repo, "client-resolve", commit, |temporary, _| {
            git(output, temporary, &["rm", "-rq", "--", &skill])?;
            git(output, temporary, &["read-tree", &format!("--prefix={skill}/"), "-u", &target])?;
            service_commit(output, temporary, &["commit", "-q"], &format!("Resolve {name} update: {strategy}"))?;
            git(output, temporary, &["rev-parse", "HEAD"])
        })?;
        git_remote(output, repo, &["push", "-q", "origin", &format!("{head}:refs/heads/{}", proposal.branch)])
            .map_err(|_| Failure::new("Proposal push failed; resolution not published."))?;
        if is_merged {
            git(output, &worktree, &["update-ref", "HEAD", &head, commit])?;
        }
    }
    accept_proposal(output, repo, name, &proposal, &head, &target)?;
    if is_merged {
        git(output, repo, &["worktree", "remove", "--force", &worktree])?;
    }
    Ok(())
}

/// Paths Git left unmerged in a worktree.
pub fn unmerged_paths(output: &dyn Output, worktree: &str) -> Result<Vec<String>> {
    git_paths(output, worktree, &["diff", "--name-only", "-z", "--diff-filter=U"])
}
