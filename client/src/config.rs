//! Which libraries this machine uses. The configuration lists the connected ones in
//! priority order ("libraries", or the legacy single "library"); a command may name one.
use std::collections::BTreeMap;
use std::thread;

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::git::git_answer;
use crate::system::{
    Failure, Result, base_name, canonical_path, config_file, create_folder, exists, is_file, is_folder, join, parent, read_text, same_path,
    variable, without_slash, write_text,
};
use crate::{fail, regex};

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ConfiguredLibrary {
    pub name: String,
    pub path: String,
    pub url: String,
}

/// A library whose skills reach this machine.
#[derive(Clone, Debug)]
pub struct CatalogLibrary {
    pub name: String,
    pub path: String,
    pub url: String,
    pub repo_id: Option<String>,
    pub available: bool,
    pub configured: bool,
    pub skills: Vec<String>,
}

pub fn is_library(folder: &str) -> bool {
    !folder.is_empty() && is_file(&join(folder, &["sources.json"])) && is_file(&join(folder, &["agent-skills.json"]))
}

/// Empty without a configuration; an unreadable one must not look like "nothing connected".
pub fn read_config() -> Result<Map<String, Value>> {
    let file = config_file();
    if !exists(&file) {
        return Ok(Map::new());
    }
    match read_text(&file).ok().and_then(|text| serde_json::from_str(&text).ok()) {
        Some(Value::Object(config)) => Ok(config),
        _ => fail!("Invalid Skillarium configuration: {file}"),
    }
}

/// Entries as written: names and URLs may be empty.
pub fn configured_entries(config: &Map<String, Value>) -> Vec<ConfiguredLibrary> {
    let text = |value: Option<&Value>| value.and_then(Value::as_str).unwrap_or_default().to_string();
    if let Some(Value::Array(items)) = config.get("libraries") {
        let entries = items.iter().map(|item| ConfiguredLibrary { name: text(item.get("name")), path: text(item.get("path")), url: text(item.get("url")) });
        return entries.filter(|item| !item.path.is_empty()).collect();
    }
    let path = text(config.get("library"));
    if path.is_empty() { Vec::new() } else { vec![ConfiguredLibrary { name: String::new(), path, url: String::new() }] }
}

pub fn configured_libraries() -> Result<Vec<ConfiguredLibrary>> {
    let mut libraries = configured_entries(&read_config()?);
    for item in &mut libraries {
        if item.name.is_empty() {
            item.name = repository_name(&item.path)?;
        }
    }
    Ok(libraries)
}

/// True once a configuration names its libraries, even none: every library was disconnected.
pub fn libraries_configured() -> Result<bool> {
    let config = read_config()?;
    let is_set = |name: &str| config.get(name).is_some_and(|value| !value.is_null() && value != "");
    Ok(is_set("libraries") || is_set("library"))
}

/// Skill name -> library name chosen on this machine over the order of the list.
pub type Preferences = BTreeMap<String, String>;

pub fn preferred_libraries() -> Result<Preferences> {
    let config = read_config()?;
    let chosen = config.get("prefer").and_then(Value::as_object);
    Ok(chosen.into_iter().flatten().filter_map(|(skill, library)| Some((skill.clone(), library.as_str()?.to_string()))).collect())
}

/// "library" keeps naming the first library for older engines and apps; other fields stay.
pub fn write_config(libraries: &[ConfiguredLibrary], prefer: &Preferences) -> Result<()> {
    let mut config = read_config()?;
    let entries: Vec<Value> = libraries.iter().map(|item| json!({ "name": item.name, "path": item.path, "url": item.url })).collect();
    config.insert("libraries".into(), entries.into());
    match libraries.first() {
        Some(first) => config.insert("library".into(), first.path.clone().into()),
        None => config.shift_remove("library"),
    };
    if prefer.is_empty() { config.shift_remove("prefer") } else { config.insert("prefer".into(), json!(prefer)) };
    let file = config_file();
    create_folder(&parent(&file))?;
    write_text(&file, &format!("{:#}\n", Value::Object(config)))
}

// --- Names ---------------------------------------------------------------------

/// owner/name of a library URL: the same for every colleague, unlike the local name.
/// A local remote (a folder) counts too: its last two parts.
pub fn repo_id_of(url: &str) -> Option<String> {
    let text = url.trim().replace('\\', "/");
    let text = text.trim_end_matches('/');
    let found = regex!(r"[/:]([^/:]+)/([^/:]+)$").captures(text.strip_suffix(".git").unwrap_or(text))?;
    Some(format!("{}/{}", &found[1], &found[2]))
}

/// Origin URL of a clone, "" without one. Git ignores the configuration of a folder that belongs
/// to another owner; reading the file itself still tells which library it is.
pub fn origin_of(folder: &str) -> Result<String> {
    if let Ok(Some(url)) = git_answer(folder, &["config", "--get", "remote.origin.url"]) && !url.is_empty() {
        return Ok(url);
    }
    let file = join(folder, &[".git", "config"]);
    if !is_file(&file) {
        return Ok(String::new());
    }
    Ok(git_answer("", &["config", "--file", &file, "--get", "remote.origin.url"])?.unwrap_or_default())
}

