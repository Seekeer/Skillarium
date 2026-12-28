//! `skillarium add`: a new skill of the library. An own folder is copied into the clone and
//! published by the synchronization; a skill of an external source is registered through a
//! pull request with identical skills/ and upstream/ trees, which any machine may propose.
use std::collections::BTreeSet;
use std::fs;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::archive::{ArchiveFile, Kind, read_tar, unpack};
use crate::config::resolve_library;
use crate::git::{Options, git, git_agrees, git_answer, git_paths, git_with, try_git};
use crate::hosting::Hosting;
use crate::http::{Request, request};
use crate::installer::{Mode, library_lock, run_installer};
use crate::library::{
    Registry, SHARED, assert_format, check_windows_paths, components, git_as_service, hash_file, is_skill_name, machine_name, skill_folder,
    tree_hash, unquoted,
};
use crate::options::parse_options;
use crate::source::{Source, parse_link, remote_refs};
use crate::sync::{git_remote, is_ancestor};
use crate::system::{
    At, Disposable, Failure, Output, Result, WINDOWS, cache_dir, copy_tree, create_folder, hex, is_file, is_folder, is_inside, is_link,
    is_present, join, parent, random_id, real_path, rename, resolve, same_path, sleep, temp_dir, walk, without_mark,
};
use crate::terminal::ask;
use crate::{fail, regex};

const MAX_SKILL: u64 = 32 * 1024 * 1024;
const TOO_LARGE: &str = "Skill exceeds 32 MiB limit";
const BUSY: &str = "Another client/server operation is running on this copy; skipped";

pub const ADD_USAGE: &str = "Usage: skillarium add <папка|ссылка> [--policy auto|confirm] [--library <имя>] [--name <имя>]
                      [--path <папка>] [--ref <ветка>] [--dry-run] [--no-publish]
Добавляет скилл в библиотеку: своя папка (публикуется синхронизацией клиента) или ссылка на
репозиторий, папку скилла или его SKILL.md (запись в реестре проверяет правило PR).
  --policy      обновления внешнего скилла: auto — применять совместимые, confirm — подтверждать;
                без него команда спросит
  --library     имя подключённой библиотеки; по умолчанию первая в списке
  --name        проверить, что SKILL.md называет скилл так
  --path        папка скилла в репозитории, если ссылка ведёт на сам репозиторий
  --ref         ветка или полный ref вместо основной ветки
  --dry-run     только проверить
  --no-publish  своя папка: только скопировать";

/// Texts are "" when they were not given.
struct AddOptions<'a> {
    name: &'a str,
    policy: &'a str,
    path: &'a str,
    reference: &'a str,
    dry_run: bool,
    publish: bool,
}

// --- Checks shared by both ways --------------------------------------------------------------

/// Name in SKILL.md, by the rules of the server; expected: the name it has to be, or "".
fn skill_name_of(bytes: &[u8], expected: &str) -> Result<String> {
    let text = without_mark(std::str::from_utf8(bytes).map_err(|_| Failure::new("SKILL.md is not UTF-8 text"))?);
    if !text.starts_with("---\n") && !text.starts_with("---\r\n") {
        fail!("Missing SKILL.md frontmatter");
    }
    let Some(end) = text[3..].find("---") else { fail!("Unterminated frontmatter") };
    let header = &text[3..3 + end];
    let name = regex!(r"(?m)^name:[ \t]*([^\r\n]+)").captures(header).map(|found| unquoted(found.get(1).map_or("", |name| name.as_str())));
    let Some(name) = name.filter(|name| !name.is_empty()) else { fail!("Missing SKILL.md name") };
    if !expected.is_empty() && name != expected {
        fail!("SKILL.md name must match registry name");
    }
    if !regex!(r"(?m)^description:\s*\S").is_match(header) {
        fail!("Missing description");
    }
    Ok(name.to_string())
}

