//! Local skill availability: global links and project bindings of every connected library.
//! Project lists live in each project's Git; registered paths, global choices and link
//! ownership stay in local state that is never published. One state covers all libraries; a
//! skill name in several of them is linked from the first library in the configured order
//! unless another one is preferred for it.
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::config::{CatalogLibrary, ConfiguredLibrary, Preferences, catalog_libraries, configured_libraries, preferred_libraries, write_config};
use crate::git::{git, git_answer};
use crate::library::{Registry, check_skill, format_status, git_path, is_automatic, is_local, is_skill_name, library_names, skill_folder};
use crate::links::{AGENT_FOLDERS, LinkState, agent_link, create_link, global_links, link_state, link_target, remove_link};
use crate::locks::{Lock, wait_for_lock};
use crate::skills::{skill_dates, skill_description};
use crate::sync::{add_exclude_line, link_skill, read_sync_status};
use crate::system::{
    At, Failure, Output, Result, WINDOWS, canonical_path, covers, create_folder, exists, find_key, home_dir, is_file, is_folder, is_inside,
    is_present, join, path_key, read_text, real_path, resolve, same_path, state_dir, temp_dir, write_text,
};
use crate::{fail, regex};

const PROJECT_LIST: &str = ".agent-skills.json";

/// Exit codes the app and scripts understand besides 0 and 1.
pub const NEEDS_CHOICE: i32 = 3;
pub const NOT_APPLIED: i32 = 4;

#[derive(Serialize, Deserialize, Clone, PartialEq)]
struct GlobalChoice {
    enabled: bool,
    #[serde(default)]
    manual: bool,
    /// The project whose binding turns the global links off once it is applied.
    #[serde(default)]
    pending: Option<String>,
}

impl GlobalChoice {
    fn new(enabled: bool, manual: bool, pending: Option<String>) -> Self {
        Self { enabled, manual, pending }
    }
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
struct Exclude {
    file: String,
    line: String,
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
struct LinkRecord {
    target: String,
    skill: String,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    exclude: Option<Exclude>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
struct KnownProject {
    available: bool,
    skills: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone, PartialEq)]
struct State {
    version: u32,
    /// The first library, for older engines; the state covers all of them.
    library: String,
    projects: IndexMap<String, KnownProject>,
    global: IndexMap<String, GlobalChoice>,
    links: IndexMap<String, LinkRecord>,
    excludes: IndexMap<String, Vec<String>>,
}

/// What a project entry means on this machine; no library: the one it names is not connected.
struct Entry {
    entry: String,
    name: String,
    /// Place in the catalog.
    library: Option<usize>,
}

/// Exclude file and path prefix of a project inside a Git work tree.
struct ExcludePlace {
    file: String,
    prefix: String,
}

fn bindings_file() -> String {
    join(&state_dir(), &["bindings.json"])
}

/// Links and bindings span all libraries, so their changes wait for each other.
pub fn bindings_lock() -> Result<Lock> {
    create_folder(&state_dir())?;
    let refusal = "Skill links are being updated by another run; nothing changed. Retry later.";
    wait_for_lock(&join(&state_dir(), &["bindings.lock"]), refusal)
}

/// A path in the temporary folder that no longer exists: what a test run leaves behind.
fn is_disposable(target: &str) -> bool {
    if target.is_empty() || exists(target) {
        return false;
    }
    // TEMP often holds an 8.3 name (C:\Users\ABCDEF~1), while targets of links are long.
    let usual = if WINDOWS { join(&home_dir(), &["AppData", "Local", "Temp"]) } else { "/tmp".into() };
    [temp_dir(), usual].iter().any(|root| is_folder(root) && canonical_path(root).is_ok_and(|root| is_inside(&root, target)))
}

fn project_key(folder: &str) -> Result<String> {
    if !WINDOWS && is_folder(folder) { real_path(folder) } else { Ok(resolve(folder)) }
}

/// "name", or "owner/repo:name" for the copy of one library.
fn is_entry(text: &str) -> bool {
    let (library, name) = text.rsplit_once(':').unwrap_or(("o/r", text));
    is_skill_name(name) && regex!("^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$").is_match(library)
}

fn read_project_list(project: &str) -> Result<Vec<String>> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct List {
        version: u32,
        skills: BTreeSet<String>,
    }
    let file = join(project, &[PROJECT_LIST]);
    if !is_present(&file) {
        return Ok(Vec::new());
    }
    match read_text(&file).ok().and_then(|text| serde_json::from_str::<List>(&text).ok()) {
        Some(list) if list.version == 1 && list.skills.iter().all(|item| is_entry(item)) => Ok(list.skills.into_iter().collect()),
        _ => fail!("Invalid project skill list preserved: {file}"),
    }
}

fn write_project_list(project: &str, names: BTreeSet<String>) -> Result<()> {
    let file = join(project, &[PROJECT_LIST]);
    let text = format!("{:#}\n", json!({ "version": 1, "skills": names }));
    if is_file(&file) && fs::read(&file).at(&file)? == text.as_bytes() {
        return Ok(());
    }
    // Only the working tree changes: staging and commits stay with the project workflow.
    write_text(&file, &text)
}

pub struct Bindings<'a> {
    output: &'a dyn Output,
    /// The library of this command, for commands that need one; "" when nothing is connected.
    repo: String,
    /// The library given to this command explicitly; it joins the catalog even when it is not
    /// connected ("" when the command was given none).
    command_library: String,
    catalog: Vec<CatalogLibrary>,
    /// Places in the catalog of the libraries that have a skill, by its name.
    copies: BTreeMap<String, Vec<usize>>,
    preferred: Preferences,
    state: State,
    saved: Option<State>,
}

