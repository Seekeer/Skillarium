//! The machine: folders, messages, processes and small file helpers.
//!
//! Paths are text: they are stored in JSON files, compared and printed as text, the same way
//! as the clients before 0.9.1 did it.
use std::cell::RefCell;
use std::io::{self, Write};
use std::path::{MAIN_SEPARATOR, Path};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use std::{env, fmt, fs, thread};

use indexmap::IndexMap;
use serde_json::Value;

pub const WINDOWS: bool = cfg!(windows);

pub type Result<T> = std::result::Result<T, Failure>;

/// Expected refusal: its message is shown as is.
#[derive(Debug, Clone)]
pub struct Failure {
    pub message: String,
    pub code: i32,
    /// No answer at all from a server, unlike an error status.
    pub network: bool,
}

impl Failure {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), code: 1, network: false }
    }

    /// The command itself is wrong.
    pub fn usage(message: impl Into<String>) -> Self {
        Self { code: 2, ..Self::new(message) }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

/// Ends the function with a Failure.
#[macro_export]
macro_rules! fail {
    ($($text:tt)*) => { return Err($crate::system::Failure::new(format!($($text)*))) };
}

/// A regular expression that is compiled once.
#[macro_export]
macro_rules! regex {
    ($pattern:expr) => {{
        static REGEX: std::sync::OnceLock<regex_lite::Regex> = std::sync::OnceLock::new();
        REGEX.get_or_init(|| regex_lite::Regex::new($pattern).expect("a valid expression"))
    }};
}

/// Names the file in an error of the system.
pub trait At<T> {
    fn at(self, path: &str) -> Result<T>;
}

impl<T> At<T> for io::Result<T> {
    fn at(self, path: &str) -> Result<T> {
        self.map_err(|error| Failure::new(format!("{error}: {path}")))
    }
}

// --- Messages ------------------------------------------------------------------

/// What the client talks to: the terminal for the command, a list for the app.
pub trait Output {
    fn out(&self, line: &str);
    fn err(&self, line: &str);
    fn json(&self, value: Value);

    fn warn(&self, message: &str) {
        self.err(&format!("WARNING: {message}"));
    }

    /// What does not belong on a command line, where other programs see it: standard input.
    fn input(&self) -> Result<String> {
        io::read_to_string(io::stdin()).at("-")
    }
}

pub struct Terminal;

/// Nobody may read any more: that is no reason to stop.
fn write_line(mut stream: impl Write, line: &str) {
    let _ = stream.write_all(format!("{line}\n").as_bytes()).and_then(|()| stream.flush());
}

impl Output for Terminal {
    fn out(&self, line: &str) {
        write_line(io::stdout().lock(), line);
    }

    fn err(&self, line: &str) {
        write_line(io::stderr().lock(), line);
    }

    fn json(&self, value: Value) {
        self.out(&value.to_string());
    }
}

pub struct Silent;

impl Output for Silent {
    fn out(&self, _: &str) {}
    fn err(&self, _: &str) {}
    fn json(&self, _: Value) {}
}

/// Collects the messages and the JSON answer of one call of the app.
#[derive(Default)]
pub struct Collected {
    pub given: String,
    pub messages: RefCell<Vec<String>>,
    pub value: RefCell<Value>,
}

impl Output for Collected {
    fn out(&self, text: &str) {
        let lines = text.lines().map(str::trim).filter(|line| !line.is_empty());
        self.messages.borrow_mut().extend(lines.map(str::to_string));
    }

    fn err(&self, text: &str) {
        self.out(text);
    }

    fn json(&self, value: Value) {
        *self.value.borrow_mut() = value;
    }

    fn input(&self) -> Result<String> {
        Ok(self.given.clone())
    }
}

// --- Folders -------------------------------------------------------------------

/// A variable of the environment; an empty one counts as absent.
pub fn variable(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

pub fn home_dir() -> String {
    variable(if WINDOWS { "USERPROFILE" } else { "HOME" })
        .or_else(|| env::home_dir().map(|folder| text_of(&folder)))
        .unwrap_or_default()
}

pub fn local_app_data() -> String {
    variable("LOCALAPPDATA").unwrap_or_else(|| join(&home_dir(), &["AppData", "Local"]))
}

/// A folder of the XDG specification, or its default place in the home folder.
pub fn xdg_folder(name: &str, default: &[&str]) -> String {
    variable(name).unwrap_or_else(|| join(&home_dir(), default))
}

pub fn config_file() -> String {
    if WINDOWS {
        let folder = variable("APPDATA").unwrap_or_else(|| join(&home_dir(), &["AppData", "Roaming"]));
        return join(&folder, &["Skillarium", "config.json"]);
    }
    join(&xdg_folder("XDG_CONFIG_HOME", &[".config"]), &["skillarium", "config.json"])
}

/// Copies of external sources; on Windows also the local state.
pub fn cache_dir() -> String {
    if WINDOWS { join(&local_app_data(), &["agent-skills"]) } else { join(&xdg_folder("XDG_CACHE_HOME", &[".cache"]), &["agent-skills"]) }
}

/// Bindings and link ownership: local, never published.
pub fn state_dir() -> String {
    if WINDOWS { cache_dir() } else { join(&xdg_folder("XDG_STATE_HOME", &[".local", "state"]), &["agent-skills"]) }
}

pub fn temp_dir() -> String {
    without_slash(&text_of(&env::temp_dir()))
}

/// A program of Windows itself, never another one found earlier in PATH.
#[cfg(windows)]
pub fn system32(name: &str) -> String {
    join(&variable("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()), &["System32", name])
}

// --- Processes -----------------------------------------------------------------

pub struct RunResult {
    pub code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

/// A program of PATH on Windows, as a full path: an entry of PATH that is not one would be
/// looked for in the current folder, which may be anyone's project.
fn find_program(name: &str) -> Result<String> {
    if !WINDOWS || Path::new(name).is_absolute() {
        return Ok(name.to_string());
    }
    let folders = variable("PATH").unwrap_or_default();
    folders
        .split(';')
        .map(|folder| folder.trim_matches('"'))
        .filter(|folder| Path::new(folder).is_absolute())
        .map(|folder| join(folder, &[&format!("{name}.exe")]))
        .find(|file| is_file(file))
        .ok_or_else(|| Failure::new(format!("{name} is not installed or not in PATH.")))
}

/// What a program of the system gets instead of the environment of an AppImage, which puts its
/// own folders in front of LD_LIBRARY_PATH, PATH, PERLLIB and others: Git would load libraries
/// of another system. None: the variable was not there before.
#[cfg_attr(windows, allow(dead_code))]
fn without_folder(folder: &str, variables: impl Iterator<Item = (String, String)>) -> Vec<(String, Option<String>)> {
    variables
        .filter(|(_, value)| value.split(':').any(|part| part.starts_with(folder)))
        .map(|(name, value)| {
            let rest: Vec<&str> = value.split(':').filter(|part| !part.is_empty() && !part.starts_with(folder)).collect();
            (name, Some(rest.join(":")).filter(|rest| !rest.is_empty()))
        })
        .collect()
}

/// Runs a program without a console window; a program that cannot start is a Failure.
pub fn run(file: &str, args: &[&str], environment: &[(&str, &str)], input: &[u8]) -> Result<RunResult> {
    let mut command = Command::new(find_program(file)?);
    #[cfg(unix)]
    if let Some(image) = variable("APPDIR") {
        let text = |value: std::ffi::OsString| value.to_string_lossy().into_owned();
        for (name, value) in without_folder(&image, env::vars_os().map(|(name, value)| (text(name), text(value)))) {
            match value {
                Some(value) => command.env(name, value),
                None => command.env_remove(name),
            };
        }
        // The image is also the current folder; a program that stays would keep it mounted.
        command.current_dir("/");
    }
    command.args(args).envs(environment.iter().copied());
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().map_err(|error| match error.kind() {
        io::ErrorKind::NotFound => Failure::new(format!("{file} is not installed or not in PATH.")),
        _ => Failure::new(format!("Cannot run {file}: {error}")),
    })?;
    let stdin = child.stdin.take();
    let result = thread::scope(|scope| {
        // A program that ends without reading its input is judged by its exit code.
        scope.spawn(move || stdin.map(|mut stream| stream.write_all(input)));
        child.wait_with_output()
    });
    let result = result.map_err(|error| Failure::new(format!("Cannot run {file}: {error}")))?;
    Ok(RunResult { code: result.status.code().unwrap_or(1), stdout: result.stdout, stderr: result.stderr })
}

pub fn sleep(milliseconds: u64) {
    thread::sleep(Duration::from_millis(milliseconds));
}

// --- Files ---------------------------------------------------------------------

pub fn text_of(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

pub fn without_mark(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

/// Text of a file without its byte order mark.
pub fn read_text(file: &str) -> Result<String> {
    let bytes = fs::read(file).at(file)?;
    Ok(without_mark(&String::from_utf8_lossy(&bytes)).to_string())
}

pub fn exists(path: &str) -> bool {
    Path::new(path).exists()
}

pub fn is_file(path: &str) -> bool {
    Path::new(path).is_file()
}

pub fn is_folder(path: &str) -> bool {
    Path::new(path).is_dir()
}

/// Something is at this path, be it a link to nowhere.
pub fn is_present(path: &str) -> bool {
    fs::symlink_metadata(path).is_ok()
}

/// A symbolic link or a junction.
pub fn is_link(path: &str) -> bool {
    fs::symlink_metadata(path).is_ok_and(|data| data.file_type().is_symlink())
}

pub fn create_folder(folder: &str) -> Result<()> {
    fs::create_dir_all(folder).at(folder)
}

pub fn write_file(file: &str, data: impl AsRef<[u8]>) -> Result<()> {
    fs::write(file, data).at(file)
}

/// Names in a folder, sorted.
pub fn names_in(folder: &str) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(folder).at(folder)? {
        names.push(entry.at(folder)?.file_name().to_string_lossy().into_owned());
    }
    names.sort();
    Ok(names)
}

/// Removes a file; one that is not there is no error.
pub fn remove_file(file: &str) -> Result<()> {
    match fs::remove_file(file) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error).at(file),
        _ => Ok(()),
    }
}

/// Removes a folder with everything in it, links not followed; a missing one is no error.
pub fn remove_tree(folder: &str) -> Result<()> {
    match fs::remove_dir_all(folder) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error).at(folder),
        _ => Ok(()),
    }
}

/// Removes a temporary folder when it goes out of scope, whatever happened.
pub struct Disposable(pub String);

impl Drop for Disposable {
    fn drop(&mut self) {
        let _ = remove_tree(&self.0);
    }
}

pub struct Item {
    /// Path inside the walked folder, with forward slashes.
    pub relative: String,
    pub full: String,
    pub kind: fs::FileType,
}

/// Everything in a folder, links not followed.
pub fn walk(folder: &str) -> Result<Vec<Item>> {
    fn add(folder: &str, prefix: &str, items: &mut Vec<Item>) -> Result<()> {
        for name in names_in(folder)? {
            let full = join(folder, &[&name]);
            let kind = fs::symlink_metadata(&full).at(&full)?.file_type();
            let relative = format!("{prefix}{name}");
            items.push(Item { relative: relative.clone(), full: full.clone(), kind });
            if kind.is_dir() {
                add(&full, &format!("{relative}/"), items)?;
            }
        }
        Ok(())
    }
    let mut items = Vec::new();
    add(folder, "", &mut items)?;
    Ok(items)
}

/// Copies a folder of files and folders; anything else in it is refused.
pub fn copy_tree(from: &str, to: &str) -> Result<()> {
    create_folder(to)?;
    for item in walk(from)? {
        let target = join(to, &[&item.relative]);
        if item.kind.is_dir() {
            create_folder(&target)?;
        } else if item.kind.is_file() {
            fs::copy(&item.full, &target).at(&item.full)?;
        } else {
            fail!("Only files and folders can be copied: {}", item.full);
        }
    }
    Ok(())
}

pub fn random_id(bytes: usize) -> String {
    let mut data = vec![0; bytes];
    getrandom::fill(&mut data).expect("the system gives random numbers");
    hex(&data)
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn base64(bytes: &[u8]) -> String {
    const LETTERS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut text = String::new();
    for part in bytes.chunks(3) {
        let bits = part.iter().fold(0u32, |bits, byte| bits << 8 | u32::from(*byte)) << (8 * (3 - part.len()));
        for index in 0..4 {
            let letter = LETTERS[(bits >> (18 - 6 * index) & 63) as usize];
            text.push(if index <= part.len() { letter as char } else { '=' });
        }
    }
    text
}

/// Renames; Windows refuses for a moment while an antivirus or an indexer looks at the file.
pub fn rename(from: &str, to: &str) -> Result<()> {
    for _ in 0..10 {
        match fs::rename(from, to) {
            // Access denied, a sharing violation, a lock.
            Err(error) if WINDOWS && matches!(error.raw_os_error(), Some(5 | 32 | 33)) => sleep(50),
            result => return result.at(to),
        }
    }
    fs::rename(from, to).at(to)
}

/// Whether this user may write to an existing file: rename would replace a read-only one.
fn is_writable(file: &str) -> bool {
    #[cfg(unix)]
    {
        let name = std::ffi::CString::new(file).unwrap_or_default();
        // SAFETY: a valid text that ends with a zero.
        unsafe { libc::access(name.as_ptr(), libc::W_OK) == 0 }
    }
    #[cfg(windows)]
    fs::metadata(file).is_ok_and(|data| !data.permissions().readonly())
}

/// Replaces a file in one step; a read-only file is refused, not replaced.
pub fn write_text(file: &str, text: &str) -> Result<()> {
    if exists(file) && !is_writable(file) {
        fail!("The file is read-only: {file}");
    }
    let temporary = format!("{file}.{}.{}.tmp", std::process::id(), random_id(4));
    let result = write_file(&temporary, text).and_then(|()| rename(&temporary, file));
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

// --- Time ----------------------------------------------------------------------

/// Year, month and day of a day counted from 1970-01-01.
fn date_of(days: i64) -> (i64, i64, i64) {
    // The calendar repeats every 400 years; counted from March, leap days come last.
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day = shifted.rem_euclid(146_097);
    let year = (day - day / 1460 + day / 36_524 - day / 146_096) / 365;
    let rest = day - (365 * year + year / 4 - year / 100);
    let month = (5 * rest + 2) / 153;
    let number = if month < 10 { month + 3 } else { month - 9 };
    (year + era * 400 + i64::from(number <= 2), number, rest - (153 * month + 2) / 5 + 1)
}

/// ISO 8601 without a zone.
pub fn format_time(seconds: i64) -> String {
    let (year, month, day) = date_of(seconds.div_euclid(86_400));
    let rest = seconds.rem_euclid(86_400);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}", rest / 3600, rest / 60 % 60, rest % 60)
}

/// Seconds since 1970, UTC.
pub fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs() as i64)
}

/// Comparable time of the status files: seconds, UTC.
pub fn timestamp() -> String {
    format!("{}Z", format_time(now()))
}

// --- Paths ---------------------------------------------------------------------

fn is_slash(letter: char) -> bool {
    letter == '/' || (WINDOWS && letter == '\\')
}

fn native(path: &str) -> String {
    if WINDOWS { path.replace('/', "\\") } else { path.to_string() }
}

pub fn join(base: &str, parts: &[&str]) -> String {
    let mut result = native(base);
    for part in parts {
        if !result.is_empty() && !result.ends_with(is_slash) {
            result.push(MAIN_SEPARATOR);
        }
        result.push_str(&native(part));
    }
    result
}

pub fn parent(path: &str) -> String {
    Path::new(path).parent().map(text_of).unwrap_or_default()
}

pub fn base_name(path: &str) -> String {
    Path::new(path).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default()
}

/// Length of the part no slash is removed from: "/", "C:\", "\\server\share\".
fn root_length(path: &str) -> usize {
    let bytes = path.as_bytes();
    let slash = |at: usize| usize::from(bytes.get(at).is_some_and(|byte| is_slash(*byte as char)));
    if WINDOWS && bytes.get(1) == Some(&b':') {
        return 2 + slash(2);
    }
    if WINDOWS && slash(0) == 1 && slash(1) == 1 {
        let mut slashes = path.char_indices().skip(2).filter(|(_, letter)| is_slash(*letter));
        return slashes.nth(1).map_or(path.len(), |(at, _)| at + 1);
    }
    slash(0)
}

pub fn without_slash(path: &str) -> String {
    let (root, rest) = path.split_at(root_length(path));
    format!("{root}{}", rest.trim_end_matches(is_slash))
}

/// A full path without "." and "..", links not followed.
pub fn resolve(path: &str) -> String {
    let full = std::path::absolute(path).map_or_else(|_| text_of(&env::current_dir().unwrap_or_default()), |full| text_of(&full));
    if WINDOWS {
        return without_slash(&full);
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in full.split('/') {
        match part {
            "" | "." => {}
            ".." => drop(parts.pop()),
            _ => parts.push(part),
        }
    }
    format!("/{}", parts.join("/"))
}

/// A path as a program working in this folder would read it.
pub fn resolve_from(folder: &str, path: &str) -> String {
    if Path::new(path).is_absolute() { resolve(path) } else { resolve(&join(folder, &[path])) }
}

/// The physical path; links are followed and 8.3 names become long ones.
pub fn real_path(path: &str) -> Result<String> {
    let full = text_of(&fs::canonicalize(path).at(path)?);
    Ok(match full.strip_prefix("\\\\?\\") {
        Some(rest) if WINDOWS => rest.strip_prefix("UNC\\").map_or_else(|| rest.to_string(), |share| format!("\\\\{share}")),
        _ => full,
    })
}

/// Windows paths ignore case.
pub fn path_key(path: &str) -> String {
    if WINDOWS { path.to_lowercase() } else { path.to_string() }
}

pub fn same_path(left: &str, right: &str) -> bool {
    path_key(left) == path_key(right)
}

pub fn is_inside(folder: &str, target: &str) -> bool {
    path_key(target).starts_with(&path_key(&join(&without_slash(folder), &[""])))
}

/// The folder itself or anything in it.
pub fn covers(folder: &str, target: &str) -> bool {
    same_path(&without_slash(folder), &without_slash(target)) || is_inside(folder, target)
}

/// One spelling of an existing folder. Linux: the physical path. Windows: links are kept,
/// only 8.3 names (C:\Users\ABCDEF~1) become long ones, because link targets are stored
/// and compared as text.
pub fn canonical_path(path: &str) -> Result<String> {
    if !WINDOWS {
        return real_path(path);
    }
    let full = resolve(path);
    if !full.contains('~') {
        return Ok(full);
    }
    let (root, rest) = full.split_at(root_length(&full));
    let mut result = root.to_string();
    for part in rest.split('\\') {
        let here = join(&result, &[part]);
        let is_short = part.contains('~') && fs::symlink_metadata(&here).is_ok_and(|data| !data.file_type().is_symlink());
        result = if is_short { join(&result, &[&base_name(&real_path(&here)?)]) } else { here };
    }
    Ok(without_slash(&result))
}

/// The key of a table of paths, whatever its case on Windows.
pub fn find_key<T>(table: &IndexMap<String, T>, key: &str) -> Option<String> {
    if table.contains_key(key) {
        return Some(key.to_string());
    }
    if WINDOWS { table.keys().find(|item| same_path(item, key)).cloned() } else { None }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn time_of_the_calendar() {
        assert_eq!(format_time(0), "1970-01-01T00:00:00");
        assert_eq!(format_time(951_782_399), "2000-02-28T23:59:59");
        assert_eq!(format_time(951_782_400), "2000-02-29T00:00:00");
        assert_eq!(format_time(1_798_761_599), "2026-12-31T23:59:59");
        assert_eq!(format_time(4_107_542_400), "2100-03-01T00:00:00");
    }

    #[test]
    fn programs_of_the_system_do_not_see_an_appimage() {
        let given = [
            ("PATH", "/tmp/.mount_x/usr/bin/:/tmp/.mount_x/bin/:/usr/bin:/bin"), ("LD_LIBRARY_PATH", "/tmp/.mount_x/usr/lib/:/tmp/.mount_x/lib/:"),
            ("PYTHONHOME", "/tmp/.mount_x/usr/"), ("APPDIR", "/tmp/.mount_x"), ("HOME", "/home/me"), ("EMPTY", ""),
        ];
        let changed = without_folder("/tmp/.mount_x", given.into_iter().map(|(name, value)| (name.into(), value.into())));
        let changed: Vec<_> = changed.iter().map(|(name, value)| (name.as_str(), value.as_deref())).collect();
        assert_eq!(changed, [("PATH", Some("/usr/bin:/bin")), ("LD_LIBRARY_PATH", None), ("PYTHONHOME", None), ("APPDIR", None)]);
    }

    #[test]
    fn base64_with_and_without_padding() {
        for (text, code) in [("", ""), ("f", "Zg=="), ("fo", "Zm8="), ("foo", "Zm9v"), ("test:secret", "dGVzdDpzZWNyZXQ=")] {
            assert_eq!(base64(text.as_bytes()), code);
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_paths() {
        for (path, short) in [("C:\\", "C:\\"), ("C:\\a\\", "C:\\a"), ("C:/a/b//", "C:/a/b"), ("\\\\s\\share\\", "\\\\s\\share\\"),
            ("\\\\s\\share\\a\\", "\\\\s\\share\\a")] {
            assert_eq!(without_slash(path), short);
        }
        assert_eq!(resolve("C:/a/./b/../c/"), "C:\\a\\c");
        assert_eq!(resolve_from("C:\\a\\b", "../c"), "C:\\a\\c");
        assert!(covers("C:\\Lib", "c:\\lib\\skills") && covers("C:\\Lib\\", "C:\\LIB") && !covers("C:\\Lib", "C:\\Library"));
    }

    #[cfg(unix)]
    #[test]
    fn unix_paths() {
        assert_eq!(resolve("/a/./b/../c/"), "/a/c");
        assert_eq!(resolve_from("/a/b", "../c"), "/a/c");
        assert_eq!(without_slash("/"), "/");
        assert!(covers("/lib", "/lib/skills") && !covers("/lib", "/Lib") && !covers("/lib", "/library"));
    }
}