fn check_name(name: &str) -> Result<()> {
    if !is_skill_name(name) {
        fail!("Invalid skill name");
    }
    check_windows_paths([name])
}

// --- An own folder ------------------------------------------------------------------------------

/// Checks a folder before anything is copied; returns the hash of its content and the number
/// and size of its files.
fn check_folder(folder: &str, name: &str) -> Result<(String, usize, u64)> {
    let items = walk(folder)?;
    check_windows_paths(items.iter().map(|item| item.relative.as_str()))?;
    let (mut count, mut total) = (0, 0);
    for item in &items {
        if item.kind.is_file() {
            count += 1;
            total += fs::metadata(&item.full).at(&item.full)?.len();
        } else if !item.kind.is_dir() {
            fail!("Unsupported local skill file or path");
        }
    }
    if total > MAX_SKILL {
        fail!("{TOO_LARGE}");
    }
    let main = join(folder, &["SKILL.md"]);
    skill_name_of(&fs::read(&main).at(&main)?, name)?;
    Ok((tree_hash(folder)?, count, total))
}

/// Copies a checked folder into the library, all of it or nothing.
fn import_folder(source: &str, destination: &str, name: &str, hash: &str) -> Result<()> {
    let skills = parent(destination);
    create_folder(&skills)?;
    let temporary = Disposable(join(&skills, &[&format!(".import-{}", random_id(4))]));
    let staged = join(&temporary.0, &["content"]);
    copy_tree(source, &staged)?;
    if check_folder(&staged, name)?.0 != hash {
        fail!("Local skill changed during import; retry");
    }
    rename(&staged, destination)
}

fn add_folder(output: &dyn Output, engine: &str, repo: &str, given: &str, options: &AddOptions) -> Result<i32> {
    let supplied = resolve(given);
    if is_link(&supplied) {
        fail!("Local skill must be a regular directory");
    }
    let source = real_path(&supplied)?;
    let main = join(&source, &["SKILL.md"]);
    if !is_file(&main) {
        fail!("Укажите папку скилла с файлом SKILL.md");
    }
    if is_link(&main) {
        fail!("Unsupported local skill file or path");
    }
    let name = skill_name_of(&fs::read(&main).at(&main)?, options.name)?;
    check_name(&name)?;
    let Some(lock) = library_lock(output, repo)? else { fail!("{BUSY}") };
    let destination = skill_folder(repo, &name);
    if Registry::read(repo)?.skills().contains_key(&name) {
        fail!("Skill already registered; existing installation preserved");
    }
    let (hash, count, total) = check_folder(&source, &name)?;
    let same = is_folder(&destination) && same_path(&source, &real_path(&destination)?);
    if !same && is_present(&destination) {
        fail!("Existing skill folder preserved; choose another name");
    }
    if !same && is_inside(&source, &real_path(repo)?) {
        fail!("Local skill source cannot contain its destination");
    }
    output.out(&format!("Проверка пройдена: {name}"));
    output.out(&format!("Источник: {source}"));
    output.out(&format!("Папка в каталоге: {destination}"));
    output.out(&format!("Файлов в исходной папке: {count}; байт: {total}"));
    if options.dry_run {
        output.out("Проверка завершена без изменений. Для импорта повторите команду без --dry-run.");
        return Ok(0);
    }
    if !same {
        import_folder(&source, &destination, &name, &hash)?;
    }
    let folder = format!("skills/{name}");
    let listed = git_paths(output, repo, &["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", &folder])?;
    let listed: BTreeSet<&str> = listed.iter().filter_map(|item| item.get(folder.len() + 1..)).collect();
    output.out(&format!("Скилл {name} импортирован в {destination}"));
    output.out(&format!("Файлов для Git: {}", listed.len()));
    for item in &listed {
        output.out(&format!("  {item}"));
    }
    let files = walk(&destination)?.into_iter().filter(|item| item.kind.is_file()).map(|item| item.relative);
    let ignored: BTreeSet<String> = files.filter(|item| !listed.contains(item.as_str())).collect();
    if !ignored.is_empty() {
        output.out(&format!("Пропущено по правилам Git ignore: {}", ignored.into_iter().collect::<Vec<_>>().join(", ")));
    }
    drop(lock);
    if !options.publish {
        output.out("Публикация отключена: файлы останутся локальными до следующей синхронизации клиента.");
        return Ok(0);
    }
    if let Err(error) = run_installer(output, engine, Mode::Sync, repo) {
        output.err(&format!("ERROR: {error}"));
        output.err(&format!("Публикация не завершена; импорт сохранён в {destination}"));
        output.err("Синхронизация клиента повторит публикацию через PR.");
        return Ok(1);
    }
    let commit = git(output, repo, &["rev-parse", "--short", "HEAD"])?;
    output.out(&format!("Опубликован коммит {commit} через PR; запись в реестре добавит сервер."));
    output.out("Другие подключённые станции получат скилл при следующей ежечасной синхронизации (сразу — skillarium sync).");
    Ok(0)
}

