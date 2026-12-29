//! The installed engine: versions/<version> of each release and "current", a link that
//! schedules and the skillarium command always go through. Two previous versions are kept
//! for rollback. The layout and the state files are those of the versions before 0.9.1.
use std::cmp::Ordering;
use std::fs;
use std::time::Duration;

use serde_json::Value;
use sha2::{Digest, Sha512};

use crate::archive::{ArchiveFile, read_mark, read_tar_gz, read_zip, unpack};
use crate::config::{configured_entries, read_config};
use crate::git::git_answer;
use crate::http::{Request, download, request};
use crate::library::{SUPPORTED_FORMAT, format_of};
use crate::links::{create_link, remove_link};
use crate::locks::{Lock, try_lock};
use crate::schedule::repair_updates;
use crate::system::{
    Failure, Output, Result, Silent, WINDOWS, base_name, create_folder, hex, home_dir, is_file, is_folder, is_present, join, local_app_data, names_in,
    random_id, read_text, remove_file, remove_tree, rename, run, variable, write_file, xdg_folder,
};
use crate::{fail, regex};

/// Versions kept for a rollback.
const KEEP: usize = 2;
const PLATFORM: &str = if WINDOWS { "windows" } else { "linux" };

pub fn engine_home() -> String {
    variable("SKILLARIUM_HOME").unwrap_or_else(|| {
        if WINDOWS { join(&local_app_data(), &["Skillarium"]) } else { join(&xdg_folder("XDG_DATA_HOME", &[".local", "share"]), &["skillarium"]) }
    })
}

fn releases_url() -> String {
    variable("SKILLARIUM_RELEASES").unwrap_or_else(|| "https://github.com/Seekeer/Skillarium/releases".into())
}

fn api_url() -> String {
    variable("SKILLARIUM_API").unwrap_or_else(|| "https://api.github.com/repos/Seekeer/Skillarium".into())
}

// --- Versions ----------------------------------------------------------------------------

fn is_version(text: &str) -> bool {
    regex!(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$").is_match(text)
}

/// Semantic version precedence.
fn compare_versions(left: &str, right: &str) -> Result<Ordering> {
    if let Some(wrong) = [left, right].into_iter().find(|version| !is_version(version)) {
        fail!("Invalid version: {wrong}");
    }
    /// Longer numbers are larger ones: they have no leading zeros.
    fn number(text: &str) -> (usize, &str) {
        (text.len(), text)
    }
    let split = |version| -> (&str, Option<&str>) { str::split_once(version, '-').map_or((version, None), |(core, suffix)| (core, Some(suffix))) };
    let ((left, before), (right, after)) = (split(left), split(right));
    let order = left.split('.').map(number).cmp(right.split('.').map(number));
    Ok(order.then_with(|| match (before, after) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(before), Some(after)) => {
            // Numbers come before words.
            let key = |part| -> (bool, usize, &str) {
                let is_word = !str::bytes(part).all(|letter| letter.is_ascii_digit());
                (is_word, if is_word { 0 } else { part.len() }, part)
            };
            before.split('.').map(key).cmp(after.split('.').map(key))
        }
    }))
}

fn is_newer(version: &str, installed: Option<&str>) -> Result<bool> {
    Ok(match installed {
        Some(installed) => compare_versions(version, installed)? == Ordering::Greater,
        None => true,
    })
}

pub fn version_of(folder: &str) -> Option<String> {
    read_mark(folder, "VERSION")
}

fn read_state(home: &str, name: &str) -> String {
    read_text(&join(home, &[name])).map(|text| text.trim().to_string()).unwrap_or_default()
}

pub fn channel_of(home: &str) -> &'static str {
    if read_state(home, "channel") == "beta" { "beta" } else { "stable" }
}

/// The channel asked for, or the one of this machine when it is "".
fn parse_channel(given: &str, home: &str) -> Result<&'static str> {
    match given {
        "" => Ok(channel_of(home)),
        "stable" => Ok("stable"),
        "beta" => Ok("beta"),
        _ => fail!("Unknown channel: {given}"),
    }
}