impl<'a> Bindings<'a> {
    pub fn load(output: &'a dyn Output, repo: &str, command_library: &str) -> Result<Self> {
        let state = State {
            version: 1,
            library: String::new(),
            projects: IndexMap::new(),
            global: IndexMap::new(),
            links: IndexMap::new(),
            excludes: IndexMap::new(),
        };
        let mut bindings = Self {
            output,
            repo: repo.to_string(),
            command_library: command_library.to_string(),
            catalog: Vec::new(),
            copies: BTreeMap::new(),
            preferred: Preferences::new(),
            state,
            saved: None,
        };
        bindings.load_catalog()?;
        bindings.load_state()?;
        Ok(bindings)
    }

    // --- Catalog -----------------------------------------------------------------------

    fn load_catalog(&mut self) -> Result<()> {
        self.catalog = catalog_libraries(&self.command_library)?;
        self.preferred = preferred_libraries()?;
        self.copies.clear();
        for (place, library) in self.catalog.iter_mut().enumerate().filter(|(_, library)| library.available) {
            match library_names(&library.path) {
                Ok(names) => library.skills = names,
                Err(error) => {
                    // An unreadable registry must not unlink the library's skills: treat it as offline.
                    self.output.warn(&format!("{}: {error}", library.name));
                    library.available = false;
                }
            }
            for name in &library.skills {
                self.copies.entry(name.clone()).or_default().push(place);
            }
        }
        Ok(())
    }

    pub fn has_skill(&self, name: &str) -> bool {
        self.copies.contains_key(name)
    }

    /// The copy of a skill that is linked globally.
    fn winner(&self, name: &str) -> Option<usize> {
        let copies = self.copies.get(name)?;
        let preferred = self.preferred.get(name);
        copies.iter().find(|place| Some(&self.catalog[**place].name) == preferred).or(copies.first()).copied()
    }

    fn library_of_target(&self, target: &str) -> Option<usize> {
        self.catalog.iter().position(|library| is_inside(&join(&library.path, &["skills"]), target))
    }

    fn resolve(&self, entry: &str) -> Entry {
        if let Some((id, name)) = entry.rsplit_once(':') {
            let library = self.catalog.iter().position(|library| library.repo_id.as_ref().is_some_and(|own| own.to_lowercase() == id.to_lowercase()));
            return Entry { entry: entry.to_string(), name: name.to_string(), library };
        }
        // A library that is only unavailable (a disconnected drive) has no winners, yet the
        // links recorded into it still say which copy the entry means.
        let recorded = || {
            let links = self.state.links.values().filter(|record| record.skill == entry);
            links.filter_map(|record| self.library_of_target(&record.target)).find(|place| !self.catalog[*place].available)
        };
        Entry { entry: entry.to_string(), name: entry.to_string(), library: self.winner(entry).or_else(recorded) }
    }

    /// Checks that a skill of a library can be linked, and gives its folder.
    fn check(&self, name: &str, library: Option<usize>) -> Result<String> {
        match library.map(|place| &self.catalog[place]) {
            Some(library) if library.available => {
                check_skill(self.output, &library.path, name)?;
                Ok(skill_folder(&library.path, name))
            }
            _ => fail!("Skill is not in a connected library: {name}"),
        }
    }

    // --- State -------------------------------------------------------------------------

    fn load_state(&mut self) -> Result<()> {
        let file = bindings_file();
        if exists(&file) {
            match read_text(&file).ok().and_then(|text| serde_json::from_str::<State>(&text).ok()) {
                Some(state) if state.version == 1 => self.state = state,
                _ => fail!("Invalid local bindings state preserved: {file}"),
            }
            self.saved = Some(self.state.clone());
        }
        self.state.library = self.catalog.first().map_or_else(|| self.repo.clone(), |library| library.path.clone());
        Ok(())
    }

    fn save(&mut self) -> Result<()> {
        if self.saved.as_ref() == Some(&self.state) {
            return Ok(());
        }
        create_folder(&state_dir())?;
        write_text(&bindings_file(), &format!("{:#}\n", json!(self.state)))?;
        self.saved = Some(self.state.clone());
        Ok(())
    }

    fn choice(&self, name: &str) -> GlobalChoice {
        self.state.global.get(name).cloned().unwrap_or(GlobalChoice::new(true, false, None))
    }