// --- An external source ----------------------------------------------------------------------------

/// The skill behind a link.
struct Fetched {
    revision: String,
    files: Vec<ArchiveFile>,
}

fn source_git(folder: &str, args: &[&str]) -> Result<Vec<u8>> {
    let result = try_git(folder, args)?;
    if result.code != 0 {
        // Diagnostics of Git may show a URL with credentials.
        let command = args.iter().find(|item| item.starts_with(|letter: char| letter.is_ascii_lowercase()) && !item.contains('='));
        fail!("Git command failed: {}", command.unwrap_or(&""));
    }
    Ok(result.stdout)
}

fn latest_revision(url: &str, reference: &str) -> Result<String> {
    let peeled = format!("{reference}^{{}}");
    let text = source_git("", &["ls-remote", url, reference, &peeled])?;
    let text = String::from_utf8_lossy(&text);
    let of = |wanted: &str| text.lines().filter_map(|line| line.split_once('\t')).find(|(_, name)| name.trim() == wanted).map(|(id, _)| id.trim().to_string());
    match of(&peeled).or_else(|| of(reference)).filter(|id| regex!("^([0-9a-f]{40}|[0-9a-f]{64})$").is_match(id)) {
        Some(revision) => Ok(revision),
        None => fail!("Source ref not found"),
    }
}

/// Cached bare copy of the source holding this revision.
fn mirror_of(url: &str, revision: &str) -> Result<String> {
    let mirror = join(&cache_dir(), &["repositories", &hex(&Sha256::digest(url))]);
    if !is_file(&join(&mirror, &["HEAD"])) {
        create_folder(&mirror)?;
        source_git(&mirror, &["init", "--bare"])?;
    }
    if !git_agrees(&mirror, &["cat-file", "-e", &format!("{revision}^{{commit}}")])? {
        source_git(&mirror, &["fetch", "--no-tags", "--depth=1", url, revision])?;
    }
    Ok(mirror)
}

/// Folders of the source that hold a SKILL.md, relative to the folder of the link.
fn skill_folders(path: &str, mirror: &str, revision: &str) -> Result<BTreeSet<String>> {
    let prefix = if path == "." { String::new() } else { format!("{path}/") };
    let names = source_git(mirror, &["ls-tree", "-r", "-z", "--name-only", revision, "--", if prefix.is_empty() { "." } else { &prefix }])?;
    let names = String::from_utf8_lossy(&names).into_owned();
    let inside = names.split('\0').filter_map(|name| name.strip_prefix(&prefix));
    Ok(inside.filter_map(|name| if name == "SKILL.md" { Some(".") } else { name.strip_suffix("/SKILL.md") }).map(str::to_string).collect())
}

