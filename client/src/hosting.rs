//! Pull requests of a library through the Gitea API. Credentials come from the Git
//! credential helper; messages never include them.
use std::cell::RefCell;

use serde_json::{Value, json};

use crate::git::{Options, QUIET, git, git_answer, try_git_with};
use crate::http::{Request, request, split_url};
use crate::library::MAIN;
use crate::system::{Output, Result, base64};
use crate::{fail, regex};

#[derive(Clone)]
pub struct Pull {
    pub number: u64,
    pub url: String,
    pub head: String,
}

impl Pull {
    fn of(data: &Value) -> Self {
        let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
        Self { number: data["number"].as_u64().unwrap_or(0), url: text(&data["html_url"]), head: text(&data["head"]["sha"]) }
    }
}

fn is_ok(status: u16) -> bool {
    matches!(status, 200 | 201 | 204)
}

fn api_base(output: &dyn Output, repo: &str) -> Result<String> {
    if let Some(configured) = git_answer(repo, &["config", "--get", "agent-skills.api"])?.filter(|url| !url.is_empty()) {
        return Ok(configured.trim_end_matches('/').to_string());
    }
    let url = git(output, repo, &["remote", "get-url", "origin"])?;
    if let Some(web) = regex!(r"^(https?)://(?:[^@/]*@)?([^/]+)/(.+?)(?:\.git)?/?$").captures(&url) {
        return Ok(format!("{}://{}/api/v1/repos/{}", &web[1], &web[2], &web[3]));
    }
    if let Some(ssh) = regex!(r"^(?:ssh://)?(?:[^@/]+@)?([^:/]+)(?::\d+)?[:/](.+?)(?:\.git)?/?$").captures(&url) {
        return Ok(format!("https://{}/api/v1/repos/{}", &ssh[1], &ssh[2]));
    }
    fail!("Cannot derive hosting API; set git config agent-skills.api")
}

/// User and password Git has for a host. environment: for callers that must not reach a password prompt.
pub fn stored_credential(repo: &str, scheme: &str, host: &str, environment: &[(&str, &str)]) -> Result<Option<(String, String)>> {
    let input = format!("protocol={scheme}\nhost={host}\n\n");
    let result = try_git_with(repo, &[&QUIET[..], &["credential", "fill"]].concat(), Options { environment, input: input.as_bytes() })?;
    let answer = String::from_utf8_lossy(&result.stdout);
    let field = |name: &str| answer.lines().filter_map(|line| line.split_once('=')).find(|(key, _)| *key == name).map(|(_, value)| value.to_string());
    let password = field("password").filter(|password| result.code == 0 && !password.is_empty());
    Ok(password.map(|password| (field("username").unwrap_or_default(), password)))
}

pub struct Hosting<'a> {
    output: &'a dyn Output,
    repo: &'a str,
    /// Address of the API and the authorization of this run.
    access: RefCell<Option<(String, String)>>,
}

impl<'a> Hosting<'a> {
    pub fn new(output: &'a dyn Output, repo: &'a str) -> Self {
        Self { output, repo, access: RefCell::new(None) }
    }

    fn access(&self) -> Result<(String, String)> {
        if let Some(access) = &*self.access.borrow() {
            return Ok(access.clone());
        }
        let base = api_base(self.output, self.repo)?;
        let Some((scheme, host)) = split_url(&base).and_then(|(origin, _)| origin.split_once("://").map(|(a, b)| (a.to_string(), b.to_string()))) else {
            fail!("Invalid hosting API: {base}");
        };
        let Some((user, password)) = stored_credential(self.repo, &scheme, &host, &[])? else {
            fail!("Hosting credentials are unavailable; publication pending.");
        };
        let access = (base, format!("Basic {}", base64(format!("{user}:{password}").as_bytes())));
        *self.access.borrow_mut() = Some(access.clone());
        Ok(access)
    }

    /// Status and data of an answer; an empty one is null.
    fn call(&self, method: &str, path: &str, body: Option<Value>) -> Result<(u16, Value)> {
        let (base, authorization) = self.access()?;
        let body = body.map(|body| body.to_string());
        let mut headers = vec![("Accept", "application/json"), ("Authorization", &*authorization)];
        if body.is_some() {
            headers.push(("Content-Type", "application/json"));
        }
        let answer = request(&Request { method, headers: &headers, body: body.as_deref(), ..Request::get(&format!("{base}{path}")) });
        let response = match answer {
            Err(error) if error.network => fail!("Hosting unavailable; publication pending."),
            answer => answer?,
        };
        if matches!(response.status, 401 | 403) {
            fail!("Hosting rejected access ({}); publication pending.", response.status);
        }
        Ok((response.status, serde_json::from_slice(&response.body).unwrap_or_default()))
    }

    pub fn open_pull(&self, branch: &str) -> Result<Option<Pull>> {
        for page in 1.. {
            let (status, data) = self.call("GET", &format!("/pulls?state=open&limit=50&page={page}"), None)?;
            if status != 200 {
                fail!("Cannot list pull requests ({status}).");
            }
            let items = data.as_array().map(Vec::as_slice).unwrap_or_default();
            if let Some(found) = items.iter().find(|item| item["head"]["ref"] == branch && item["base"]["ref"] == MAIN) {
                return Ok(Some(Pull::of(found)));
            }
            if items.len() < 50 {
                break;
            }
        }
        Ok(None)
    }

    /// Exactly one pull request for a pushed branch.
    pub fn ensure_pull(&self, branch: &str, title: &str, body: &str) -> Result<Pull> {
        if let Some(open) = self.open_pull(branch)? {
            return Ok(open);
        }
        let (status, data) = self.call("POST", "/pulls", Some(json!({ "head": branch, "base": MAIN, "title": title, "body": body })))?;
        if matches!(status, 200 | 201) {
            return Ok(Pull::of(&data));
        }
        // The request may have succeeded although the response was lost.
        match self.open_pull(branch)? {
            Some(pull) => Ok(pull),
            None => fail!("Pull request not created; retry later."),
        }
    }

    /// Merge when the checks succeed, only for this exact head commit.
    pub fn schedule_merge(&self, number: u64, head: &str) -> Result<()> {
        let body = json!({ "Do": "merge", "merge_when_checks_succeed": true, "head_commit_id": head, "delete_branch_after_merge": true });
        let path = format!("/pulls/{number}/merge");
        let (mut status, data) = self.call("POST", &path, Some(body.clone()))?;
        if status == 409 && data["message"].as_str().is_some_and(|message| message.to_lowercase().contains("schedul")) {
            // Renew an earlier schedule for the current head.
            self.call("DELETE", &path, None)?;
            status = self.call("POST", &path, Some(body))?.0;
        }
        if is_ok(status) || self.call("GET", &format!("/pulls/{number}"), None)?.1["merged"] == true {
            return Ok(());
        }
        fail!("Automatic merge was not accepted for pull request #{number} ({status}).")
    }

    pub fn update_pull(&self, number: u64) -> Result<()> {
        let (status, _) = self.call("POST", &format!("/pulls/{number}/update?style=merge"), None)?;
        if !is_ok(status) {
            fail!("Cannot update the proposal ({status}); wait for the server.");
        }
        Ok(())
    }
}