/// Versions by their last activation, the newest last.
fn history(home: &str) -> Vec<String> {
    read_state(home, "history").lines().filter(|line| !line.is_empty()).map(str::to_string).collect()
}

fn write_history(home: &str, versions: &[String]) -> Result<()> {
    let next = join(home, &["history.new"]);
    write_file(&next, format!("{}\n", versions.join("\n")))?;
    rename(&next, &join(home, &["history"]))
}

/// Points current at a version and records the order of activation.
fn activate(home: &str, version: &str) -> Result<()> {
    let (current, next) = (join(home, &["current"]), join(home, &["current.new"]));
    if is_present(&next) {
        remove_link(&next)?;
    }
    if WINDOWS {
        create_link(&next, &join(home, &["versions", version]))?;
        // A junction cannot be renamed over another one: the gap is a few milliseconds.
        if is_present(&current) {
            remove_link(&current)?;
        }
    } else {
        create_link(&next, &join("versions", &[version]))?;
    }
    rename(&next, &current)?;
    let mut versions = history(home);
    versions.retain(|item| item != version);
    versions.push(version.to_string());
    write_history(home, &versions)
}

/// Keeps the current version and the two most recently active others.
fn prune(home: &str) -> Result<()> {
    let current = version_of(&join(home, &["current"]));
    let mut kept: Vec<String> = history(home).into_iter().rev().filter(|item| Some(item) != current.as_ref()).take(KEEP).collect();
    kept.extend(current);
    let versions = join(home, &["versions"]);
    for name in names_in(&versions)? {
        let folder = join(&versions, &[&name]);
        // .incoming-*: an installation that was killed; one that is running is minutes old at most.
        if if name.starts_with('.') { is_old(&folder) } else { !kept.contains(&name) } {
            // A running program keeps its folder; the next update tries again.
            let _ = remove_tree(&folder);
        }
    }
    let mut versions = history(home);
    versions.retain(|item| kept.contains(item));
    write_history(home, &versions)
}

/// Untouched for an hour.
fn is_old(path: &str) -> bool {
    let age = fs::metadata(path).and_then(|data| data.modified()).ok().and_then(|time| time.elapsed().ok());
    age.is_some_and(|age| age > Duration::from_secs(3600))
}

fn update_lock(home: &str) -> Result<Lock> {
    create_folder(&join(home, &["versions"]))?;
    try_lock(&join(home, &[".lock"]))?.ok_or_else(|| Failure::new("Another Skillarium update is running."))
}

// --- Whether an engine works here --------------------------------------------------------------

/// The client of an engine folder for this system.
pub fn client_program(engine: &str) -> String {
    let name = if WINDOWS { "skillarium.exe".to_string() } else { format!("skillarium-{}", std::env::consts::ARCH) };
    join(engine, &["client", "dist", &name])
}

/// Starts the client of an engine before that engine becomes current: a machine whose
/// client is forbidden, damaged or missing could not even be rolled back. An engine before
/// 0.9.1 is a set of scripts and always starts. False: it has none for this system, as the message says.
fn check_engine(output: &dyn Output, engine: &str) -> Result<bool> {
    let program = client_program(engine);
    let version = version_of(engine).unwrap_or_default();
    if !is_file(&program) {
        let is_scripts = is_file(&join(engine, &["scripts", if WINDOWS { "client.ps1" } else { "client.sh" }]));
        if !is_scripts {
            output.warn(&format!("Skillarium {version} has no client for this system ({} {}). Skipped.", std::env::consts::OS, std::env::consts::ARCH));
        }
        return Ok(is_scripts);
    }
    let answer = match run(&program, &["--version"], &[], &[]) {
        Ok(result) if result.code != 0 => format!("exit code {}", result.code),
        Ok(result) => String::from_utf8_lossy(&result.stdout).trim().to_string(),
        Err(error) => error.message,
    };
    if answer != version {
        fail!("Skillarium {version} does not start on this computer ({answer}). Nothing changed; the next self-update tries again.");
    }
    Ok(true)
}