/// Files of the source folder as the server extracts them: `git archive` without the line
/// endings of this machine, or the content hashes would differ between Windows and Linux.
fn fetch_git(path: &str, mirror: &str, revision: &str) -> Result<Vec<ArchiveFile>> {
    let tree = if path == "." { revision.to_string() } else { format!("{revision}:{path}") };
    let mut files = read_tar(&source_git(mirror, &["-c", "core.autocrlf=false", "-c", "core.eol=lf", "archive", "--format=tar", &tree])?)?;
    check_windows_paths(files.iter().map(|file| file.name.trim_end_matches('/')))?;
    if files.iter().any(|file| file.kind == Kind::Other) {
        fail!("Only regular files and directories may be imported");
    }
    files.retain(|file| file.kind == Kind::File);
    Ok(files)
}

fn fetch_file(url: &str) -> Result<Vec<u8>> {
    let response = request(&Request { limit: MAX_SKILL, ..Request::get(url) })?;
    if response.status != 200 {
        fail!("Download failed ({}): {url}", response.status);
    }
    if !response.url.to_lowercase().starts_with("https:") {
        fail!("Download redirected outside HTTPS");
    }
    Ok(response.body)
}

/// A folder of several skills is listed back.
fn fetch_skill(source: &Source) -> Result<Fetched> {
    let (url, path, reference) = match source {
        Source::Url { url } => {
            let data = fetch_file(url)?;
            let revision = hex(&Sha256::digest(&data));
            return Ok(Fetched { revision, files: vec![ArchiveFile { name: "SKILL.md".into(), kind: Kind::File, executable: false, data }] });
        }
        Source::Git { url, path, reference } => (url, path, reference),
    };
    let revision = latest_revision(url, reference)?;
    let mirror = mirror_of(url, &revision)?;
    let folders = skill_folders(path, &mirror, &revision)?;
    if folders.is_empty() {
        fail!("По этой ссылке нет SKILL.md.");
    }
    if !folders.contains(".") {
        let more = if folders.len() > 20 { format!(" и ещё {}", folders.len() - 20) } else { String::new() };
        let names: Vec<&str> = folders.iter().take(20).map(String::as_str).collect();
        fail!(
            "По этой ссылке несколько скиллов: {}{more}. Дайте ссылку на папку одного из них или добавьте --path <папка>.",
            names.join(", ")
        );
    }
    let files = fetch_git(path, &mirror, &revision)?;
    Ok(Fetched { revision, files })
}

/// content_sha256 and executable_sha256 exactly as the server computes them.
fn hash_files(files: &[ArchiveFile]) -> (String, String) {
    let mut files: Vec<&ArchiveFile> = files.iter().collect();
    files.sort_by(|a, b| components(&a.name).cmp(&components(&b.name)));
    let (mut content, mut executable) = (Sha256::new(), Sha256::new());
    for file in files {
        hash_file(&mut content, &file.name, &file.data);
        executable.update(format!("{}\0{}", file.name, if file.executable { 'x' } else { '-' }));
    }
    (hex(&content.finalize()), hex(&executable.finalize()))
}

fn check_source(source: &Source) -> Result<()> {
    let url = match source {
        Source::Url { url } => {
            if !url.starts_with("https://") {
                fail!("Single-file sources require HTTPS");
            }
            url
        }
        Source::Git { url, path, reference } => {
            if regex!(r"^(/|[A-Za-z]:)").is_match(path) || path.contains('\\') || path.split('/').any(|part| part == "..") {
                fail!("Source path must stay inside its repository");
            }
            if !regex!(r"^refs/(?:heads|tags)/[^\s~^:?*\[\\]+$").is_match(reference) {
                fail!("Use a full ref, e.g. refs/heads/main");
            }
            url
        }
    };
    if regex!("^https?://[^/]*@").is_match(url) {
        fail!("Keep credentials outside source URLs");
    }
    Ok(())
}

