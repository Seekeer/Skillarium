//! One library clone: its format, registry and the technical checks of its skills.
use std::collections::{BTreeSet, HashMap};
use std::fs;

use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::git::{Options, git, git_agrees, git_answer, git_paths, git_with};
use crate::system::{
    At, Failure, Output, Result, exists, hex, is_file, is_link, is_present, join, names_in, random_id, read_text, resolve, resolve_from,
    walk,
};
use crate::{fail, regex};

/// Highest library format (agent-skills.json "format", absent = 1) this engine
/// understands. A newer library is used read-only until Skillarium is updated.
/// Raise it only together with SUPPORTED_FORMAT in server/hosting.py.
pub const SUPPORTED_FORMAT: u64 = 1;
pub const MAIN: &str = "main";
/// The shared branch as this clone last saw it.
pub const SHARED: &str = "refs/remotes/origin/main";

pub fn is_skill_name(name: &str) -> bool {
    name.len() <= 64 && regex!("^[a-z0-9]+(-[a-z0-9]+)*$").is_match(name)
}

/// Names of machines and of connected libraries.
pub fn is_plain_name(name: &str) -> bool {
    regex!("^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$").is_match(name)
}

// --- Format ----------------------------------------------------------------------

pub fn format_of(text: &str) -> Result<u64> {
    let config: Value = serde_json::from_str(text).map_err(|error| Failure::new(format!("Invalid agent-skills.json: {error}")))?;
    match config.get("format") {
        None | Some(Value::Null) => Ok(1),
        Some(value) => match value.as_u64() {
            Some(format) if format > 0 => Ok(format),
            _ => fail!("Invalid library format: {value}"),
        },
    }
}

/// Format of the working tree ("") or of a revision; a missing revision (no origin yet) is format 1.
pub fn library_format(repo: &str, revision: &str) -> Result<u64> {
    if revision.is_empty() {
        return format_of(&read_text(&join(repo, &["agent-skills.json"]))?);
    }
    git_answer(repo, &["show", &format!("{revision}:agent-skills.json")])?.map_or(Ok(1), |text| format_of(&text))
}

pub fn assert_format(repo: &str, revision: &str) -> Result<()> {
    let format = library_format(repo, revision)?;
    if format > SUPPORTED_FORMAT {
        fail!(
            "READ-ONLY: library format {format} needs a newer Skillarium (this one supports {SUPPORTED_FORMAT}); \
             skills keep working, edits stay local until you update."
        );
    }
    Ok(())
}

