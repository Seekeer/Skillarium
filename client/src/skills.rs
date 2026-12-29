//! What the list of skills shows about each of them, and the text a person reads and edits
//! in the app.
use std::collections::HashMap;
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::conflicts::CHANGED;
use crate::fail;
use crate::git::git_answer;
use crate::library::{assert_writable, check_skill_text, frontmatter, is_skill_name, skill_folder, skill_of};
use crate::sync::{has_origin, sync_repository};
use crate::system::{At, Failure, Output, Result, exists, format_time, hex, is_file, is_link, join, read_text, without_mark, write_text};

// --- The list ------------------------------------------------------------------------------

/// None: the history of the library does not say.
#[derive(Default, Clone, Debug, PartialEq)]
pub struct Dates {
    pub added: Option<String>,
    pub changed: Option<String>,
}

/// Reads `git log --name-status`, the newest commit first. A skill that was removed and came
/// back counts from its return.
fn dates_of_history(history: &str) -> HashMap<String, Dates> {
    let mut dates: HashMap<String, Dates> = HashMap::new();
    let mut date = "";
    for line in history.lines() {
        if let Some(found) = line.strip_prefix('@') {
            date = found;
            continue;
        }
        let Some((kind, path)) = line.split_once('\t') else { continue };
        // Git quotes unusual names; the name of a skill itself is always plain.
        let Some((name, file)) = skill_of(path.trim_start_matches('"')) else { continue };
        let known = dates.entry(name.to_string()).or_default();
        known.changed.get_or_insert_with(|| date.to_string());
        if kind == "A" && file == "SKILL.md" {
            known.added.get_or_insert_with(|| date.to_string());
        }
    }
    dates
}

/// When the files of skills with edits not committed yet were saved last.
fn unsaved_edits(repo: &str) -> HashMap<String, SystemTime> {
    let mut edits = HashMap::new();
    // Without the lock of the index: a synchronization may be running.
    let command = ["--no-optional-locks", "-c", "status.renames=false", "status", "--porcelain", "--untracked-files=all", "-z", "--", "skills"];
    let rows = git_answer(repo, &command).ok().flatten().unwrap_or_default();
    for path in rows.split('\0').filter_map(|row| row.get(3..)) {
        let Some((name, _)) = skill_of(path) else { continue };
        // A deleted file has no time.
        let Ok(time) = fs::metadata(join(repo, &[path])).and_then(|data| data.modified()) else { continue };
        let last = edits.entry(name.to_string()).or_insert(time);
        *last = time.max(*last);
    }
    edits
}

/// When the skills of a library were added and changed, by name. One pass over the history for
/// all of them: Git takes long to start on Windows. Trouble with Git leaves the dates unknown.
pub fn skill_dates(repo: &str) -> HashMap<String, Dates> {
    let command = ["log", "--no-show-signature", "--no-renames", "--name-status", "--format=@%aI", "HEAD", "--", "skills"];
    let mut dates = dates_of_history(&git_answer(repo, &command).ok().flatten().unwrap_or_default());
    if exists(&join(repo, &[".git", "shallow"])) {
        // The first commit of a shortened history seems to add everything.
        dates.values_mut().for_each(|known| known.added = None);
    }
    for (name, time) in unsaved_edits(repo) {
        let seconds = time.duration_since(UNIX_EPOCH).map_or(0, |passed| passed.as_secs());
        dates.entry(name).or_default().changed = Some(format!("{}Z", format_time(seconds.cast_signed())));
    }
    dates
}

/// The description of a frontmatter as one line of text, however YAML spells it: plain, quoted,
/// or folded over the lines below.
fn description_of(text: &str) -> Option<String> {
    const KEY: &str = "description:";
    let header = frontmatter(text)?;
    let at = header.iter().position(|line| line.starts_with(KEY))?;
    let first = Some(header[at][KEY.len()..].trim()).filter(|value| !value.starts_with(['>', '|']));
    let below = header[at + 1..].iter().copied().take_while(|line| line.trim().is_empty() || line.starts_with([' ', '\t']));
    let line = first.into_iter().chain(below).flat_map(str::split_whitespace).collect::<Vec<_>>().join(" ");
    let inside = |quote: char| line.strip_prefix(quote)?.strip_suffix(quote);
    let value = if let Some(value) = inside('"') {
        value.replace("\\\"", "\"").replace("\\\\", "\\")
    } else if let Some(value) = inside('\'') {
        value.replace("''", "'")
    } else {
        line
    };
    Some(value).filter(|value| !value.is_empty())
}

/// None: no such file, or it does not describe the skill.
pub fn skill_description(repo: &str, name: &str) -> Option<String> {
    if !is_skill_name(name) {
        return None;
    }
    description_of(&read_text(&join(&skill_folder(repo, name), &["SKILL.md"])).ok()?)
}

// --- The text ------------------------------------------------------------------------------

/// SKILL.md of a skill, never a file outside the library.
fn skill_file(repo: &str, name: &str) -> Result<String> {
    if !is_skill_name(name) {
        fail!("Invalid skill name: {name}");
    }
    let folder = skill_folder(repo, name);
    let file = join(&folder, &["SKILL.md"]);
    if !is_file(&file) {
        fail!("No SKILL.md in the library: {name}");
    }
    if [&join(repo, &["skills"]), &folder, &file].into_iter().any(|item| is_link(item)) {
        fail!("Unsafe catalog skill path.");
    }
    Ok(file)
}