    fn set_choice(&mut self, name: &str, choice: GlobalChoice) {
        self.state.global.insert(name.to_string(), choice);
    }

    fn record(&self, link: &str) -> Option<&LinkRecord> {
        self.state.links.get(&find_key(&self.state.links, link)?)
    }

    fn set_record(&mut self, link: &str, skill: &str, project: Option<&str>, exclude: Option<Exclude>) {
        self.forget(link);
        let target = link_target(link).unwrap_or_default();
        self.state.links.insert(link.to_string(), LinkRecord { target, skill: skill.to_string(), project: project.map(str::to_string), exclude });
    }

    fn forget(&mut self, link: &str) {
        if let Some(key) = find_key(&self.state.links, link) {
            self.state.links.shift_remove(&key);
        }
    }

    /// The current list of an available project, or the last one seen while it was available.
    fn project_skills(&self, project: &str) -> Vec<String> {
        let current = if is_folder(project) { read_project_list(project).ok() } else { None };
        current.unwrap_or_else(|| self.state.projects.get(project).map(|known| known.skills.clone()).unwrap_or_default())
    }

    fn projects(&self) -> Vec<String> {
        self.state.projects.keys().cloned().collect()
    }

    // --- Exclude files of projects --------------------------------------------------------

    /// None outside Git.
    fn exclude_of(&self, project: &str) -> Result<Option<ExcludePlace>> {
        if git_answer(project, &["rev-parse", "--is-inside-work-tree"])?.as_deref() != Some("true") {
            return Ok(None);
        }
        let prefix = git(self.output, project, &["rev-parse", "--show-prefix"])?;
        let prefix = regex!(r"[\[\]*?\\]").replace_all(&prefix, r"\$0").into_owned();
        Ok(Some(ExcludePlace { file: git_path(self.output, project, "info/exclude")?, prefix }))
    }

    fn add_exclude(&mut self, exclude: &Exclude) -> Result<()> {
        if add_exclude_line(&exclude.file, &exclude.line)? {
            let key = find_key(&self.state.excludes, &exclude.file).unwrap_or_else(|| exclude.file.clone());
            let lines = self.state.excludes.entry(key).or_default();
            if !lines.contains(&exclude.line) {
                lines.push(exclude.line.clone());
            }
        }
        Ok(())
    }

    /// Removes only the lines this client added and no recorded link still needs.
    fn prune_excludes(&mut self) -> bool {
        let used: HashSet<(String, &str)> =
            self.state.links.values().filter_map(|record| record.exclude.as_ref()).map(|exclude| (path_key(&exclude.file), exclude.line.as_str())).collect();
        let mut ok = true;
        for (file, lines) in &mut self.state.excludes {
            lines.retain(|line| {
                if used.contains(&(path_key(file), line)) {
                    return true;
                }
                let removed = remove_exclude_line(file, line);
                if let Err(error) = &removed {
                    self.output.warn(&error.message);
                    ok = false;
                }
                removed.is_err()
            });
        }
        self.state.excludes.retain(|_, lines| !lines.is_empty());
        ok
    }

    // --- Links --------------------------------------------------------------------------

    /// Removes a link only while it still points where this client created it.
    fn remove_owned(&mut self, link: &str) -> bool {
        let Some(record) = self.record(link) else { return true };
        if link_target(link).is_some_and(|target| same_path(&target, &record.target)) {
            if let Err(error) = remove_link(link) {
                self.output.warn(&error.message);
                return false;
            }
            self.output.out(&format!("UNLINKED: {link}"));
        } else if is_present(link) {
            self.output.warn(&format!("Changed link preserved: {link}"));
        }
        self.forget(link);
        true
    }

    /// One link that cannot be removed does not stop the others.
    fn remove_all_owned(&mut self, links: &[String]) -> bool {
        let mut ok = true;
        for link in links {
            ok &= self.remove_owned(link);
        }
        ok
    }

    /// Links a skill into a project; false: something else is at that place.
    fn link_into(&mut self, project: &str, item: &Entry, link: &str, target: &str, exclude: Option<Exclude>) -> Result<bool> {
        let state = link_state(link, target);
        if state == LinkState::Conflict {
            self.output.warn(&format!("CONFLICT (kept): {link}"));
            return Ok(false);
        }
        // Exclude first so Git never reports the machine-specific link.
        if let Some(exclude) = &exclude {
            self.add_exclude(exclude)?;
        }
        if state == LinkState::Missing {
            create_link(link, target)?;
            self.output.out(&format!("LINKED: {link}"));
        }
        self.set_record(link, &item.entry, Some(project), exclude);
        Ok(true)
    }

    fn link_project(&mut self, project: &str, item: &Entry, target: &str, place: Option<&ExcludePlace>) -> bool {
        let mut applied = true;
        for agent in AGENT_FOLDERS {
            let link = agent_link(project, agent, &item.name);
            let exclude = place.map(|place| Exclude { file: place.file.clone(), line: format!("/{}{agent}/skills/{}", place.prefix, item.name) });
            applied &= self.link_into(project, item, &link, target, exclude).unwrap_or_else(|error| {
                self.output.warn(&format!("Link failed: {link} ({error})"));
                false
            });
        }
        applied
    }