/// Merges, commits and publications need the working tree and the shared branch in a format
/// this engine understands.
pub fn assert_writable(repo: &str) -> Result<()> {
    assert_format(repo, "")?;
    if git_agrees(repo, &["rev-parse", "--verify", "-q", "@{upstream}"])? { assert_format(repo, "@{upstream}") } else { Ok(()) }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatStatus {
    library: u64,
    supported: u64,
    read_only: bool,
}

pub fn format_status(repo: &str) -> Result<FormatStatus> {
    let library = library_format(repo, "")?.max(library_format(repo, SHARED)?);
    Ok(FormatStatus { library, supported: SUPPORTED_FORMAT, read_only: library > SUPPORTED_FORMAT })
}

// --- Registry and skill folders ----------------------------------------------------

/// sources.json: every field survives a change of one of them.
#[derive(Clone, PartialEq)]
pub struct Registry(pub Map<String, Value>);

impl Registry {
    pub fn parse(text: &str) -> Result<Self> {
        match serde_json::from_str(text) {
            Ok(Value::Object(registry)) if registry.get("version") == Some(&2.into()) && registry.get("skills").is_some_and(Value::is_object) => {
                Ok(Self(registry))
            }
            _ => fail!("Invalid skill registry."),
        }
    }

    pub fn read(repo: &str) -> Result<Self> {
        Self::parse(&read_text(&join(repo, &["sources.json"]))?)
    }

    pub fn skills(&self) -> &Map<String, Value> {
        self.0["skills"].as_object().expect("checked by parse")
    }

    pub fn skills_mut(&mut self) -> &mut Map<String, Value> {
        self.0["skills"].as_object_mut().expect("checked by parse")
    }
}

/// Whether the server takes compatible updates of a skill by itself.
pub fn is_automatic(entry: &Value) -> bool {
    entry["auto_update"] == true
}

/// Made here: no external source, no updates.
pub fn is_local(entry: &Value) -> bool {
    entry["source"]["kind"] == "local"
}

pub fn skill_folder(repo: &str, name: &str) -> String {
    join(repo, &["skills", name])
}

/// Name and file of skills/<name>/<file>.
pub fn skill_of(path: &str) -> Option<(&str, &str)> {
    path.strip_prefix("skills/")?.split_once('/').filter(|(name, _)| is_skill_name(name))
}

/// Registered skills plus folders published by clients before server registration.
pub fn library_names(repo: &str) -> Result<Vec<String>> {
    let mut names: BTreeSet<String> = Registry::read(repo)?.skills().keys().cloned().collect();
    let root = join(repo, &["skills"]);
    if exists(&root) {
        // A folder without SKILL.md is what ignored files leave of a skill the library dropped.
        names.extend(names_in(&root)?.into_iter().filter(|name| is_skill_name(name) && is_file(&join(&root, &[name, "SKILL.md"]))));
    }
    Ok(names.into_iter().collect())
}

fn is_git_file(name: &str) -> bool {
    matches!(name.to_lowercase().as_str(), ".git" | ".gitattributes")
}

/// Windows compares letter by letter: a sharp s does not become two letters.
fn upper(letter: char) -> char {
    let mut letters = letter.to_uppercase();
    match (letters.next(), letters.next()) {
        (Some(single), None) => single,
        _ => letter,
    }
}

/// Names every connected machine can create: Windows device names, characters, case aliases.
pub fn check_windows_paths<'a>(paths: impl IntoIterator<Item = &'a str>) -> Result<()> {
    let devices = regex!(r"(?i)^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(COM|LPT)[1-9\x{b9}\x{b2}\x{b3}])$");
    let mut seen: HashMap<String, String> = HashMap::new();
    for item in paths {
        let mut prefix = String::new();
        for part in item.split('/') {
            let stem = part.split('.').next().unwrap_or_default().trim_end_matches(' ');
            if part.is_empty()
                || part == ".."
                || part.contains(|letter: char| letter < ' ' || "<>:\"\\|?*".contains(letter))
                || part.ends_with([' ', '.'])
                || part.encode_utf16().count() > 255
                || is_git_file(part)
                || devices.is_match(stem)
            {
                fail!("Windows-incompatible skill path: {item}");
            }
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(part);
            let known = seen.entry(prefix.chars().map(upper).collect()).or_insert_with(|| prefix.clone());
            if *known != prefix {
                fail!("Windows path collision: {known} / {prefix}");
            }
        }
    }
    Ok(())
}

/// The value of `name: "value"` in one line of a frontmatter.
pub fn unquoted(value: &str) -> &str {
    value.trim().trim_matches(['"', '\''])
}

/// Lines of the leading --- block; None: there is none, or it never ends.
pub fn frontmatter(text: &str) -> Option<Vec<&str>> {
    let mut lines = crate::system::without_mark(text).split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line));
    if lines.next() != Some("---") {
        return None;
    }
    let mut header = Vec::new();
    for line in lines {
        if line == "---" {
            return Some(header);
        }
        header.push(line);
    }
    None
}

/// Structure of the frontmatter only; the meaning of the instructions is not reviewed.
pub fn check_skill_text(name: &str, text: &str) -> Result<()> {
    let Some(header) = frontmatter(text) else { fail!("Invalid skill {name}: SKILL.md needs frontmatter") };
    let field = |key: &str| header.iter().filter_map(|line| line.strip_prefix(key)).find(|value| !value.trim().is_empty());
    if field("name:").map(unquoted) != Some(name) {
        fail!("Invalid skill {name}: SKILL.md name must match the folder");
    }
    if field("description:").is_none() {
        fail!("Invalid skill {name}: SKILL.md needs a description");
    }
    Ok(())
}