fn id_of(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

/// The text without a byte order mark and with line feeds only, as an editor shows it.
fn plain_text(data: &[u8]) -> Result<String> {
    let text = std::str::from_utf8(data).map_err(|_| Failure::new("SKILL.md is not UTF-8 text; edit it in another program."))?;
    Ok(without_mark(text).replace("\r\n", "\n"))
}

/// An edited text with the byte order mark and the line endings the file had.
fn like_before(text: &str, before: &str) -> String {
    let mark = if without_mark(before).len() < before.len() { "\u{feff}" } else { "" };
    let text = without_mark(text).replace("\r\n", "\n");
    let text = if before.contains("\r\n") { text.replace('\n', "\r\n") } else { text };
    format!("{mark}{text}")
}

pub fn show_skill(output: &dyn Output, repo: &str, name: &str) -> Result<i32> {
    let file = skill_file(repo, name)?;
    let data = fs::read(&file).at(&file)?;
    output.json(json!({ "name": name, "id": id_of(&data), "text": plain_text(&data)? }));
    Ok(0)
}

/// id: of the text that was shown.
#[derive(Deserialize)]
struct Edit {
    id: String,
    text: String,
}

/// Saves an edited SKILL.md and publishes it like any client edit. A failure means that nothing
/// was written; once it is written, a publication that failed is left to the next synchronization.
/// request: a file, or "-" for standard input.
pub fn edit_skill(output: &dyn Output, repo: &str, name: &str, request: &str) -> Result<i32> {
    let request = if request == "-" { output.input()? } else { read_text(request)? };
    let Ok(edit) = serde_json::from_str::<Edit>(&request) else { fail!("Invalid edit request.") };
    assert_writable(repo)?;
    let file = skill_file(repo, name)?;
    let before = fs::read(&file).at(&file)?;
    if id_of(&before) != edit.id {
        output.warn("The skill changed; nothing was saved.");
        return Ok(CHANGED);
    }
    plain_text(&before)?;
    check_skill_text(name, &edit.text)?;
    let shared = has_origin(output, repo)?;
    write_text(&file, &like_before(&edit.text, &String::from_utf8_lossy(&before)))?;
    let published = sync_repository(output, repo);
    if let Err(error) = &published {
        output.warn(&format!("{error} The edit is saved; the next synchronization publishes it."));
    }
    output.json(json!({ "saved": true, "published": shared && published.is_ok() }));
    Ok(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates_come_from_the_history() {
        let history = "@2026-03-03T10:00:00+03:00\n\nM\tskills/a/SKILL.md\nA\tskills/a/more.md\nA\tskills/back/SKILL.md\nM\t\"skills/quoted/\\321\\201.md\"\n\
                       @2026-02-02T10:00:00Z\n\nD\tskills/back/SKILL.md\nA\tskills/quoted/SKILL.md\nA\tskills/README.md\n\
                       @2026-01-01T10:00:00Z\n\nA\tskills/a/SKILL.md\nA\tskills/back/SKILL.md\n";
        let dates = dates_of_history(history);
        let of = |name: &str| (dates[name].added.as_deref().unwrap(), dates[name].changed.as_deref().unwrap());
        assert_eq!(of("a"), ("2026-01-01T10:00:00Z", "2026-03-03T10:00:00+03:00"));
        assert_eq!(of("back"), ("2026-03-03T10:00:00+03:00", "2026-03-03T10:00:00+03:00"));
        assert_eq!(of("quoted"), ("2026-02-02T10:00:00Z", "2026-03-03T10:00:00+03:00"));
        assert_eq!(dates.len(), 3);
        assert!(dates_of_history("").is_empty());
    }

    #[test]
    fn descriptions_as_yaml_spells_them() {
        for (header, description) in [
            ("description: Plain: text # 1", Some("Plain: text # 1")),
            ("description: \"Say \\\"hi\\\"\"", Some("Say \"hi\"")),
            ("description: 'It''s'", Some("It's")),
            ("description: >-\n  Folded\n  text\n\n  here\nlicense: MIT", Some("Folded text here")),
            ("description: |\n  Kept\n  lines", Some("Kept lines")),
            ("description: Goes\n  on below\nname: a", Some("Goes on below")),
            ("description:\nname: a", None),
            ("name: a", None),
        ] {
            assert_eq!(description_of(&format!("---\n{header}\n---\nBody\n")).as_deref(), description, "{header}");
        }
        assert_eq!(description_of("description: No frontmatter"), None);
        assert_eq!(description_of("---\ndescription: Never ends\n"), None);
        assert_eq!(description_of("\u{feff}---\r\ndescription: Windows\r\n---\r\n").as_deref(), Some("Windows"));
    }

    #[test]
    fn an_edit_keeps_the_mark_and_the_line_endings_of_the_file() {
        assert_eq!(plain_text("\u{feff}a\r\nb\n".as_bytes()).unwrap(), "a\nb\n");
        assert!(plain_text(&[0xff, 0xfe]).is_err());
        assert_eq!(like_before("a\nc\n", "\u{feff}a\r\nb\r\n"), "\u{feff}a\r\nc\r\n");
        assert_eq!(like_before("a\r\nc\n", "a\nb\n"), "a\nc\n");
    }
}