    fn apply_project(&mut self, project: &str) -> Result<bool> {
        if !is_folder(project) {
            self.output.warn(&format!("UNAVAILABLE (kept): {project}"));
            self.state.projects[project].available = false;
            return Ok(true);
        }
        self.state.projects[project].available = true;
        let names = match read_project_list(project) {
            Ok(names) => names,
            Err(error) => {
                self.output.warn(&error.message);
                return Ok(false);
            }
        };
        let exclude = self.exclude_of(project)?;
        self.state.projects[project].skills = names.clone();
        let mut ok = true;
        let mut items: Vec<Entry> = Vec::new();
        for entry in &names {
            let item = self.resolve(entry);
            if let Some(taken) = items.iter().find(|taken| taken.name == item.name) {
                self.output.warn(&format!("DUPLICATE (not applied): {entry} in {project}; {} is bound already", taken.entry));
                ok = false;
            } else {
                items.push(item);
            }
        }
        // A link stays while its entry still resolves to the same copy; an offline library keeps it.
        let is_wanted = |record: &LinkRecord| {
            items.iter().filter(|item| item.entry == record.skill).filter_map(|item| Some((item, &self.catalog[item.library?]))).any(|(item, library)| {
                !library.available || (library.skills.contains(&item.name) && same_path(&record.target, &skill_folder(&library.path, &item.name)))
            })
        };
        let own = self.state.links.iter().filter(|(_, record)| record.project.as_ref().is_some_and(|other| same_path(other, project)));
        let unwanted: Vec<String> = own.filter(|(_, record)| !is_wanted(record)).map(|(link, _)| link.clone()).collect();
        ok &= self.remove_all_owned(&unwanted);
        for item in &items {
            let entry = &item.entry;
            match item.library.map(|place| self.catalog[place].available) {
                None => {
                    self.output.warn(&format!("LIBRARY NOT CONNECTED (not applied): {entry} in {project}"));
                    ok = false;
                }
                Some(false) => self.output.warn(&format!("LIBRARY UNAVAILABLE (kept): {entry} in {project}")),
                Some(true) => match self.check(&item.name, item.library) {
                    Err(_) => {
                        self.output.warn(&format!("NOT IN LIBRARY (not applied): {entry} in {project}"));
                        ok = false;
                    }
                    Ok(target) => {
                        if !self.link_project(project, item, &target, exclude.as_ref()) {
                            ok = false;
                        } else if self.choice(&item.name).pending.is_some_and(|pending| same_path(&pending, project)) {
                            // The automatic global choice of a UI connection waits for its success.
                            self.set_choice(&item.name, GlobalChoice::new(false, false, None));
                        }
                    }
                },
            }
        }
        Ok(ok)
    }

    fn apply_global(&mut self, name: &str) -> bool {
        let Some(place) = self.winner(name) else { return true };
        let repo = self.catalog[place].path.clone();
        let target = skill_folder(&repo, name);
        let mut ok = true;
        if self.choice(name).enabled {
            // A link someone else made to the same folder stays theirs: only links this run
            // created, or ones recorded before, become the client's own.
            let own: Vec<String> = global_links(name).into_iter().filter(|link| !is_present(link) || self.record(link).is_some()).collect();
            if let Err(error) = link_skill(self.output, &repo, name) {
                self.output.warn(&error.message);
                ok = false;
            }
            for link in own {
                if link_state(&link, &target) == LinkState::Linked {
                    self.set_record(&link, name, None, None);
                }
            }
            return ok;
        }
        for link in global_links(name) {
            let is_own = self.record(&link).is_some_and(|record| link_target(&link).is_some_and(|found| same_path(&found, &record.target)));
            match link_state(&link, &target) {
                LinkState::Linked if is_own => {
                    if let Err(error) = remove_link(&link) {
                        self.output.warn(&error.message);
                        ok = false;
                        continue;
                    }
                    self.output.out(&format!("UNLINKED: {link}"));
                }
                LinkState::Missing => {}
                _ => self.output.warn(&format!("Foreign global install kept: {link}")),
            }
            self.forget(&link);
        }
        ok
    }

    /// Global links whose copy no longer wins its name, of a skill the library dropped, or
    /// into a vanished temporary library. Links of an offline or foreign library are kept.
    fn remove_stale(&mut self) -> bool {
        let is_stale = |record: &LinkRecord| match self.library_of_target(&record.target) {
            Some(owner) => self.catalog[owner].available && self.winner(&record.skill) != Some(owner),
            None => is_disposable(&record.target),
        };
        let global = self.state.links.iter().filter(|(_, record)| record.project.is_none());
        let stale: Vec<String> = global.filter(|(_, record)| is_stale(record)).map(|(link, _)| link.clone()).collect();
        self.remove_all_owned(&stale)
    }

