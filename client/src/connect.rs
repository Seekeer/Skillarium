//! Connects this machine to a library: `skillarium client` and the app's first-run screen.
//! Repeating it with the URL of a connected library only repairs that connection.
use std::io::Read;
use std::process::{Command, Stdio};

use serde_json::Value;

use crate::bindings::bindings_lock;
use crate::config::{ConfiguredLibrary, configured_libraries, is_library, origin_of, preferred_libraries, write_config};
use crate::engine::{download_app, engine_home};
use crate::git::{Options, QUIET, git, git_answer, try_git_with};
use crate::hosting::stored_credential;
use crate::http::{Request, request};
use crate::installer::{Mode, run_installer};
use crate::library::is_plain_name;
use crate::schedule::install_updates;
use crate::system::{
    At, Output, Result, WINDOWS, canonical_path, create_folder, exists, home_dir, is_file, is_folder, join, names_in, parent, read_text, resolve,
    same_path, variable,
};
use crate::terminal::read_secret;
use crate::{fail, regex};

/// Texts are "" when they were not given.
#[derive(Default)]
pub struct ConnectOptions<'a> {
    /// Address of the library: https://host/owner/name.git.
    pub library: &'a str,
    pub path: &'a str,
    /// Short local name of the library; by default the repository name.
    pub name: &'a str,
    /// "-": standard input.
    pub token_file: &'a str,
    pub machine: &'a str,
    pub no_app: bool,
    pub no_schedule: bool,
    pub no_launch: bool,
    /// Run by the app: it is installed already and keeps the engine updated.
    pub from_app: bool,
}

struct Address {
    scheme: String,
    host: String,
    /// Address of the hosting itself.
    base: String,
    owner: String,
    name: String,
}

impl Address {
    fn parse(url: &str) -> Option<Self> {
        let found = regex!(r"^(https?)://([^/@]+)((?:/[^/]+)*)/([^/]+)/([^/]+?)(?:\.git)?/?$").captures(url)?;
        let base = format!("{}://{}{}", &found[1], &found[2], &found[3]);
        Some(Self { scheme: found[1].into(), host: found[2].into(), base, owner: found[4].into(), name: found[5].into() })
    }

    fn url(&self) -> String {
        format!("{}/{}/{}.git", self.base, self.owner, self.name)
    }

    /// The same repository on another host differs.
    fn key(&self) -> String {
        self.url().to_lowercase()
    }
}

fn read_token(options: &ConnectOptions, output: &dyn Output) -> Result<String> {
    let mut token = String::new();
    match options.token_file {
        "" => {
            output.out("Gitea access token for the library (read:user, write:repository); it goes to the Git credential helper.");
            token = read_secret("Token: ")?;
        }
        "-" => drop(std::io::stdin().read_to_string(&mut token).at("-")?),
        file => token = read_text(file)?,
    }
    let token = token.trim();
    if token.is_empty() {
        fail!("No token given.");
    }
    Ok(token.to_string())
}

fn ask_gitea(target: &Address, token: &str, resource: &str) -> Result<Value> {
    let api = format!("{}/api/v1", target.base);
    let headers = [("Authorization", &*format!("token {token}")), ("Accept", "application/json")];
    let response = match request(&Request { headers: &headers, ..Request::get(&format!("{api}{resource}")) }) {
        Err(error) if error.network => fail!("Unable to connect to Gitea at {api}: {error}"),
        response => response?,
    };
    if response.status != 200 {
        fail!("Gitea {resource} answered {}.", response.status);
    }
    match serde_json::from_slice(&response.body) {
        Ok(data @ Value::Object(_)) => Ok(data),
        _ => fail!("Gitea {resource} answered with something else than JSON."),
    }
}

fn save_credential(output: &dyn Output, target: &Address, login: &str, token: &str) -> Result<()> {
    if git_answer("", &["config", "--get", "credential.helper"])?.is_none_or(|helper| helper.is_empty()) {
        let has_manager = WINDOWS && git_answer("", &["credential-manager", "--version"])?.is_some();
        let helper = if has_manager { "manager" } else { "store" };
        git(output, "", &["config", "--global", "credential.helper", helper])?;
        let note = if has_manager { "" } else { " (~/.git-credentials, readable by this user only)" };
        output.out(&format!("Git credential helper: {helper}{note}"));
    }
    let input = format!("protocol={}\nhost={}\nusername={login}\npassword={token}\n\n", target.scheme, target.host);
    if try_git_with("", &["credential", "approve"], Options::input(input.as_bytes()))?.code != 0 {
        fail!("The Git credential helper did not store the token.");
    }
    Ok(())
}