// --- Releases -------------------------------------------------------------------------------

struct ReleaseFile {
    name: String,
    url: String,
    sha512: String,
    size: usize,
}

impl ReleaseFile {
    fn of(entry: &Value) -> Option<Self> {
        let sha512 = entry["sha512"].as_str().filter(|text| regex!("^[0-9a-f]{128}$").is_match(text))?;
        let name = base_name(entry["file"].as_str().unwrap_or("app"));
        Some(Self { name, url: entry["url"].as_str()?.to_string(), sha512: sha512.to_string(), size: entry["size"].as_u64()? as usize })
    }

    /// Downloads the file and checks its size and checksum.
    fn download(&self, progress: &dyn Fn(usize)) -> Result<Vec<u8>> {
        let data = download(&self.url, progress)?;
        if data.len() != self.size || hex(&Sha512::digest(&data)) != self.sha512 {
            fail!("Checksum mismatch for {}; nothing changed.", self.url);
        }
        Ok(data)
    }
}

struct Feed {
    version: String,
    min: u64,
    max: u64,
    archive: ReleaseFile,
    document: String,
}

impl Feed {
    fn parse(document: String, wanted: &str) -> Option<Self> {
        let feed: Value = serde_json::from_str(&document).ok()?;
        let version = feed["version"].as_str().filter(|version| is_version(version) && (wanted.is_empty() || *version == wanted))?.to_string();
        let min = if feed["format"]["min"].is_null() { 1 } else { feed["format"]["min"].as_u64()? };
        let archive = ReleaseFile::of(&feed["engine"][PLATFORM])?;
        Some(Self { version, min, max: feed["format"]["max"].as_u64()?, archive, document })
    }

    /// The newest release of a channel, or the version asked for.
    fn read(channel: &str, version: &str) -> Result<Self> {
        let releases = releases_url();
        let folder = if !version.is_empty() {
            if !is_version(version) {
                fail!("Invalid version: {version}");
            }
            format!("{releases}/download/v{version}")
        } else if channel == "beta" {
            let url = format!("{}/releases?per_page=20", api_url());
            let answer = request(&Request { headers: &[("Accept", "application/vnd.github+json")], ..Request::get(&url) })?;
            if answer.status != 200 {
                fail!("Download failed ({}): {url}", answer.status);
            }
            let items: Value = serde_json::from_slice(&answer.body).unwrap_or_default();
            let newest = items.as_array().into_iter().flatten().find(|item| item["draft"] != true);
            match newest.and_then(|item| item["tag_name"].as_str()) {
                Some(tag) => format!("{releases}/download/{tag}"),
                None => fail!("No Skillarium releases published."),
            }
        } else {
            format!("{releases}/latest/download")
        };
        // latest.json is alone in the releases before 0.9.0.
        let mut url = format!("{folder}/feed.json");
        let mut answer = request(&Request::get(&url))?;
        if answer.status == 404 {
            url = format!("{folder}/latest.json");
            answer = request(&Request::get(&url))?;
        }
        if answer.status != 200 {
            fail!("Cannot read {url}: {}", answer.status);
        }
        let feed = Self::parse(String::from_utf8_lossy(&answer.body).into_owned(), version);
        feed.ok_or_else(|| Failure::new(format!("Invalid release feed: {url}")))
    }
}

/// Downloads the app of the release an engine came from: its file name and content; None when
/// that release has no app for this system.
pub fn download_app(engine: &str) -> Result<Option<(String, Vec<u8>)>> {
    let release: Value = read_text(&join(engine, &["release.json"])).ok().and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default();
    let Some(file) = ReleaseFile::of(&release["app"][PLATFORM]) else { return Ok(None) };
    let data = file.download(&|_| {})?;
    Ok(Some((file.name, data)))
}

/// The app of a release that is newer than the installed one.
pub struct NewerApp {
    pub version: String,
    file: ReleaseFile,
}