/// A skill folder that may be linked and published.
pub fn check_skill(output: &dyn Output, repo: &str, name: &str) -> Result<()> {
    if !is_skill_name(name) {
        fail!("Invalid skill name: {name}");
    }
    let folder = skill_folder(repo, name);
    let main = join(&folder, &["SKILL.md"]);
    if !is_file(&main) {
        fail!("Missing skill folder or SKILL.md: {name}; deleting a whole skill needs an explicit management change.");
    }
    if [&join(repo, &["skills"]), &folder, &main].into_iter().any(|item| is_link(item)) {
        fail!("Unsafe catalog skill path.");
    }
    for item in walk(&folder)? {
        if item.kind.is_symlink() || is_git_file(item.relative.rsplit('/').next().unwrap_or_default()) {
            fail!("Unsupported link or Git metadata in a skill; preserved.");
        }
    }
    check_skill_text(name, &read_text(&main)?)?;
    let folder = format!("skills/{name}");
    let files = git_paths(output, repo, &["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", &folder])?;
    let present = files.iter().filter(|file| is_present(&join(repo, &[file]))).map(String::as_str);
    check_windows_paths(std::iter::once(folder.as_str()).chain(present))
}

/// Adds one file to a hash of a folder, as the server computes it.
pub fn hash_file(digest: &mut Sha256, path: &str, data: &[u8]) {
    digest.update(path);
    digest.update([0]);
    digest.update(Sha256::digest(data));
    digest.update([0]);
}

/// Python sorts paths by their components; the hashes of the registry depend on that order.
pub fn components(path: &str) -> Vec<&str> {
    path.split('/').collect()
}

/// Hash of a folder's names and bytes, as the server computes it.
pub fn tree_hash(folder: &str) -> Result<String> {
    let mut digest = Sha256::new();
    let mut items = walk(folder)?;
    items.sort_by(|a, b| components(&a.relative).cmp(&components(&b.relative)));
    for item in items {
        if item.kind.is_file() {
            hash_file(&mut digest, &item.relative, &fs::read(&item.full).at(&item.full)?);
        } else if !item.kind.is_dir() {
            fail!("Symlinks in skill content are unsupported.");
        }
    }
    Ok(hex(&digest.finalize()))
}

// --- Identity and Git folders --------------------------------------------------------

/// The service name of this installation; it is part of branch names and of the commit author.
pub fn machine_name(repo: &str) -> Result<String> {
    let known = git_answer(repo, &["config", "--get", "agent-skills.machine"])?.filter(|name| !name.is_empty());
    let name = known.unwrap_or_else(|| {
        #[cfg(windows)]
        let host = crate::system::variable("COMPUTERNAME").unwrap_or_default();
        #[cfg(unix)]
        let host = crate::os::host_name();
        host.split('.').next().unwrap_or_default().to_string()
    });
    if !is_plain_name(&name) {
        fail!("Invalid machine name; set: git config agent-skills.machine <name>");
    }
    Ok(name)
}

pub fn clone_id(output: &dyn Output, repo: &str) -> Result<String> {
    if let Some(known) = git_answer(repo, &["config", "--get", "agent-skills.clone-id"])?.filter(|id| !id.is_empty()) {
        return Ok(known);
    }
    let id = random_id(4);
    git(output, repo, &["config", "agent-skills.clone-id", &id])?;
    Ok(id)
}

/// Runs Git with the service identity; the user's own Git settings stay untouched.
pub fn git_as_service(output: &dyn Output, repo: &str, folder: &str, args: &[&str], input: &[u8]) -> Result<String> {
    let machine = machine_name(repo)?;
    let (name, email) = (format!("agent-skills/{machine}"), format!("agent-skills+{machine}@localhost"));
    let environment =
        [("GIT_AUTHOR_NAME", &*name), ("GIT_AUTHOR_EMAIL", &*email), ("GIT_COMMITTER_NAME", &*name), ("GIT_COMMITTER_EMAIL", &*email)];
    git_with(output, folder, args, Options { environment: &environment, input })
}

pub fn git_folder(output: &dyn Output, repo: &str) -> Result<String> {
    Ok(resolve(&git(output, repo, &["rev-parse", "--absolute-git-dir"])?))
}