/// Stores the files and the new registry on top of a tree; nothing in the clone changes.
fn build_tree(output: &dyn Output, repo: &str, base: &str, name: &str, files: &[ArchiveFile], registry: &str) -> Result<String> {
    let temporary = Disposable(join(&temp_dir(), &[&format!("skillarium-add-{}", random_id(4))]));
    let content = join(&temporary.0, &["content"]);
    // Numbered copies: names of a source need not be possible in this file system.
    let mut copies: Vec<ArchiveFile> = files.iter().enumerate()
        .map(|(index, file)| ArchiveFile { name: index.to_string(), kind: Kind::File, executable: false, data: file.data.clone() }).collect();
    copies.push(ArchiveFile { name: "sources.json".into(), kind: Kind::File, executable: false, data: registry.into() });
    unpack(&copies, &content)?;
    let paths: String = copies.iter().map(|copy| format!("{}\n", join(&content, &[&copy.name]).replace('\\', "/"))).collect();
    let blobs = git_with(output, repo, &["hash-object", "-w", "--no-filters", "--stdin-paths"], Options::input(paths.as_bytes()))?;
    let blobs: Vec<&str> = blobs.lines().collect();
    if blobs.len() != copies.len() {
        fail!("Git did not store the files of the skill.");
    }
    let mut rows = String::new();
    for root in ["skills", "upstream"] {
        for (file, blob) in files.iter().zip(&blobs) {
            rows += &format!("{} {blob}\t{root}/{name}/{}\0", if file.executable { "100755" } else { "100644" }, file.name);
        }
    }
    rows += &format!("100644 {}\tsources.json\0", blobs[files.len()]);
    let index = join(&temporary.0, &["index"]);
    let environment = [("GIT_INDEX_FILE", index.as_str())];
    git_with(output, repo, &["read-tree", base], Options::environment(&environment))?;
    git_with(output, repo, &["update-index", "-z", "--index-info"], Options { environment: &environment, input: rows.as_bytes() })?;
    git_with(output, repo, &["write-tree"], Options::environment(&environment))
}

/// A commit an interrupted earlier attempt already pushed, or a new one with the service identity.
fn commit_once(output: &dyn Output, repo: &str, tree: &str, parent: &str, branch: &str, message: &str) -> Result<String> {
    if let Some(pushed) = git_answer(repo, &["rev-parse", "--verify", "-q", &format!("refs/remotes/origin/{branch}^{{commit}}")])?
        && git_answer(repo, &["log", "-1", "--format=%T %P", &pushed])? == Some(format!("{tree} {parent}"))
    {
        return Ok(pushed);
    }
    git_as_service(output, repo, repo, &["commit-tree", tree, "-p", parent, "-F", "-"], message.as_bytes())
}

/// Pushes a branch and makes sure one pull request with automatic merge exists for it.
fn publish_branch(output: &dyn Output, repo: &str, head: &str, branch: &str, title: &str, body: &str) -> Result<()> {
    let hosting = Hosting::new(output, repo);
    let publish = || -> Result<()> {
        git_remote(output, repo, &["fetch", "-q", "origin"])?;
        if is_ancestor(repo, head, SHARED)? {
            output.out(&format!("{branch}: already merged"));
            return Ok(());
        }
        git_remote(output, repo, &["push", "-q", "origin", &format!("{head}:refs/heads/{branch}")])?;
        let pull = hosting.ensure_pull(branch, title, body)?;
        hosting.schedule_merge(pull.number, head)?;
        output.out(format!("{branch}: pull request #{} scheduled {}", pull.number, pull.url).trim_end());
        Ok(())
    };
    publish().or_else(|error| {
        output.warn(&error.message);
        sleep(1000);
        publish()
    })
}