/// Place in the list of the library with this address.
fn find_known(libraries: &[ConfiguredLibrary], key: &str) -> Result<Option<usize>> {
    for (place, item) in libraries.iter().enumerate() {
        let mut address = Address::parse(&item.url);
        if address.is_none() && exists(&join(&item.path, &[".git"])) {
            address = Address::parse(&origin_of(&item.path)?);
        }
        if address.is_some_and(|address| address.key() == key) {
            return Ok(Some(place));
        }
    }
    Ok(None)
}

/// An elevated run leaves the folders it creates to the Administrators group, and Git then
/// refuses the clone to the hourly sync, which is not elevated ("dubious ownership").
#[cfg(windows)]
fn give_clone_to_user(output: &dyn Output, clone: &str) -> Result<()> {
    let probe = crate::git::try_git(clone, &["rev-parse", "--git-dir"])?;
    let refused = probe.code != 0 && String::from_utf8_lossy(&probe.stderr).contains("S-1-5-32-544");
    if !refused && !crate::os::is_elevated().at(clone)? {
        return Ok(());
    }
    for folder in [clone.to_string(), join(clone, &[".git"])].iter().filter(|folder| is_folder(folder)) {
        match crate::os::take_from_administrators(folder) {
            Ok(true) => output.out(&format!("Owner of {folder} set to the current user.")),
            Ok(false) => {}
            Err(error) => fail!(
                "{folder} belongs to Administrators, so Git refuses it to the hourly sync, and its owner cannot be changed ({error}). \
                 Repeat this command as administrator."
            ),
        }
    }
    Ok(())
}

/// Installs the app of the engine's release; returns its program, or None when there is none.
#[cfg(windows)]
fn install_app(output: &dyn Output, engine: &str) -> Result<Option<String>> {
    use crate::system::{Disposable, local_app_data, random_id, run, temp_dir, write_file};
    let Some((name, data)) = download_app(engine)? else {
        output.warn("This Skillarium release has no Windows app; skills and sync work without it.");
        return Ok(None);
    };
    let folder = Disposable(join(&temp_dir(), &[&format!("skillarium-app-{}", random_id(4))]));
    create_folder(&folder.0)?;
    let installer = join(&folder.0, &[&name]);
    write_file(&installer, data)?;
    // NSIS per-user installation into %LOCALAPPDATA%\Programs\Skillarium.
    let code = run(&installer, &["/S"], &[], &[])?.code;
    if code != 0 {
        fail!("The app installer failed (exit {code}).");
    }
    output.out("Skillarium app installed.");
    Ok(Some(join(&local_app_data(), &["Programs", "Skillarium", "Skillarium.exe"])))
}

#[cfg(unix)]
fn install_app(output: &dyn Output, engine: &str) -> Result<Option<String>> {
    use crate::system::{random_id, rename, write_file};
    let Some((_, data)) = download_app(engine)? else {
        output.warn("This Skillarium release has no Linux app; skills and sync work without it.");
        return Ok(None);
    };
    let program = join(&home_dir(), &[".local", "bin", "Skillarium.AppImage"]);
    let menu = join(&home_dir(), &[".local", "share", "applications"]);
    create_folder(&parent(&program))?;
    create_folder(&menu)?;
    let incoming = format!("{program}.{}.new", random_id(4));
    write_file(&incoming, data)?;
    crate::archive::set_executable(&incoming, true)?;
    rename(&incoming, &program)?;
    let entry = format!(
        "[Desktop Entry]\nType=Application\nName=Skillarium\nComment=Shared agent skills and project connections\n\
         Exec=\"{program}\" %U\nTerminal=false\nCategories=Development;\n"
    );
    write_file(&join(&menu, &["skillarium.desktop"]), entry)?;
    output.out(&format!("Skillarium app installed: {program}"));
    Ok(Some(program))
}