impl NewerApp {
    /// Of the newest release of the channel of this machine; None: there is none for this system.
    pub fn find(installed: &str) -> Result<Option<Self>> {
        let feed = Feed::read(channel_of(&engine_home()), "")?;
        let release: Value = serde_json::from_str(&feed.document).unwrap_or_default();
        let file = ReleaseFile::of(&release["app"][PLATFORM]);
        Ok(file.filter(|_| is_newer(&feed.version, Some(installed)).unwrap_or(false)).map(|file| Self { version: feed.version, file }))
    }

    /// Puts the installer into an empty folder and returns its path. progress: of 100.
    pub fn download(&self, folder: &str, progress: &dyn Fn(usize)) -> Result<String> {
        let data = self.file.download(&|bytes| progress(bytes * 100 / self.file.size.max(1)))?;
        remove_tree(folder)?;
        create_folder(folder)?;
        let installer = join(folder, &[&self.file.name]);
        write_file(&installer, data)?;
        Ok(installer)
    }
}

/// Every library this machine uses: the connected ones, plus SKILLARIUM_LIBRARY when it is a
/// folder outside them (a name there means one of the connected libraries).
fn used_libraries() -> Result<Vec<String>> {
    let entries = configured_entries(&read_config()?);
    let mut paths: Vec<String> = entries.iter().map(|item| item.path.clone()).collect();
    if let Some(library) = variable("SKILLARIUM_LIBRARY") {
        let is_name = !library.contains(['\\', '/', ':']) && entries.iter().any(|item| item.name == library);
        if !is_name && !paths.contains(&library) {
            paths.push(library);
        }
    }
    Ok(paths)
}

/// Highest format of the library working tree and its shared branch; None without a library.
fn used_format(library: &str) -> Option<u64> {
    let file = join(library, &["agent-skills.json"]);
    if !is_file(&file) {
        return None;
    }
    let shared = git_answer(library, &["show", "@{upstream}:agent-skills.json"]).ok().flatten();
    // An unreadable one says nothing.
    [read_text(&file).ok(), shared].into_iter().flatten().filter_map(|text| format_of(&text).ok()).max()
}

/// A release is installed only when it understands every connected library.
fn is_compatible(output: &dyn Output, feed: &Feed) -> Result<bool> {
    let mut ok = true;
    for library in used_libraries()? {
        let Some(format) = used_format(&library).filter(|format| *format > feed.max || *format < feed.min) else { continue };
        let range = if format > feed.max { format!("supports library format up to {}", feed.max) } else { format!("needs library format {} or newer", feed.min) };
        output.warn(&format!("Skillarium {} {range}; the library has {format} ({library}). Skipped.", feed.version));
        ok = false;
    }
    Ok(ok)
}

/// The files of an engine archive for this system.
fn read_archive(archive: &[u8]) -> Result<Vec<ArchiveFile>> {
    if WINDOWS { read_zip(archive) } else { read_tar_gz(archive) }
}

/// Unpacks a release into versions/, unless it is there, and starts it. repair: also in place of
/// one that does not start any more. False: there is none for this system.
fn fetch_version(output: &dyn Output, home: &str, feed: &Feed, repair: bool) -> Result<bool> {
    let target = join(home, &["versions", &feed.version]);
    if version_of(&target).is_none() || (repair && !matches!(check_engine(&Silent, &target), Ok(true))) {
        let archive = feed.archive.download(&|_| {})?;
        let files = read_archive(&archive).map_err(|error| Failure::new(format!("Broken archive: {} ({error})", feed.archive.url)))?;
        place_version(home, &feed.version, |folder| {
            unpack(&files, folder)?;
            // The feed stays with the version: the server pins the library's PR check to it.
            write_file(&join(folder, &["release.json"]), &feed.document)
        })?;
    }
    check_engine(output, &target)
}

/// Fills a new folder and moves it into place, so a version is either complete or absent.
fn place_version(home: &str, version: &str, fill: impl FnOnce(&str) -> Result<()>) -> Result<()> {
    let versions = join(home, &["versions"]);
    let incoming = crate::system::Disposable(join(&versions, &[&format!(".incoming-{}", random_id(8))]));
    let folder = join(&incoming.0, &["engine"]);
    create_folder(&folder)?;
    fill(&folder)?;
    if version_of(&folder).as_deref() != Some(version) {
        fail!("Broken engine {version}.");
    }
    let target = join(&versions, &[version]);
    remove_tree(&target)?;
    rename(&folder, &target)
}