fn register(output: &dyn Output, repo: &str, name: &str, source: &Source, policy: &str, skill: &Fetched) -> Result<()> {
    let machine = machine_name(repo)?;
    git_remote(output, repo, &["fetch", "-q", "--prune", "origin"])
        .map_err(|_| Failure::new("Current main is unavailable; server publication pending"))?;
    assert_format(repo, SHARED)?;
    let main = git(output, repo, &["rev-parse", &format!("{SHARED}^{{commit}}")])?;
    let mut registry = Registry::parse(&git(output, repo, &["show", &format!("{main}:sources.json")])?)?;
    if registry.skills().contains_key(name) || git_agrees(repo, &["rev-parse", "--verify", "-q", &format!("{main}:skills/{name}")])? {
        fail!("Skill already registered; edit its entry explicitly");
    }
    let (content, executable) = hash_files(&skill.files);
    let entry = json!({ "source": source, "auto_update": policy == "auto", "revision": skill.revision, "content_sha256": content,
        "executable_sha256": executable });
    registry.skills_mut().insert(name.to_string(), entry);
    let tree = build_tree(output, repo, &main, name, &skill.files, &format!("{:#}\n", Value::Object(registry.0)))?;
    let branch = format!("agent-skills/server/{machine}/register-{name}-{}", &tree[..12]);
    let title = format!("Register external skill {name}");
    let head = commit_once(output, repo, &tree, &main, &branch, &format!("{title}\n\nAgent-Skills-Server: {machine}\n"))?;
    publish_branch(output, repo, &head, &branch, &title, "Управляющее изменение выбранного сервера.")?;
    output.out(&format!("Registered: {name}"));
    Ok(())
}

fn ask_policy() -> Result<String> {
    loop {
        let answer = ask("Применять совместимые обновления автоматически (auto) или подтверждать каждое (confirm)? ")?;
        let Some(answer) = answer else { fail!("Укажите политику обновлений: --policy auto или --policy confirm.") };
        let policy = answer.trim().to_lowercase();
        if policy == "auto" || policy == "confirm" {
            return Ok(policy);
        }
    }
}

/// "a//b/./c/" as "a/b/c"; "" as ".".
fn normalize(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/').filter(|part| !part.is_empty() && *part != ".") {
        if part == ".." && parts.last().is_some_and(|last| *last != "..") {
            parts.pop();
        } else {
            parts.push(part);
        }
    }
    if parts.is_empty() { ".".into() } else { parts.join("/") }
}

fn add_link(output: &dyn Output, repo: &str, link: &str, options: &AddOptions) -> Result<i32> {
    let mut source = parse_link(link, remote_refs)?;
    match &mut source {
        Source::Git { path, reference, .. } => {
            if !options.path.is_empty() {
                *path = normalize(&if WINDOWS { options.path.replace('\\', "/") } else { options.path.to_string() });
            }
            if !options.reference.is_empty() {
                *reference = if options.reference.starts_with("refs/") { options.reference.to_string() } else { format!("refs/heads/{}", options.reference) };
            }
        }
        Source::Url { .. } if !options.path.is_empty() || !options.reference.is_empty() => {
            fail!("Ссылка ведёт на один файл: --path и --ref к ней не применяются.");
        }
        Source::Url { .. } => {}
    }
    check_source(&source)?;
    let skill = fetch_skill(&source)?;
    let Some(main) = skill.files.iter().find(|file| file.name == "SKILL.md") else { fail!("По этой ссылке нет SKILL.md.") };
    let name = skill_name_of(&main.data, "")?;
    if !options.name.is_empty() && options.name != name {
        fail!("В SKILL.md указано имя {name}, а не {}.", options.name);
    }
    check_name(&name)?;
    if skill.files.iter().map(|file| file.data.len() as u64).sum::<u64>() > MAX_SKILL {
        fail!("{TOO_LARGE}");
    }
    let shown = match &source {
        Source::Url { url } => url.clone(),
        Source::Git { url, path, reference } => format!("{url} {reference} {path}"),
    };
    output.out(&format!("Скилл {name}: {shown}"));
    if options.dry_run {
        output.out("Проверка завершена без изменений.");
        return Ok(0);
    }
    let policy = if options.policy.is_empty() { ask_policy()? } else { options.policy.to_string() };
    let Some(_lock) = library_lock(output, repo)? else { fail!("{BUSY}") };
    register(output, repo, &name, &source, &policy, &skill)?;
    Ok(0)
}