/// A path inside the Git folder as Git places it (a worktree shares some of them).
pub fn git_path(output: &dyn Output, repo: &str, name: &str) -> Result<String> {
    Ok(resolve_from(repo, &git(output, repo, &["rev-parse", "--git-path", name])?))
}

/// Runs a step in a disposable worktree inside the Git folder, so nothing half-done is ever
/// installed. The step gets the worktree and the setting that turns hooks off.
pub fn in_worktree<T>(output: &dyn Output, repo: &str, label: &str, revision: &str, step: impl FnOnce(&str, &str) -> Result<T>) -> Result<T> {
    let worktree = join(&git_folder(output, repo)?, &[&format!("{label}-{}", random_id(8))]);
    git(output, repo, &["worktree", "add", "-q", "--detach", &worktree, revision])?;
    // An empty folder of hooks: those of the user are not meant for these commits.
    let hooks = join(&worktree, &[".empty-hooks"]);
    let result = fs::create_dir(&hooks).at(&hooks).and_then(|()| step(&worktree, &format!("core.hooksPath={hooks}")));
    let removed = git(output, repo, &["worktree", "remove", "--force", &worktree]);
    let value = result?;
    removed?;
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_paths_follow_the_rule_of_the_server() {
        // The same cases as tests/test_windows_paths.py.
        let long = format!("docs/{}", "a".repeat(255));
        let emoji = "😀".repeat(127);
        check_windows_paths(["SKILL.md", "scripts/run.ps1", ".gitignore", "docs/my reference.md", "docs/Справка.md", "docs/café.md", "docs/COM10.txt",
            "docs/auxiliary.txt", &long, &emoji]).unwrap();
        let mut refused: Vec<String> = ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "COM1", "LPT9", "COM¹", "LPT²", "COM³"].iter()
            .flat_map(|name| [name.to_string(), format!("{}.txt", name.to_lowercase()), format!("{name} .txt"), format!("{name}/run.ps1")]).collect();
        refused.extend(["a<b", "a>b", "a:b", "a\"b", "a|b", "a?b", "a*b", "a\\b", "a\0b", "a\x1fb", "trailing.", "trailing ", ".GIT/config",
            ".GitAttributes", "../outside", "/absolute", "a//b"].map(String::from));
        refused.extend(["a".repeat(256), "😀".repeat(128)]);
        for item in &refused {
            assert!(check_windows_paths([item.as_str()]).unwrap_err().message.contains("Windows-incompatible"), "{item}");
        }
        for pair in [["Helper.py", "helper.py"], ["Docs/a.md", "docs/b.md"], ["Readme", "README/nested.md"], ["Справка/a", "справка/b"], ["café.md", "CAFÉ.md"]] {
            assert!(check_windows_paths(pair).unwrap_err().message.contains("Windows path collision"), "{pair:?}");
        }
        check_windows_paths(["straße", "STRASSE"]).unwrap();
    }

    #[test]
    fn frontmatter_of_a_skill() {
        check_skill_text("my-skill", "\u{feff}---\r\nname: \"my-skill\"\r\ndescription: Text\r\n---\r\n").unwrap();
        for (text, reason) in [
            ("Text", "needs frontmatter"),
            ("---\nname: my-skill\n", "needs frontmatter"),
            ("---\nname: other\ndescription: d\n---\n", "must match the folder"),
            ("---\nname: my-skill\ndescription:\n---\n", "needs a description"),
        ] {
            assert!(check_skill_text("my-skill", text).unwrap_err().message.contains(reason), "{text}");
        }
    }

    #[test]
    fn library_formats() {
        for (text, format) in [("{}", 1), (r#"{"format": null}"#, 1), (r#"{"format": 3}"#, 3)] {
            assert_eq!(format_of(text).unwrap(), format);
        }
        for value in ["0", "-1", "1.5", "\"2\"", "true"] {
            assert!(format_of(&format!(r#"{{"format": {value}}}"#)).unwrap_err().message.contains("Invalid library format"), "{value}");
        }
    }
}