/// The skillarium command: it runs whatever engine is current.
fn install_command(output: &dyn Output, home: &str) -> Result<()> {
    if WINDOWS {
        let file = join(home, &["bin", "skillarium.cmd"]);
        // The one of an engine before 0.9.1 works as well and may be running this very command:
        // cmd.exe reads a batch file line by line and would go on in the middle of another one.
        if is_file(&file) {
            return Ok(());
        }
        create_folder(&join(home, &["bin"]))?;
        // Its own location instead of a written path: a .cmd file cannot hold every user name.
        let text = "@echo off\n\
            rem Managed by Skillarium\n\
            setlocal\n\
            for %%I in (\"%~dp0..\") do set \"SKILLARIUM_HOME=%%~fI\"\n\
            if exist \"%SKILLARIUM_HOME%\\current\\client\\dist\\skillarium.exe\" goto client\n\
            rem An engine before 0.9.1, after a rollback.\n\
            powershell.exe -NoProfile -ExecutionPolicy Bypass -File \"%SKILLARIUM_HOME%\\current\\scripts\\skillarium.ps1\" %*\n\
            exit /b %errorlevel%\n\
            :client\n\
            \"%SKILLARIUM_HOME%\\current\\client\\dist\\skillarium.exe\" %*\n";
        return write_file(&file, text.replace('\n', "\r\n"));
    }
    let folder = variable("SKILLARIUM_BIN").unwrap_or_else(|| join(&home_dir(), &[".local", "bin"]));
    let (command, next) = (join(&folder, &["skillarium"]), join(&folder, &["skillarium.new"]));
    create_folder(&folder)?;
    let text = format!(
        "#!/usr/bin/env bash\n# Managed by Skillarium\nexport SKILLARIUM_HOME='{}'\nexec bash \"$SKILLARIUM_HOME/current/scripts/skillarium.sh\" \"$@\"\n",
        home.replace('\'', "'\\''")
    );
    write_file(&next, text)?;
    crate::archive::set_executable(&next, true)?;
    rename(&next, &command)?;
    if !variable("PATH").unwrap_or_default().split(':').any(|item| item == folder) {
        output.err(&format!("Add {folder} to PATH to run skillarium from any shell."));
    }
    Ok(())
}

// --- Commands ----------------------------------------------------------------------------------

/// version and channel: "" for the newest release of the channel of this machine.
pub fn install(output: &dyn Output, version: &str, channel: &str) -> Result<()> {
    let home = engine_home();
    let channel = parse_channel(channel, &home)?;
    let _lock = update_lock(&home)?;
    let feed = Feed::read(channel, version)?;
    if !is_compatible(output, &feed)? {
        fail!("Skillarium {} cannot read this library; nothing installed.", feed.version);
    }
    if !fetch_version(output, &home, &feed, true)? {
        fail!("Skillarium {} cannot run here; nothing installed.", feed.version);
    }
    activate(&home, &feed.version)?;
    write_file(&join(&home, &["channel"]), format!("{channel}\n"))?;
    remove_file(&join(&home, &["skip"]))?;
    install_command(output, &home)?;
    prune(&home)?;
    output.out(&format!("INSTALLED: Skillarium {} in {}", feed.version, join(&home, &["current"])));
    Ok(())
}

