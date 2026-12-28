//! Git as the user has it. Nothing here asks for a password: scheduled runs have no one to
//! answer. A folder "" means a command outside any repository.
use crate::system::{Output, Result, RunResult, run, variable};
use crate::{fail, regex};

/// Keeps the credential helper from opening its window.
pub const QUIET: [&str; 2] = ["-c", "credential.interactive=false"];

#[derive(Default, Clone, Copy)]
pub struct Options<'a> {
    pub environment: &'a [(&'a str, &'a str)],
    pub input: &'a [u8],
}

impl<'a> Options<'a> {
    pub fn input(input: &'a [u8]) -> Self {
        Self { input, ..Self::default() }
    }

    pub fn environment(environment: &'a [(&'a str, &'a str)]) -> Self {
        Self { environment, ..Self::default() }
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim_end_matches(['\r', '\n']).to_string()
}

/// Runs Git and returns whatever happened.
pub fn try_git_with(folder: &str, args: &[&str], options: Options) -> Result<RunResult> {
    let ssh = variable("GIT_SSH_COMMAND").unwrap_or_else(|| "ssh -oBatchMode=yes -oConnectTimeout=15".into());
    let mut environment = vec![("GIT_TERMINAL_PROMPT", "0"), ("GCM_INTERACTIVE", "Never"), ("GIT_SSH_COMMAND", ssh.as_str())];
    environment.extend(options.environment);
    let place: &[&str] = if folder.is_empty() { &[] } else { &["-C", folder] };
    run("git", &[place, args].concat(), &environment, options.input)
}

pub fn try_git(folder: &str, args: &[&str]) -> Result<RunResult> {
    try_git_with(folder, args, Options::default())
}

/// For questions Git answers with its exit code.
pub fn git_agrees(folder: &str, args: &[&str]) -> Result<bool> {
    Ok(try_git(folder, args)?.code == 0)
}

/// Output, or None when Git refuses.
pub fn git_answer(folder: &str, args: &[&str]) -> Result<Option<String>> {
    let result = try_git(folder, args)?;
    Ok((result.code == 0).then(|| text(&result.stdout)))
}

/// Git's own last words without credentials of a URL.
pub fn reason_of(stderr: &[u8], lines: usize) -> String {
    let words = String::from_utf8_lossy(stderr);
    let words: Vec<&str> = words.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    let words = words[words.len().saturating_sub(lines)..].join("\n");
    regex!(r"://[^/@\s]+@").replace_all(&words, "://").into_owned()
}

pub fn git_bytes(output: &dyn Output, folder: &str, args: &[&str], options: Options) -> Result<Vec<u8>> {
    let result = try_git_with(folder, args, options)?;
    let words = reason_of(&result.stderr, usize::MAX);
    if !words.is_empty() {
        output.err(&words);
    }
    if result.code != 0 {
        // The reason also goes into the failure: the synchronization status keeps it for the
        // app and `skillarium libraries`.
        let reason = reason_of(&result.stderr, 8);
        if reason.is_empty() {
            fail!("git failed (exit {}).", result.code);
        }
        fail!("git failed (exit {}): {reason}", result.code);
    }
    Ok(result.stdout)
}

pub fn git_with(output: &dyn Output, folder: &str, args: &[&str], options: Options) -> Result<String> {
    Ok(text(&git_bytes(output, folder, args, options)?))
}

/// Output of a command that has to succeed; Git's messages are passed on.
pub fn git(output: &dyn Output, folder: &str, args: &[&str]) -> Result<String> {
    git_with(output, folder, args, Options::default())
}

pub fn git_lines(output: &dyn Output, folder: &str, args: &[&str]) -> Result<Vec<String>> {
    Ok(git(output, folder, args)?.lines().filter(|line| !line.is_empty()).map(str::to_string).collect())
}

/// Paths printed with -z.
pub fn git_paths(output: &dyn Output, folder: &str, args: &[&str]) -> Result<Vec<String>> {
    let bytes = git_bytes(output, folder, args, Options::default())?;
    Ok(String::from_utf8_lossy(&bytes).split('\0').filter(|path| !path.is_empty()).map(str::to_string).collect())
}

#[cfg(test)]
mod tests {
    #[test]
    fn messages_of_git_lose_credentials() {
        let words = b"hint: one\n\nfatal: cannot read https://user:secret@host/x\n\n";
        assert_eq!(super::reason_of(words, 1), "fatal: cannot read https://host/x");
        assert_eq!(super::reason_of(words, 8), "hint: one\nfatal: cannot read https://host/x");
    }
}