    /// Brings the links of every registered project and global folder to the saved choices.
    pub fn apply(&mut self) -> Result<bool> {
        let mut ok = true;
        for project in self.projects() {
            ok &= self.apply_project(&project)?;
        }
        // A pending automatic choice is dropped together with the binding that requested it.
        let is_bound = |name: &str, pending: &str| {
            let project = find_key(&self.state.projects, pending).and_then(|key| self.state.projects.get(&key));
            project.is_some_and(|project| project.skills.iter().any(|entry| self.resolve(entry).name == name))
        };
        let pending = self.state.global.iter().filter_map(|(name, choice)| Some((name, choice.pending.as_ref()?)));
        let dropped: Vec<String> = pending.filter(|(name, project)| !is_bound(name, project)).map(|(name, _)| name.clone()).collect();
        for name in dropped {
            self.state.global[&name].pending = None;
        }
        ok &= self.remove_stale();
        for name in self.copies.keys().cloned().collect::<Vec<_>>() {
            ok &= self.apply_global(&name);
        }
        ok &= self.prune_excludes();
        self.save()?;
        Ok(ok)
    }

    /// apply after a change of one binding: troubles of the others do not fail it.
    fn apply_with_others(&mut self) -> Result<()> {
        if !self.apply()? {
            self.output.warn("Some other bindings need attention; see status.");
        }
        Ok(())
    }

    // --- Commands of projects ---------------------------------------------------------------

    /// A UI connection hides a default global skill once the connection is applied.
    fn request_auto_off(&mut self, name: &str, project: &str) {
        let choice = self.choice(name);
        if !choice.manual && choice.enabled && choice.pending.is_none() {
            self.set_choice(name, GlobalChoice::new(true, false, Some(project.to_string())));
        }
    }

    fn is_applied(&self, project: &str, entry: &str) -> bool {
        let item = self.resolve(entry);
        item.library.is_some_and(|place| {
            let target = skill_folder(&self.catalog[place].path, &item.name);
            AGENT_FOLDERS.iter().all(|agent| link_state(&agent_link(project, agent, &item.name), &target) == LinkState::Linked)
        })
    }

    fn registered(&self, folder: &str) -> Result<String> {
        let key = find_key(&self.state.projects, &project_key(folder)?);
        key.ok_or_else(|| Failure::new(format!("Project is not registered: {folder}")))
    }

    fn available(&self, folder: &str) -> Result<String> {
        let project = self.registered(folder)?;
        if !is_folder(&project) {
            fail!("Project folder unavailable; registration kept: {project}");
        }
        Ok(project)
    }

    pub fn register(&mut self, folder: &str) -> Result<i32> {
        if !is_folder(folder) {
            fail!("Project folder not found: {folder}");
        }
        let key = project_key(folder)?;
        if self.catalog.iter().any(|library| covers(&library.path, &key)) {
            fail!("The library itself cannot be a project.");
        }
        let project = find_key(&self.state.projects, &key).unwrap_or(key);
        let names = read_project_list(&project)?;
        self.state.projects.entry(project.clone()).or_insert(KnownProject { available: true, skills: Vec::new() });
        for entry in &names {
            self.request_auto_off(&self.resolve(entry).name, &project);
        }
        self.save()?;
        if !self.apply()? {
            self.output.warn("Some bindings need attention; see status.");
        }
        match names.iter().find(|entry| !self.is_applied(&project, entry)) {
            None => Ok(0),
            Some(missing) => {
                self.output.warn(&format!("Binding not applied: {missing} in {project}"));
                Ok(NOT_APPLIED)
            }
        }
    }

    pub fn unregister(&mut self, folder: &str) -> Result<i32> {
        let project = self.registered(folder)?;
        let available = is_folder(&project);
        let own = self.state.links.iter().filter(|(_, record)| record.project.as_ref().is_some_and(|other| same_path(other, &project)));
        for link in own.map(|(link, _)| link.clone()).collect::<Vec<_>>() {
            if !available {
                self.forget(&link);
            } else if !self.remove_owned(&link) {
                return Ok(1);
            }
        }
        self.state.projects.shift_remove(&project);
        for choice in self.state.global.values_mut() {
            if choice.pending.as_ref().is_some_and(|pending| same_path(pending, &project)) {
                choice.pending = None;
            }
        }
        self.save()?;
        self.apply()?;
        Ok(0)
    }

    /// library: the project gets that library's copy; "": the copy linked globally.
    pub fn bind(&mut self, folder: &str, name: &str, library: &str) -> Result<i32> {
        let project = self.available(folder)?;
        let (entry, place, refusal) = if library.is_empty() {
            (name.to_string(), self.winner(name), format!("Skill is not in a connected library: {name}"))
        } else {
            let Some(place) = self.catalog.iter().position(|item| item.name == library) else { fail!("Library is not connected: {library}") };
            let Some(id) = &self.catalog[place].repo_id else { fail!("Library {library} has no origin; a project cannot name it.") };
            // The same entry for every colleague.
            (format!("{id}:{name}"), Some(place), format!("Skill is not in library {library}: {name}"))
        };
        if let Err(problem) = self.check(name, place) {
            self.output.warn(&problem.message);
            fail!("{refusal}");
        }
        // Another copy of the same skill in this project is replaced.
        let mut names: BTreeSet<String> = read_project_list(&project)?.into_iter().filter(|item| self.resolve(item).name != name).collect();
        names.insert(entry.clone());
        self.request_auto_off(name, &project);
        self.save()?;
        write_project_list(&project, names)?;
        self.apply_with_others()?;
        if self.is_applied(&project, &entry) {
            return Ok(0);
        }
        self.output.warn(&format!("Binding saved but not applied: {entry} in {project}"));
        Ok(NOT_APPLIED)
    }

