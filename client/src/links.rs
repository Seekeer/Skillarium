//! Links to skill folders: symlinks on Linux, junctions (no privileges needed) on Windows.
use std::fs;

use serde::Serialize;

use crate::os;
use crate::system::{At, Result, create_folder, home_dir, is_link, is_present, join, parent, real_path, resolve_from, same_path, text_of};

/// Folders of a home or a project where agents look for skills.
pub const AGENT_FOLDERS: [&str; 2] = [".agents", ".claude"];

/// Where a link points, as a full path; None for anything that is not a link.
pub fn link_target(link: &str) -> Option<String> {
    if !is_link(link) {
        return None;
    }
    let target = text_of(&fs::read_link(link).ok()?);
    Some(resolve_from(&parent(link), target.strip_prefix(r"\\?\").unwrap_or(&target)))
}

fn same_folder(left: &str, right: &str) -> bool {
    same_path(left, right) || matches!((real_path(left), real_path(right)), (Ok(left), Ok(right)) if same_path(&left, &right))
}

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum LinkState {
    Missing,
    Linked,
    Conflict,
}

pub fn link_state(link: &str, target: &str) -> LinkState {
    match link_target(link) {
        Some(found) if same_folder(&found, target) => LinkState::Linked,
        None if !is_present(link) => LinkState::Missing,
        _ => LinkState::Conflict,
    }
}

pub fn create_link(link: &str, target: &str) -> Result<()> {
    create_folder(&parent(link))?;
    os::create_link(link, target).at(link)
}

/// Removes the link itself, never the folder it points to.
pub fn remove_link(link: &str) -> Result<()> {
    os::remove_link(link).at(link)
}

/// Points an existing link elsewhere; the old target returns when that fails.
pub fn replace_link(link: &str, target: &str, old: &str) -> Result<()> {
    remove_link(link)?;
    let result = create_link(link, target);
    if result.is_err() && !is_present(link) {
        create_link(link, old)?;
    }
    result
}

pub fn agent_link(root: &str, agent: &str, name: &str) -> String {
    join(root, &[agent, "skills", name])
}

/// Global links of a skill, one per agent folder.
pub fn global_links(name: &str) -> [String; 2] {
    AGENT_FOLDERS.map(|agent| agent_link(&home_dir(), agent, name))
}