pub fn repo_id_of_clone(folder: &str) -> Result<Option<String>> {
    Ok(repo_id_of(&origin_of(folder)?))
}

fn repository_name(folder: &str) -> Result<String> {
    let id = repo_id_of_clone(folder)?;
    Ok(id.and_then(|id| Some(id.split_once('/')?.1.to_string())).unwrap_or_else(|| base_name(&without_slash(folder))))
}

/// Name for a folder not yet in the list: its repository, else its folder, numbered when taken.
pub fn new_library_name<'a>(folder: &str, taken: impl Iterator<Item = &'a str> + Clone) -> Result<String> {
    let is_taken = |name: &str| taken.clone().any(|item| item == name);
    let name = repository_name(folder)?;
    if !is_taken(&name) {
        return Ok(name);
    }
    let base = base_name(&without_slash(folder));
    let numbered = (2..).map(|number| format!("{base}-{number}"));
    Ok(std::iter::once(base.clone()).chain(numbered).find(|name| !is_taken(name)).expect("numbers do not end"))
}

// --- The library of a command ----------------------------------------------------

/// The library a command works with: the one given (a folder or a connected library's
/// name), SKILLARIUM_LIBRARY, else the first connected one that is there: an unavailable
/// library (a disconnected drive) must not block the others.
pub fn resolve_library(given: &str) -> Result<String> {
    let mut candidate = if given.is_empty() { variable("SKILLARIUM_LIBRARY").unwrap_or_default() } else { given.to_string() };
    if candidate.is_empty() {
        let entries = configured_entries(&read_config()?);
        let first = entries.iter().find(|item| is_library(&item.path)).or(entries.first());
        candidate = first.map(|item| item.path.clone()).unwrap_or_default();
    } else if !candidate.contains(['\\', '/', ':']) && let Some(named) = configured_libraries()?.into_iter().find(|item| item.name == candidate) {
        candidate = named.path;
    }
    if candidate.is_empty() {
        fail!("Skill library not found: pass --library <folder> or connect one with skillarium client ({})", config_file());
    }
    if !is_folder(&candidate) || !is_library(&candidate) {
        fail!("Not a skill library: {candidate}");
    }
    canonical_path(&candidate)
}

/// A library given explicitly; false when the command covers the connected ones.
pub fn explicit_library(given: &str) -> bool {
    !given.is_empty() || variable("SKILLARIUM_LIBRARY").is_some()
}

/// Every library whose skills reach this machine, in priority order: the connected ones
/// and, when it is not one of them, the library this command was given (last).
pub fn catalog_libraries(current: &str) -> Result<Vec<CatalogLibrary>> {
    let describe = |item: ConfiguredLibrary| -> Result<CatalogLibrary> {
        let available = is_library(&item.path);
        let path = if available { canonical_path(&item.path)? } else { item.path };
        let own = if available { repo_id_of_clone(&path)? } else { None };
        let repo_id = own.or_else(|| repo_id_of(&item.url));
        Ok(CatalogLibrary { name: item.name, path, url: item.url, repo_id, available, configured: true, skills: Vec::new() })
    };
    // Git is asked about all of them at once.
    let mut result = thread::scope(|scope| {
        let tasks: Vec<_> = configured_libraries()?.into_iter().map(|item| scope.spawn(|| describe(item))).collect();
        tasks.into_iter().map(|task| task.join().unwrap_or_else(|_| Err(Failure::new("Cannot read a library.")))).collect::<Result<Vec<_>>>()
    })?;
    if !current.is_empty() && !result.iter().any(|item| same_path(&item.path, current)) {
        let name = new_library_name(current, result.iter().map(|item| item.name.as_str()))?;
        result.push(CatalogLibrary {
            name,
            path: current.to_string(),
            url: String::new(),
            repo_id: repo_id_of_clone(current)?,
            available: true,
            configured: false,
            skills: Vec::new(),
        });
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_and_name_of_a_library() {
        for url in ["https://host/team/skills.git", "https://host/prefix/team/skills/", "git@host:team/skills.git", "C:\\remotes\\team\\skills.git"] {
            assert_eq!(repo_id_of(url).as_deref(), Some("team/skills"), "{url}");
        }
        assert_eq!(repo_id_of("skills"), None);
        assert_eq!(repo_id_of(""), None);
    }

    #[test]
    fn entries_of_the_configuration() {
        let entries = |text: &str| configured_entries(serde_json::from_str::<Value>(text).unwrap().as_object().unwrap());
        let library = |name: &str, path: &str, url: &str| ConfiguredLibrary { name: name.into(), path: path.into(), url: url.into() };
        assert_eq!(entries(r#"{"libraries": [{"name": "team", "path": "/t", "url": "https://g/o/t.git"}, {"path": ""}, 1, {"name": "me", "path": "/m"}]}"#),
            [library("team", "/t", "https://g/o/t.git"), library("me", "/m", "")]);
        assert_eq!(entries(r#"{"library": "/old"}"#), [library("", "/old", "")]);
        // The list wins over the legacy key that newer engines keep for older apps.
        assert_eq!(entries(r#"{"library": "/t", "libraries": []}"#), []);
        assert_eq!(entries("{}"), []);
    }
}