/// Starts the app on its own: it goes on after this command.
fn launch(program: &str) {
    let mut command = Command::new(program);
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{CREATE_DEFAULT_ERROR_MODE, DETACHED_PROCESS};
        command.creation_flags(DETACHED_PROCESS | CREATE_DEFAULT_ERROR_MODE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    // Installed is what matters; a person can start it as well.
    let _ = command.spawn();
}

/// engine: the folder schedules and links go through (…/current of an installed engine).
pub fn connect(output: &dyn Output, engine: &str, options: &ConnectOptions) -> Result<()> {
    let Some(target) = Address::parse(options.library.trim()) else {
        fail!("Expected the library as https://host/owner/name.git (no credentials in the URL).");
    };
    let (url, key) = (target.url(), target.key());
    // A library connected before keeps its folder and name: repeating only repairs it.
    let libraries = configured_libraries()?;
    let known = find_known(&libraries, &key)?.map(|place| &libraries[place]);
    let is_taken = |name: &str| known.is_none() && libraries.iter().any(|item| item.name == name);
    let first = |values: [&str; 2], default: String| values.iter().find(|value| !value.is_empty()).map_or(default, ToString::to_string);
    let mut name = first([options.name, known.map_or("", |item| &item.name)], target.name.clone());
    if is_taken(&name) {
        name = format!("{}-{}", target.owner, target.name);
    }
    if !is_plain_name(&name) {
        fail!("Invalid library name: {name}; pass --name.");
    }
    if is_taken(&name) {
        fail!("A library named {name} is connected already; pass --name.");
    }
    let usual = join(&home_dir(), &["Skillarium", if libraries.is_empty() || known.is_some() { "library" } else { &name }]);
    let folder = resolve(&first([options.path, known.map_or("", |item| &item.path)], usual));

    let token = read_token(options, output)?;
    let user = ask_gitea(&target, &token, "/user")?;
    let login = user["login"].as_str().unwrap_or_default();
    let repository = ask_gitea(&target, &token, &format!("/repos/{}/{}", target.owner, target.name))?;
    if repository["permissions"]["push"] != true {
        fail!("The token of {login} cannot write to {}/{}.", target.owner, target.name);
    }
    let stored = stored_credential("", &target.scheme, &target.host, &[("GIT_ASKPASS", "true"), ("SSH_ASKPASS", "true")])?;
    if stored.is_some_and(|(user, _)| !user.is_empty() && user != login) {
        output.warn(&format!(
            "Git keeps one token per host: the stored token of another account on {} is replaced; libraries of that account stop syncing.",
            target.host
        ));
    }
    save_credential(output, &target, login, &token)?;

    if exists(&join(&folder, &[".git"])) {
        let origin = origin_of(&folder)?;
        if Address::parse(&origin).is_none_or(|address| address.key() != key) {
            fail!("{folder} is a clone of {origin}, not of {url}; pass --path.");
        }
        output.out(&format!("Existing clone kept: {folder}"));
    } else if exists(&folder) && !(is_folder(&folder) && names_in(&folder)?.is_empty()) {
        fail!("{folder} exists and is not a clone; pass --path.");
    } else {
        create_folder(&parent(&folder))?;
        git(output, "", &[&QUIET[..], &["clone", "-q", &url, &folder]].concat())?;
        output.out(&format!("Library cloned into {folder}"));
    }
    #[cfg(windows)]
    give_clone_to_user(output, &folder)?;
    if !is_library(&folder) {
        fail!("{url} is not a skill library.");
    }
    if !options.machine.is_empty() {
        git(output, &folder, &["config", "agent-skills.machine", options.machine])?;
    }

    // Applied to the configuration as it is now, not as it was before the clone, under the
    // lock of the links, so a parallel connection or disconnection is never lost.
    let clone = if WINDOWS { folder } else { canonical_path(&folder)? };
    let lock = bindings_lock()?;
    let mut list = configured_libraries()?;
    if let Some(place) = find_known(&list, &key)? {
        name = list[place].name.clone();
        list[place] = ConfiguredLibrary { name: name.clone(), path: clone.clone(), url: url.clone() };
    } else {
        if list.iter().any(|item| item.name == name) {
            fail!("A library named {name} is connected already; pass --name.");
        }
        // A configured entry of the same folder gives way to this one.
        let place = canonical_path(&clone)?;
        list.retain(|item| !(is_folder(&item.path) && canonical_path(&item.path).is_ok_and(|path| same_path(&path, &place))));
        list.push(ConfiguredLibrary { name: name.clone(), path: clone.clone(), url: url.clone() });
    }
    write_config(&list, &preferred_libraries()?)?;
    drop(lock);

    let program = if options.no_app || options.from_app { None } else { install_app(output, engine)? };
    let mode = if options.no_schedule { Mode::Sync } else { Mode::Install };
    if run_installer(output, engine, mode, &clone)? != 0 {
        fail!("Linking the skills failed; see the messages above.");
    }
    // Without the app nothing else updates the engine.
    if program.is_none() && !options.from_app && !options.no_schedule {
        install_updates(output, &engine_home())?;
    }
    let has_screen = WINDOWS || variable("DISPLAY").is_some() || variable("WAYLAND_DISPLAY").is_some();
    if let Some(program) = program.filter(|program| !options.no_launch && has_screen && is_file(program)) {
        launch(&program);
    }
    output.out(&format!("CONNECTED: {url} in {clone} as {name} ({} libraries connected)", list.len()));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::Address;

    #[test]
    fn addresses_of_a_library() {
        let address = Address::parse("https://Host/Team/Skills").unwrap();
        assert_eq!((address.key().as_str(), address.url().as_str()), ("https://host/team/skills.git", "https://Host/Team/Skills.git"));
        assert_eq!(Address::parse("https://host/git/team/skills.git/").unwrap().base, "https://host/git");
        for url in ["https://user@host/team/skills", "ssh://host/team/skills", "https://host/skills", ""] {
            assert!(Address::parse(url).is_none(), "{url}");
        }
    }
}