pub fn add(output: &dyn Output, engine: &str, args: &[String]) -> Result<i32> {
    let parsed = parse_options(args, &["name", "policy", "path", "ref", "library"], &["dryrun", "nopublish", "publish"])?;
    let [link] = parsed.positional.as_slice() else {
        output.err(ADD_USAGE);
        return Ok(2);
    };
    let options = AddOptions {
        name: parsed.value("name"),
        policy: parsed.value("policy"),
        path: parsed.value("path"),
        reference: parsed.value("ref"),
        dry_run: parsed.has("dryrun"),
        publish: !parsed.has("nopublish"),
    };
    if !["", "auto", "confirm"].contains(&options.policy) {
        return Err(Failure::usage("The policy is auto or confirm."));
    }
    let repo = resolve_library(parsed.value("library"))?;
    if !is_folder(link) {
        return add_link(output, &repo, link, &options);
    }
    if [options.policy, options.path, options.reference].iter().any(|value| !value.is_empty()) {
        fail!("Для своей папки --policy, --path и --ref не нужны: у неё нет внешнего источника.");
    }
    add_folder(output, engine, &repo, link, &options)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_of_a_skill_are_those_of_the_server() {
        // The expected values come from tree_hash and executable_hash of server/skills.py.
        let file = |name: &str, text: &str, executable| ArchiveFile { name: name.into(), kind: Kind::File, executable, data: text.into() };
        let hashes = hash_files(&[file("b.txt", "B", false), file("a/z.sh", "Z", true), file("a.txt", "A", false)]);
        assert_eq!(hashes.0, "dd04fb28879c09843fb181b7cdb4de0a0faa3293c24bd2d5a711ddb4ec429f87");
        assert_eq!(hashes, hash_files(&[file("a.txt", "A", false), file("a/z.sh", "Z", true), file("b.txt", "B", false)]));
        assert_eq!(hash_files(&[file("SKILL.md", "", false)]).1, "ee29ad1d0e8f4747e6f649ba5e5e420176efcbad301b985f9b93640923193910");
    }

    #[test]
    fn names_in_a_frontmatter() {
        for (text, name) in [("---\nname: a-b\ndescription: d\n---\n", Some("a-b")), ("---\r\nname: 'x'\r\ndescription: d\r\n---", Some("x")),
            ("\u{feff}---\nname: a\ndescription: d\n---\n", Some("a")),
            ("---\nname:\ndescription: d\n---", None), ("---\nname: a\n---\ndescription: d", None), ("name: a", None), ("---\nname: a", None)] {
            assert_eq!(skill_name_of(text.as_bytes(), "").ok().as_deref(), name, "{text}");
        }
        assert!(skill_name_of(b"---\nname: a\ndescription: d\n---", "b").is_err());
    }

    #[test]
    fn folders_of_a_source() {
        for (path, normal) in [("", "."), ("/a//b/./c/", "a/b/c"), ("a/../b", "b"), ("../a", "../a"), ("a/../../b", "../b")] {
            assert_eq!(normalize(path), normal);
        }
        let source = |path: &str, reference: &str| Source::Git { url: "https://h/o/r.git".into(), path: path.into(), reference: reference.into() };
        check_source(&source("a/b", "refs/tags/v1")).unwrap();
        for wrong in [source("../a", "refs/heads/main"), source("C:/a", "refs/heads/main"), source("a", "main"), source("a", "refs/heads/a b"),
            Source::Url { url: "http://h/SKILL.md".into() }, Source::Url { url: "https://u:p@h/SKILL.md".into() }] {
            assert!(check_source(&wrong).is_err(), "{wrong:?}");
        }
    }
}
