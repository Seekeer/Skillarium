//! A link to a skill as people copy it from a browser, turned into a registry source.
//!
//! Understood: a repository (https://host/owner/repo[.git], also file:// in tests), the web
//! view of a folder or of its SKILL.md on GitHub (tree/blob), GitLab (-/tree, -/blob) and
//! Gitea/Forgejo (src/branch, src/tag), raw.githubusercontent.com, and any other HTTPS
//! address of a single SKILL.md file. The same rules as server/links.py.
use serde::Serialize;

use crate::fail;
use crate::git::{reason_of, try_git};
use crate::regex;
use crate::system::{Failure, Result};

/// As the registry stores it.
#[derive(Serialize, Clone, PartialEq, Debug)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Source {
    Git {
        url: String,
        path: String,
        #[serde(rename = "ref")]
        reference: String,
    },
    Url {
        url: String,
    },
}

#[derive(Default)]
pub struct RemoteRefs {
    pub names: Vec<String>,
    /// Branch HEAD points to.
    pub head: Option<String>,
}

/// Path segments that start the ref part of a web view, by hosting.
const VIEWS: [&[&str]; 7] = [&["tree"], &["blob"], &["-", "tree"], &["-", "blob"], &["src", "branch"], &["src", "tag"], &["src", "commit"]];

pub fn remote_refs(url: &str) -> Result<RemoteRefs> {
    let result = try_git("", &["ls-remote", "--symref", url])?;
    if result.code != 0 {
        fail!("Репозиторий {url} недоступен: {}", reason_of(&result.stderr, 8));
    }
    let mut refs = RemoteRefs::default();
    for line in String::from_utf8_lossy(&result.stdout).lines() {
        let Some((value, name)) = line.trim().split_once('\t') else { continue };
        if let Some(branch) = value.strip_prefix("ref: ") {
            if name == "HEAD" {
                refs.head = Some(branch.to_string());
            }
        } else if (name.starts_with("refs/heads/") || name.starts_with("refs/tags/")) && !name.ends_with("^{}") {
            refs.names.push(name.to_string());
        }
    }
    Ok(refs)
}

/// The longest leading segments that name a branch or tag; the rest is the folder.
fn split_ref<'a>(rest: &'a [String], marker: &str, names: &[String]) -> Result<(String, &'a [String])> {
    let kinds: &[&str] = match marker {
        "src/commit" => fail!("Это ссылка на коммит. Дайте ссылку на ветку или тег: по ним скилл получает обновления."),
        "src/branch" => &["refs/heads/"],
        "src/tag" => &["refs/tags/"],
        _ => &["refs/heads/", "refs/tags/"],
    };
    for count in (1..=rest.len()).rev() {
        let name = rest[..count].join("/");
        if let Some(found) = kinds.iter().map(|kind| format!("{kind}{name}")).find(|item| names.contains(item)) {
            return Ok((found, &rest[count..]));
        }
    }
    fail!("Ветка или тег из ссылки в репозитории не найдены.")
}

/// %D0%BF back to letters; a part that is not valid stays as it is.
fn decode(part: &str) -> String {
    let mut bytes = Vec::new();
    let mut rest = part.as_bytes();
    while let [first, tail @ ..] = rest {
        rest = tail;
        if *first == b'%' {
            let Some(byte) = tail.get(..2).and_then(|code| u8::from_str_radix(std::str::from_utf8(code).ok()?, 16).ok()) else { return part.to_string() };
            bytes.push(byte);
            rest = &tail[2..];
        } else {
            bytes.push(*first);
        }
    }
    String::from_utf8(bytes).unwrap_or_else(|_| part.to_string())
}

pub fn parse_link(link: &str, refs_of: impl Fn(&str) -> Result<RemoteRefs>) -> Result<Source> {
    let help = "Нужна ссылка https://… на репозиторий, папку скилла или его SKILL.md.";
    let found = regex!(r"^([A-Za-z][A-Za-z0-9+.-]*)://([^/?#]*)([^?#]*)").captures(link.trim()).ok_or_else(|| Failure::new(help))?;
    let (plain, host, location) = (&found[0], &found[2], &found[3]);
    match (found[1].to_lowercase().as_str(), host) {
        ("file", _) => {
            let url = plain.trim_end_matches('/').to_string();
            let reference = refs_of(&url)?.head.unwrap_or_else(|| "refs/heads/main".into());
            return Ok(Source::Git { url, path: ".".into(), reference });
        }
        ("https", host) if !host.is_empty() => {}
        ("http", host) if !host.is_empty() => fail!("Ссылка должна быть https://."),
        _ => fail!("{help}"),
    }
    let repository = |parts: &[String]| {
        let name = parts.join("/");
        format!("https://{host}/{}.git", name.strip_suffix(".git").unwrap_or(&name))
    };
    let parts: Vec<String> = location.split('/').filter(|part| !part.is_empty()).map(decode).collect();
    let (url, rest, marker) = if host == "raw.githubusercontent.com" && parts.len() >= 4 {
        let is_full = parts[2] == "refs" && matches!(parts[3].as_str(), "heads" | "tags");
        (format!("https://github.com/{}/{}.git", parts[0], parts[1]), &parts[if is_full { 4 } else { 2 }..], "blob".to_string())
    } else {
        let views = (2..parts.len()).flat_map(|index| VIEWS.iter().map(move |view| (index, *view)));
        match { views }.find(|(index, view)| parts[*index..].iter().map(String::as_str).take(view.len()).eq(view.iter().copied())) {
            Some((index, view)) => (repository(&parts[..index]), &parts[index + view.len()..], view.join("/")),
            None if parts.len() < 2 => fail!("В ссылке нет владельца и репозитория."),
            None if parts.last().is_some_and(|name| name.to_lowercase().ends_with(".md")) => return Ok(Source::Url { url: plain.to_string() }),
            None => {
                let url = repository(&parts);
                let Some(reference) = refs_of(&url)?.head else {
                    fail!("Не удалось определить основную ветку репозитория; дайте ссылку на ветку.");
                };
                return Ok(Source::Git { url, path: ".".into(), reference });
            }
        }
    };
    if rest.is_empty() {
        fail!("В ссылке нет ветки или тега.");
    }
    let (reference, mut folder) = split_ref(rest, &marker, &refs_of(&url)?.names)?;
    if let [start @ .., last] = folder {
        let is_skill = last.to_lowercase() == "skill.md";
        if marker.ends_with("blob") && !is_skill {
            fail!("Ссылка ведёт на файл. Дайте ссылку на папку скилла или на его SKILL.md.");
        }
        if is_skill {
            folder = start;
        }
    }
    if folder.iter().any(|part| part == "." || part == ".." || part.contains(['\\', ':'])) {
        fail!("Недопустимый путь в ссылке.");
    }
    Ok(Source::Git { url, path: if folder.is_empty() { ".".into() } else { folder.join("/") }, reference })
}