pub fn self_update(output: &dyn Output, channel: &str) -> Result<()> {
    let home = engine_home();
    let channel = parse_channel(channel, &home)?;
    let lock = update_lock(&home)?;
    write_file(&join(&home, &["channel"]), format!("{channel}\n"))?;
    let current = version_of(&join(&home, &["current"]));
    let feed = Feed::read(channel, "")?;
    let is_newer = is_newer(&feed.version, current.as_deref())?;
    let shown = current.unwrap_or_else(|| "none".into());
    if !is_newer {
        output.out(&format!("Up to date: Skillarium {shown} ({channel})"));
    } else if feed.version == read_state(&home, "skip") {
        output.err(&format!("Skillarium {} was rolled back; skipped until a newer release.", feed.version));
    } else if is_compatible(output, &feed)? && fetch_version(output, &home, &feed, false)? {
        activate(&home, &feed.version)?;
        prune(&home)?;
        output.out(&format!("UPDATED: Skillarium {shown} -> {}", feed.version));
    }
    drop(lock);
    follow_engine(output, &home);
    Ok(())
}

fn follow_engine(output: &dyn Output, home: &str) {
    if let Err(error) = repair_updates(output, home) {
        output.warn(&format!("Self-update task unchanged: {error}"));
    }
}

pub fn rollback(output: &dyn Output) -> Result<()> {
    let home = engine_home();
    let lock = update_lock(&home)?;
    let Some(current) = version_of(&join(&home, &["current"])) else { fail!("Skillarium is not installed.") };
    let skipped = read_state(&home, "skip");
    let folder = |version: &str| join(&home, &["versions", version]);
    // A version rolled back before is not a target either.
    let previous = history(&home).into_iter().rev().find(|item| *item != current && *item != skipped && version_of(&folder(item)).is_some());
    let Some(previous) = previous else { fail!("No previous version to roll back to.") };
    if !check_engine(output, &folder(&previous))? {
        fail!("Skillarium {previous} cannot run here; nothing changed.");
    }
    write_file(&join(&home, &["skip"]), format!("{current}\n"))?;
    activate(&home, &previous)?;
    output.out(&format!("ROLLED BACK: Skillarium {current} -> {previous}; {current} is skipped until a newer release"));
    drop(lock);
    follow_engine(output, &home);
    Ok(())
}

pub fn show_engine_status(output: &dyn Output) -> Result<()> {
    let home = engine_home();
    let current = version_of(&join(&home, &["current"])).unwrap_or_else(|| "not installed".into());
    output.out(&format!("Skillarium: {current} ({}) in {home}", channel_of(&home)));
    let versions = join(&home, &["versions"]);
    if is_folder(&versions) {
        let names: Vec<String> = names_in(&versions)?.into_iter().filter(|name| !name.starts_with('.')).collect();
        output.out(&format!("Installed versions: {}", names.join(" ")));
    }
    let skipped = read_state(&home, "skip");
    if !skipped.is_empty() {
        output.out(&format!("Skipped after rollback: {skipped}"));
    }
    let libraries = used_libraries()?;
    if libraries.is_empty() {
        output.out("Library: not configured");
    }
    for library in libraries {
        let format = used_format(&library);
        let mode = if format.is_some_and(|format| format > SUPPORTED_FORMAT) { "read-only (update Skillarium)" } else { "normal" };
        let format = format.map_or("unknown".into(), |format| format.to_string());
        output.out(&format!("Library: {library}; format {format}, engine supports {SUPPORTED_FORMAT}; mode: {mode}"));
    }
    Ok(())
}

/// The engine schedules and links go through; None before the first installation.
pub fn installed_engine() -> Option<String> {
    let current = join(&engine_home(), &["current"]);
    version_of(&current).map(|_| current)
}

/// The app carries the engine of its own release as an archive for its system: it is placed
/// into versions/ and becomes current unless current is already newer (a beta self-update), so
/// the app never downgrades it.
pub fn deploy_bundled_engine(output: &dyn Output, archive: &[u8], home: &str) -> Result<()> {
    deploy_files(output, &read_archive(archive)?, home)
}