    pub fn unbind(&mut self, folder: &str, given: &str, choice: &str) -> Result<i32> {
        if !["", "global", "library"].contains(&choice) {
            fail!("Unknown choice: {choice}");
        }
        let project = self.available(folder)?;
        let names = read_project_list(&project)?;
        let mut entry = given.to_string();
        // The plain skill name also removes its library-qualified entry.
        if !names.contains(&entry) {
            let same: Vec<&String> = names.iter().filter(|item| self.resolve(item).name == given).collect();
            if let [only] = same[..] {
                entry = only.clone();
            }
        }
        let name = self.resolve(&entry).name;
        if names.contains(&entry) && choice.is_empty() {
            let mut others = self.state.projects.keys().filter(|other| !same_path(other, &project));
            if !others.any(|other| self.project_skills(other).iter().any(|item| self.resolve(item).name == name)) {
                // The UI asks; cancelling keeps the binding because nothing changed yet.
                self.output.json(json!({ "decision": "last-project", "skill": name, "project": project, "global": self.choice(&name),
                    "choices": ["global", "library"] }));
                return Ok(NEEDS_CHOICE);
            }
        }
        if !choice.is_empty() {
            self.set_choice(&name, GlobalChoice::new(choice == "global", true, None));
            self.save()?;
        }
        write_project_list(&project, names.into_iter().filter(|item| *item != entry).collect())?;
        self.apply_with_others()?;
        Ok(i32::from(AGENT_FOLDERS.iter().any(|agent| self.record(&agent_link(&project, agent, &name)).is_some())))
    }

    pub fn set_global(&mut self, name: &str, value: &str) -> Result<i32> {
        if value != "on" && value != "off" {
            self.output.warn("Expected on or off.");
            return Ok(2);
        }
        let target = self.check(name, self.winner(name)).map_err(|problem| {
            self.output.warn(&problem.message);
            Failure::new(format!("Skill is not in a connected library: {name}"))
        })?;
        let enabled = value == "on";
        self.set_choice(name, GlobalChoice::new(enabled, true, None));
        self.save()?;
        self.apply_with_others()?;
        let applied = global_links(name).iter().all(|link| (link_state(link, &target) == LinkState::Linked) == enabled);
        Ok(i32::from(!applied))
    }

    // --- Status ---------------------------------------------------------------------------------

    pub fn status(&self) -> Result<i32> {
        let mut names = self.projects();
        names.sort();
        let projects: Vec<Value> = names.iter().map(|project| self.project_status(project)).collect();
        let mut libraries = Vec::new();
        let mut skills = Vec::new();
        for (place, library) in self.catalog.iter().enumerate() {
            libraries.push(library_status(library));
            if !library.available {
                continue;
            }
            let updates = update_policies(&library.path);
            let dates = skill_dates(&library.path);
            for name in &library.skills {
                let winner = self.winner(name).unwrap_or(place);
                let active = winner == place;
                let users = projects.iter().filter(|project| {
                    let used = project["skills"].as_array().into_iter().flatten();
                    { used }.any(|item| item["skill"] == *name && item["library"] == library.name)
                });
                let target = skill_folder(&library.path, name);
                let mut global = json!(self.choice(name));
                let links: IndexMap<String, LinkState> = global_links(name).into_iter().map(|link| (link.clone(), link_state(&link, &target))).collect();
                global["links"] = json!(links);
                skills.push(json!({
                    "name": name,
                    "library": library.name,
                    "description": skill_description(&library.path, name),
                    "added": dates.get(name).and_then(|known| known.added.as_ref()),
                    "changed": dates.get(name).and_then(|known| known.changed.as_ref()),
                    // What a project writes to get this very copy.
                    "entry": library.repo_id.as_ref().filter(|_| !active).map_or_else(|| name.clone(), |id| format!("{id}:{name}")),
                    "active": active,
                    "shadowedBy": (!active).then(|| &self.catalog[winner].name),
                    "copies": self.copies[name].iter().map(|copy| &self.catalog[*copy].name).collect::<Vec<_>>(),
                    "preferred": self.preferred.contains_key(name),
                    "projects": users.map(|project| &project["path"]).collect::<Vec<_>>(),
                    "update": updates.get(name),
                    "global": global,
                }));
            }
        }
        // Nothing is connected once the last library was disconnected.
        let format = if self.repo.is_empty() { None } else { Some(format_status(&self.repo)?) };
        self.output.json(json!({ "library": self.repo, "state": bindings_file(), "format": format, "libraries": libraries,
            "skills": skills, "projects": projects }));
        Ok(0)
    }