#[cfg(test)]
mod tests {
    //! The same cases as tests/test_links.py for the server; the network is a list of refs.
    use super::*;

    fn parse_with(link: &str, head: Option<&str>) -> Result<Source> {
        let names = ["refs/heads/main", "refs/heads/release/2.x", "refs/tags/v1.0"].map(String::from).to_vec();
        parse_link(link, |_| Ok(RemoteRefs { names: names.clone(), head: head.map(String::from) }))
    }

    fn git(url: &str, path: &str, reference: &str) -> Source {
        Source::Git { url: url.into(), path: path.into(), reference: reference.into() }
    }

    #[test]
    fn links_of_folders_and_files() {
        let repository = "https://github.com/o/r.git";
        for (link, source) in [
            ("https://github.com/o/r/tree/main/skills/pdf", git(repository, "skills/pdf", "refs/heads/main")),
            ("https://github.com/o/r/blob/main/skills/pdf/SKILL.md", git(repository, "skills/pdf", "refs/heads/main")),
            ("https://github.com/o/r/blob/main/skills/pdf/SKILL.md?plain=1#L3", git(repository, "skills/pdf", "refs/heads/main")),
            ("https://raw.githubusercontent.com/o/r/main/skills/pdf/SKILL.md", git(repository, "skills/pdf", "refs/heads/main")),
            ("https://raw.githubusercontent.com/o/r/refs/heads/main/skills/pdf/SKILL.md", git(repository, "skills/pdf", "refs/heads/main")),
            ("https://github.com/o/r/tree/release/2.x/pdf", git(repository, "pdf", "refs/heads/release/2.x")),
            ("https://github.com/o/r/tree/v1.0", git(repository, ".", "refs/tags/v1.0")),
            ("https://github.com/o/r/tree/main/my%20skill", git(repository, "my skill", "refs/heads/main")),
            ("https://git.example.org/team/skills/src/branch/main/pdf", git("https://git.example.org/team/skills.git", "pdf", "refs/heads/main")),
            ("https://git.example.org/team/skills/src/tag/v1.0/pdf/SKILL.md", git("https://git.example.org/team/skills.git", "pdf", "refs/tags/v1.0")),
            ("https://gitlab.com/group/sub/repo/-/tree/main/pdf", git("https://gitlab.com/group/sub/repo.git", "pdf", "refs/heads/main")),
            ("https://github.com/o/r", git(repository, ".", "refs/heads/main")),
            ("https://github.com/o/r.git", git(repository, ".", "refs/heads/main")),
            ("https://github.com/o/r/", git(repository, ".", "refs/heads/main")),
            ("file:///srv/skills.git/", git("file:///srv/skills.git", ".", "refs/heads/main")),
            ("https://example.org/skills/SKILL.md", Source::Url { url: "https://example.org/skills/SKILL.md".into() }),
        ] {
            assert_eq!(parse_with(link, Some("refs/heads/main")).unwrap(), source, "{link}");
        }
    }

    #[test]
    fn refusals_say_what_to_give_instead() {
        for (link, reason) in [
            ("github.com/o/r", "Нужна ссылка"),
            ("https:///o/r", "Нужна ссылка"),
            ("http://github.com/o/r", "https"),
            ("https://github.com/o", "нет владельца"),
            ("https://github.com/o/r/tree", "нет ветки"),
            ("https://github.com/o/r/tree/missing/pdf", "не найдены"),
            ("https://github.com/o/r/blob/main/pdf/run.py", "Ссылка ведёт на файл"),
            ("https://git.example.org/o/r/src/commit/abc/pdf", "ссылка на коммит"),
            ("https://github.com/o/r/tree/main/../secret", "Недопустимый путь"),
        ] {
            assert!(parse_with(link, Some("refs/heads/main")).unwrap_err().message.contains(reason), "{link}");
        }
        assert!(parse_with("https://github.com/o/r", None).unwrap_err().message.contains("основную ветку"));
    }

    #[test]
    fn a_source_in_the_registry() {
        let text = serde_json::to_string(&git("u", "p", "r")).unwrap();
        assert_eq!(text, r#"{"kind":"git","url":"u","path":"p","ref":"r"}"#);
        assert_eq!(serde_json::to_string(&Source::Url { url: "u".into() }).unwrap(), r#"{"kind":"url","url":"u"}"#);
    }
}