fn deploy_files(output: &dyn Output, files: &[ArchiveFile], home: &str) -> Result<()> {
    let version = files.iter().find(|file| file.name == "VERSION").map(|file| String::from_utf8_lossy(&file.data).trim().to_string());
    let Some(version) = version.filter(|version| is_version(version)) else { fail!("The app has no engine.") };
    let placed = join(home, &["versions", &version]);
    let _lock = update_lock(home)?;
    if version_of(&placed).as_ref() != Some(&version) {
        place_version(home, &version, |folder| unpack(files, folder))?;
    }
    let installed = version_of(&join(home, &["current"])).filter(|version| is_version(version));
    if is_newer(&version, installed.as_deref())? && check_engine(output, &placed)? {
        activate(home, &version)?;
        prune(home)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::Kind;
    use crate::system::{Collected, Disposable, temp_dir};

    #[test]
    fn versions_follow_semantic_precedence() {
        let order = ["0.9.0", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-beta.x", "1.0.0", "1.0.1", "1.10.0", "99999999999999999999.0.0"];
        for (left, a) in order.iter().enumerate() {
            for (right, b) in order.iter().enumerate() {
                assert_eq!(compare_versions(a, b).unwrap(), left.cmp(&right), "{a} {b}");
            }
        }
        for wrong in ["1.0", "01.0.0", "1.0.0-", "v1.0.0", ""] {
            assert!(compare_versions(wrong, "1.0.0").unwrap_err().message.contains("Invalid version"), "{wrong}");
        }
    }

    /// An engine before 0.9.1: scripts and no program.
    fn bundle(version: &str) -> Vec<ArchiveFile> {
        let file = |name: &str| ArchiveFile { name: name.into(), kind: Kind::File, executable: false, data: format!("{version}\n").into_bytes() };
        ["scripts/client.ps1", "scripts/client.sh", "VERSION"].map(file).into()
    }

    #[test]
    fn the_engine_of_the_app_becomes_current_and_follows_its_updates() {
        let root = Disposable(join(&temp_dir(), &[&format!("skillarium app engine {}", random_id(4))]));
        let output = Collected::default();
        let (home, versions) = (join(&root.0, &["home"]), join(&root.0, &["home", "versions"]));
        let current = || version_of(&join(&home, &["current"])).unwrap();
        for version in ["0.1.0", "0.1.0", "0.2.0"] {
            deploy_files(&output, &bundle(version), &home).unwrap();
            assert_eq!(current(), version);
        }
        assert!(crate::system::is_link(&join(&home, &["current"])));
        assert_eq!(history(&home), ["0.1.0", "0.2.0"]);
        // An older app (or a newer engine from a beta self-update) never downgrades current.
        deploy_files(&output, &bundle("0.1.0"), &home).unwrap();
        assert_eq!(current(), "0.2.0");
        for version in ["0.3.0", "0.4.0", "0.5.0"] {
            deploy_files(&output, &bundle(version), &home).unwrap();
        }
        assert_eq!(names_in(&versions).unwrap(), ["0.3.0", "0.4.0", "0.5.0"]);

        // An engine whose client does not start, or that has none, does not replace a working one.
        let mut dead = bundle("0.6.0");
        dead.push(ArchiveFile { name: client_program(""), kind: Kind::File, executable: true, data: b"This is not a program.".to_vec() });
        let refusal = deploy_files(&output, &dead, &home).unwrap_err().message;
        assert!(refusal.contains("Skillarium 0.6.0 does not start on this computer"), "{refusal}");
        deploy_files(&output, &bundle("0.7.0")[2..], &home).unwrap();
        assert!(output.messages.borrow().last().unwrap().contains("has no client for this system"));
        assert_eq!(current(), "0.5.0");

        // Another update is running: nothing changes under it.
        let lock = update_lock(&home).unwrap();
        assert!(deploy_files(&output, &bundle("0.8.0"), &home).unwrap_err().message.contains("Another Skillarium update"));
        drop(lock);
    }

    #[test]
    fn an_app_without_an_engine_deploys_nothing() {
        let root = Disposable(join(&temp_dir(), &[&format!("skillarium app engine {}", random_id(4))]));
        let home = join(&root.0, &["home"]);
        assert!(deploy_files(&Collected::default(), &bundle("next"), &home).unwrap_err().message.contains("no engine"));
        assert!(deploy_bundled_engine(&Collected::default(), b"", &home).is_err());
        assert!(!is_present(&home));
    }
}