    fn project_status(&self, project: &str) -> Value {
        let available = is_folder(project);
        let error = (available && read_project_list(project).is_err()).then_some("invalid-list");
        let mut skills = Vec::new();
        for entry in self.project_skills(project) {
            let item = self.resolve(&entry);
            let library = item.library.map(|place| &self.catalog[place]);
            let mut links: IndexMap<String, LinkState> = IndexMap::new();
            let state = match library {
                _ if !available => "unavailable",
                None => "library-missing",
                Some(library) if !library.available => "library-unavailable",
                Some(_) => match self.check(&item.name, item.library) {
                    Err(_) => "missing-skill",
                    Ok(target) => {
                        links = AGENT_FOLDERS.iter().map(|agent| agent_link(project, agent, &item.name)).map(|link| (link.clone(), link_state(&link, &target))).collect();
                        let has = |state| links.values().any(|found| *found == state);
                        if has(LinkState::Conflict) { "conflict" } else if has(LinkState::Missing) { "pending" } else { "applied" }
                    }
                },
            };
            skills.push(json!({ "name": entry, "skill": item.name, "library": library.map(|library| &library.name), "state": state, "links": links }));
        }
        json!({ "path": project, "available": available, "error": error, "skills": skills })
    }

    // --- Connected libraries: order, preferred copies, disconnection --------------------------------

    pub fn libraries(&self) -> Result<i32> {
        if self.catalog.is_empty() {
            self.output.out("No library is connected.");
        }
        for (index, library) in self.catalog.iter().enumerate() {
            let mut line = format!("{}. {}  {}", index + 1, library.name, library.path);
            if let Some(id) = &library.repo_id {
                line += &format!("  ({id})");
            }
            if !library.configured {
                line += "  [this command only]";
            }
            if !library.available {
                line += "  UNAVAILABLE";
            } else if let Some(sync) = read_sync_status(&library.path) {
                line += &if sync.ok { format!("  synced {}", sync.time) } else { format!("  SYNC FAILED {}: {}", sync.time, sync.error.unwrap_or_default()) };
            }
            self.output.out(&line);
        }
        for (name, copies) in self.copies.iter().filter(|(_, copies)| copies.len() > 1) {
            let winner = self.winner(name).unwrap_or(copies[0]);
            let others: Vec<&str> = copies.iter().filter(|place| **place != winner).map(|place| self.catalog[*place].name.as_str()).collect();
            let preferred = if self.preferred.contains_key(name) { " (preferred)" } else { "" };
            self.output.out(&format!("CONFLICT {name}: linked from {}{preferred}; also in {}", self.catalog[winner].name, others.join(", ")));
        }
        Ok(0)
    }

    fn reapply(&mut self, libraries: &[ConfiguredLibrary], prefer: &Preferences) -> Result<bool> {
        write_config(libraries, prefer)?;
        self.load_catalog()?;
        if let Some(first) = self.catalog.first() {
            self.state.library = first.path.clone();
        }
        self.apply()
    }

    /// These libraries first, in this order; an earlier one wins a skill name.
    pub fn order(&mut self, names: &[String]) -> Result<i32> {
        let configured = configured_libraries()?;
        let mut ordered = names.iter().map(|name| find_configured(&configured, name)).collect::<Result<Vec<_>>>()?;
        if names.iter().collect::<HashSet<_>>().len() != names.len() {
            fail!("Each library is named once.");
        }
        ordered.extend(configured.into_iter().filter(|item| !names.contains(&item.name)));
        let ok = self.reapply(&ordered, &preferred_libraries()?)?;
        self.libraries()?;
        Ok(self.links_result(ok))
    }

    /// Takes this library's copy of a skill on this machine; auto: by the order of the list.
    pub fn prefer(&mut self, name: &str, library: &str) -> Result<i32> {
        let configured = configured_libraries()?;
        let mut prefer = preferred_libraries()?;
        if library == "auto" {
            prefer.remove(name);
        } else {
            find_configured(&configured, library)?;
            if !self.copies.get(name).is_some_and(|copies| copies.iter().any(|place| self.catalog[*place].name == library)) {
                fail!("Skill {name} is not in library {library}.");
            }
            prefer.insert(name.to_string(), library.to_string());
        }
        let ok = self.reapply(&configured, &prefer)?;
        if let Some(winner) = self.winner(name) {
            self.output.out(&format!("{name} is linked from {}", self.catalog[winner].name));
        }
        Ok(self.links_result(ok))
    }

    fn links_result(&self, ok: bool) -> i32 {
        if ok {
            return 0;
        }
        self.output.warn("Some links need attention; see status.");
        NOT_APPLIED
    }

    /// Removes the library's links and its configuration entry; the clone stays on disk.
    pub fn disconnect(&mut self, name: &str, flag: &str) -> Result<i32> {
        if !flag.is_empty() && !matches!(flag.to_lowercase().as_str(), "-force" | "--force") {
            fail!("Unknown option: {flag}");
        }
        let configured = configured_libraries()?;
        find_configured(&configured, name)?;
        let Some(library) = self.catalog.iter().find(|item| item.name == name).cloned() else { fail!("Library is not connected: {name}") };
        let path = &library.path;
        if flag.is_empty() && is_folder(path) {
            let has = |args: &[&str]| -> Result<bool> { Ok(git_answer(path, args)?.is_some_and(|text| !text.is_empty())) };
            if has(&["status", "--porcelain", "--", "skills", "sources.json"])? || has(&["rev-list", "@{upstream}..HEAD"])? {
                fail!(
                    "Library {name} has unpublished changes; let them publish (sync) first, or pass --force. The clone stays in {path} either way."
                );
            }
        }
        let root = join(path, &["skills"]);
        let own = self.state.links.iter().filter(|(_, record)| is_inside(&root, &record.target));
        let own: Vec<String> = own.map(|(link, _)| link.clone()).collect();
        let ok = self.remove_all_owned(&own);
        // Links this client did not record are not its own: they stay, with a note.
        for link in library.skills.iter().flat_map(|name| global_links(name)) {
            if link_target(&link).is_some_and(|target| is_inside(&root, &target)) {
                self.output.warn(&format!("Unrecorded link into the disconnected library kept: {link}"));
            }
        }
        if !ok {
            self.save()?;
            fail!("Some links of {name} could not be removed; the library stays connected.");
        }
        if same_path(&self.command_library, path) {
            self.command_library.clear();
        }
        let mut prefer = preferred_libraries()?;
        prefer.retain(|_, chosen| chosen != name);
        let left: Vec<ConfiguredLibrary> = configured.into_iter().filter(|item| item.name != name).collect();
        let ok = self.reapply(&left, &prefer)?;
        self.links_result(ok);
        self.output.out(&format!("DISCONNECTED: {name}; the clone stays in {path}"));
        Ok(0)
    }
}

fn remove_exclude_line(file: &str, line: &str) -> Result<()> {
    if !exists(file) {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&fs::read(file).at(file)?).into_owned();
    let mut lines: Vec<&str> = text.split('\n').collect();
    if let Some(at) = lines.iter().position(|item| item.strip_suffix('\r').unwrap_or(item) == line) {
        lines.remove(at);
        write_text(file, &lines.join("\n"))?;
    }
    Ok(())
}

fn find_configured(configured: &[ConfiguredLibrary], name: &str) -> Result<ConfiguredLibrary> {
    match configured.iter().find(|item| item.name == name) {
        Some(found) => Ok(found.clone()),
        None => {
            let names: Vec<&str> = configured.iter().map(|item| item.name.as_str()).collect();
            fail!("Library is not connected: {name} (connected: {})", names.join(", "))
        }
    }
}

fn library_status(library: &CatalogLibrary) -> Value {
    // A library whose registry cannot be read is unavailable for linking, yet its folder is there.
    let present = is_folder(&library.path);
    json!({
        "name": library.name,
        "path": library.path,
        "url": library.url,
        "repo": library.repo_id,
        "available": library.available,
        "configured": library.configured,
        "skills": library.skills.len(),
        "format": if present { format_status(&library.path).ok() } else { None },
        "sync": if present { read_sync_status(&library.path) } else { None },
    })
}

/// External source and update policy of the skills of one library, by name.
fn update_policies(repo: &str) -> BTreeMap<String, Value> {
    let shared = git_answer(repo, &["show", "refs/remotes/origin/main:sources.json"]).ok().flatten().and_then(|text| Registry::parse(&text).ok());
    let mut result = BTreeMap::new();
    let Ok(local) = Registry::read(repo) else { return result };
    for (name, entry) in local.skills().iter().filter(|(name, entry)| is_skill_name(name) && !is_local(entry)) {
        let source = &entry["source"];
        let folder = source["path"].as_str().filter(|path| !path.is_empty() && *path != ".").map(|path| format!(" {path}")).unwrap_or_default();
        let automatic = is_automatic(entry);
        // A local switch not yet merged into main.
        let pending = shared.as_ref().and_then(|shared| shared.skills().get(name)).is_some_and(|entry| is_automatic(entry) != automatic);
        let policy = if automatic { "auto" } else { "confirm" };
        result.insert(name.clone(), json!({ "source": format!("{}{folder}", source["url"].as_str().unwrap_or_default()), "policy": policy, "pending": pending }));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::is_entry;

    #[test]
    fn entries_of_a_project() {
        for entry in ["skill", "my-skill-2", "owner/repo:skill", "o.w_n/r-1:a"] {
            assert!(is_entry(entry), "{entry}");
        }
        for entry in ["", "Skill", "-a", "a--b", ":skill", "owner:skill", "a/b/c:skill", "owner/repo:", "owner/repo:x:skill", &"a".repeat(65)] {
            assert!(!is_entry(entry), "{entry}");
        }
    }
}
