//! HTTP for the hosting API, release files and single-file skills. Certificates and the
//! proxy are the machine's own.
use std::io::Read;
use std::time::Duration;

use ureq::http;
use ureq::tls::{RootCerts, TlsConfig};
use ureq::{Agent, Proxy};

use crate::fail;
use crate::system::{Failure, Result, variable};

const TIMEOUT: Duration = Duration::from_secs(30);

pub struct Request<'a> {
    pub method: &'a str,
    pub url: &'a str,
    pub headers: &'a [(&'a str, &'a str)],
    pub body: Option<&'a str>,
    /// Largest answer accepted, in bytes.
    pub limit: u64,
    /// Told how many bytes of the answer are there.
    pub progress: &'a dyn Fn(usize),
}

impl<'a> Request<'a> {
    pub fn get(url: &'a str) -> Self {
        Self { method: "GET", url, headers: &[], body: None, limit: u64::MAX, progress: &|_| {} }
    }
}

pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
    /// Address after redirects.
    pub url: String,
}

fn network(message: String) -> Failure {
    Failure { network: true, ..Failure::new(message) }
}

// --- Addresses ---------------------------------------------------------------------

/// "https://host:8443" of an address, in one spelling; and what follows it.
pub fn split_url(url: &str) -> Option<(String, &str)> {
    let (scheme, rest) = url.split_once("://")?;
    let (host, path) = rest.split_at(rest.find(['/', '?', '#']).unwrap_or(rest.len()));
    let (scheme, host) = (scheme.to_lowercase(), host.to_lowercase());
    let host = host.strip_suffix(if scheme == "https" { ":443" } else { ":80" }).unwrap_or(&host);
    Some((format!("{scheme}://{host}"), path))
}

/// Host and port of an origin.
pub fn split_origin(origin: &str) -> (&str, u16) {
    let (scheme, host) = origin.split_once("://").unwrap_or(("", origin));
    let default = if scheme == "https" { 443 } else { 80 };
    // The colons inside [::1] belong to the address.
    match host.rsplit_once(':').and_then(|(name, port)| Some((name, port.parse().ok()?))) {
        Some((name, port)) if !name.contains(':') || name.ends_with(']') => (name, port),
        _ => (host, default),
    }
}

/// Letters an address may not hold as they are, as a browser sends them.
fn encode(path: &str) -> String {
    let path = path.split('#').next().unwrap_or_default();
    let mut result = String::new();
    for byte in path.bytes() {
        if byte.is_ascii_graphic() && !b"\"<>\\^`{|}".contains(&byte) { result.push(byte as char) } else { result.push_str(&format!("%{byte:02X}")) }
    }
    result
}

/// A part of a domain name in ASCII letters (RFC 3492): "рф" as "p1ai".
fn punycode(label: &str) -> String {
    const BASE: usize = 36;
    let letters: Vec<usize> = label.chars().map(|letter| letter as usize).collect();
    let mut result: String = label.chars().filter(char::is_ascii).collect();
    let plain = result.len();
    if plain > 0 {
        result.push('-');
    }
    let (mut code, mut delta, mut bias, mut done) = (128, 0, 72, plain);
    while let Some(next) = letters.iter().copied().filter(|letter| *letter >= code).min() {
        delta += (next - code) * (done + 1);
        code = next;
        for letter in &letters {
            if *letter < code {
                delta += 1;
            }
            if *letter != code {
                continue;
            }
            let mut rest = delta;
            for place in (BASE..).step_by(BASE) {
                let limit = place.saturating_sub(bias).clamp(1, 26);
                let digit = if rest < limit { rest } else { limit + (rest - limit) % (BASE - limit) };
                result.push(b"abcdefghijklmnopqrstuvwxyz0123456789"[digit] as char);
                if rest < limit {
                    break;
                }
                rest = (rest - limit) / (BASE - limit);
            }
            done += 1;
            // The bias keeps the next number short.
            delta /= if done == plain + 1 { 700 } else { 2 };
            delta += delta / done;
            bias = 0;
            while delta > 455 {
                delta /= BASE - 1;
                bias += BASE;
            }
            bias += BASE * delta / (delta + 38);
            delta = 0;
        }
        delta += 1;
        code += 1;
    }
    result
}

/// An origin as it is asked for: names of domains in ASCII letters.
fn ascii_origin(origin: &str) -> String {
    let (scheme, host) = origin.split_once("://").unwrap_or(("", origin));
    let (name, port) = host.split_at(if host.is_ascii() { host.len() } else { host.find(':').unwrap_or(host.len()) });
    let labels = name.split('.').map(|label| if label.is_ascii() { label.to_string() } else { format!("xn--{}", punycode(label)) });
    format!("{scheme}://{}{port}", labels.collect::<Vec<_>>().join("."))
}

/// The address a redirect leads to: a reference is resolved against the current one (RFC 3986, 5.2).
fn follow(from: &str, location: &str) -> Option<String> {
    let location = location.split('#').next()?;
    if split_url(location).is_some() {
        return Some(location.to_string());
    }
    let (origin, path) = split_url(from)?;
    if location.starts_with("//") {
        return Some(format!("{}:{location}", origin.split(':').next()?));
    }
    let current = path.split('#').next()?;
    if location.is_empty() {
        return Some(format!("{origin}{current}"));
    }
    let current = current.split('?').next()?;
    let (path, query) = location.split_at(location.find('?').unwrap_or(location.len()));
    let path = match path {
        "" => current.to_string(),
        path if path.starts_with('/') => path.to_string(),
        path => format!("{}/{path}", current.rsplit_once('/').map_or("", |(folder, _)| folder)),
    };
    Some(format!("{origin}{}{query}", without_dots(&path)))
}

/// "/a/./b/../c" as "/a/c".
fn without_dots(path: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let mut is_folder = true;
    for part in path.split('/').skip(1) {
        is_folder = matches!(part, "." | "..");
        match part {
            "." => {}
            ".." => {
                parts.pop();
            }
            _ => parts.push(part),
        }
    }
    format!("/{}{}", parts.join("/"), if is_folder && !parts.is_empty() { "/" } else { "" })
}

// --- The proxy -----------------------------------------------------------------------

/// Whether a list like "localhost, .corp, *.example.org, host:8080, 10.*" has this host.
fn is_direct(list: &str, host: &str, port: u16) -> bool {
    let host = host.trim_matches(['[', ']']);
    list.split([',', ';', ' ']).map(str::trim).filter(|entry| !entry.is_empty()).any(|entry| {
        let entry = entry.to_lowercase();
        let (name, wanted) = match entry.rsplit_once(':') {
            Some((name, number)) if !name.contains(':') => (name, number.parse().ok()),
            _ => (entry.as_str(), None),
        };
        if wanted.is_some_and(|wanted: u16| wanted != port) {
            return false;
        }
        if let Some((start, end)) = name.split_once('*') {
            return host.len() >= start.len() + end.len() && host.starts_with(start) && host.ends_with(end);
        }
        // "corp" and ".corp" stand for the hosts inside as well.
        let domain = name.trim_start_matches('.');
        host == domain || host.strip_suffix(domain).is_some_and(|rest| rest.ends_with('.'))
    })
}

/// The entry of "http=a:1;https=b:2" or of "host:port" for a scheme.
#[cfg_attr(unix, allow(dead_code))]
fn server_for(servers: &str, scheme: &str) -> Option<String> {
    let mut entries = servers.split([';', ' ']).filter(|entry| !entry.is_empty());
    let found = if servers.contains('=') {
        entries.find_map(|entry| entry.split_once('=').filter(|(name, _)| name.eq_ignore_ascii_case(scheme)).map(|(_, server)| server))
    } else {
        entries.next()
    }?;
    Some(if found.contains("://") { found.to_string() } else { format!("http://{found}") })
}

/// The proxy for an origin: from the environment, else from the settings of Windows.
fn proxy_for(origin: &str) -> Option<String> {
    let named = |name: &str| variable(&name.to_lowercase()).or_else(|| variable(name));
    let (host, port) = split_origin(origin);
    let scheme = origin.split(':').next().unwrap_or_default();
    let (http, https) = (named("HTTP_PROXY"), named("HTTPS_PROXY"));
    if http.is_some() || https.is_some() {
        let chosen = if scheme == "https" { https } else { http };
        return chosen.filter(|_| !is_direct(&named("NO_PROXY").unwrap_or_default(), host, port));
    }
    #[cfg(windows)]
    {
        if matches!(host, "localhost" | "127.0.0.1" | "[::1]") {
            return None;
        }
        let settings = crate::os::system_proxy(&format!("{origin}/"));
        // "<local>": names without a dot.
        let is_local = settings.direct.contains("<local>") && !host.contains(['.', ':']);
        if !is_local && !is_direct(&settings.direct, host, port) {
            return server_for(&settings.servers, scheme);
        }
    }
    None
}

// --- Requests ------------------------------------------------------------------------

fn agent(origin: &str) -> Result<Agent> {
    let tls = TlsConfig::builder().root_certs(RootCerts::PlatformVerifier);
    #[cfg(windows)]
    let tls = tls.provider(ureq::tls::TlsProvider::NativeTls);
    let proxy = match proxy_for(origin) {
        Some(address) => Some(Proxy::new(&address).map_err(|error| Failure::new(format!("Invalid proxy address: {error}")))?),
        None => None,
    };
    let config = Agent::config_builder()
        .http_status_as_error(false)
        .max_redirects(0)
        .user_agent("skillarium")
        .timeout_connect(Some(TIMEOUT))
        .timeout_per_read(Some(TIMEOUT))
        .timeout_per_write(Some(TIMEOUT))
        .proxy(proxy)
        .tls_config(tls.build());
    Ok(config.build().new_agent())
}

/// One answer, not following redirects: its status, body and Location.
fn send(options: &Request, url: &str, origin: &str, authorized: bool) -> Result<(u16, Vec<u8>, String)> {
    let mut request = http::Request::builder().method(options.method).uri(url);
    for (name, value) in options.headers {
        if authorized || !name.eq_ignore_ascii_case("Authorization") {
            request = request.header(*name, *value);
        }
    }
    let unreachable = |error: ureq::Error| network(format!("Cannot reach {origin}: {error}"));
    let agent = agent(origin)?;
    let invalid = |error: http::Error| Failure::new(format!("Invalid request to {origin}: {error}"));
    let answer = match options.body {
        None if options.method != "POST" => agent.run(request.body(()).map_err(invalid)?),
        body => agent.run(request.body(body.unwrap_or_default()).map_err(invalid)?),
    };
    let answer = answer.map_err(unreachable)?;
    let location = answer.headers().get("location").and_then(|value| std::str::from_utf8(value.as_bytes()).ok()).unwrap_or_default().to_string();
    let status = answer.status().as_u16();
    let mut body = Vec::new();
    let mut reader = answer.into_body().into_with_config().limit(u64::MAX).reader().take(options.limit.saturating_add(1));
    // A part at a time, to tell the progress.
    while (&mut reader).take(1 << 18).read_to_end(&mut body).map_err(|error| network(format!("Cannot reach {origin}: {error}")))? > 0 {
        (options.progress)(body.len());
    }
    if body.len() as u64 > options.limit {
        fail!("{} is too large.", options.url);
    }
    Ok((status, body, location))
}

pub fn request(options: &Request) -> Result<Response> {
    let mut url = options.url.to_string();
    let first = split_url(&url).map(|(origin, _)| origin);
    for _ in 0..=5 {
        let Some((origin, path)) = split_url(&url) else { fail!("Invalid address: {url}") };
        let address = format!("{}{}", ascii_origin(&origin), encode(path));
        // A token is meant for the server it was given to.
        let (status, body, location) = send(options, &address, &origin, first.as_deref() == Some(&origin))?;
        if !matches!(status, 301 | 302 | 303 | 307 | 308) || location.is_empty() {
            return Ok(Response { status, body, url });
        }
        url = follow(&url, &location).ok_or_else(|| Failure::new(format!("Invalid redirect from {url}")))?;
    }
    Err(network(format!("Too many redirects: {}", options.url)))
}

/// A file or a document; any status but 200 is a Failure.
pub fn download(url: &str, progress: &dyn Fn(usize)) -> Result<Vec<u8>> {
    let response = request(&Request { progress, ..Request::get(url) })?;
    if response.status != 200 {
        fail!("Download failed ({}): {url}", response.status);
    }
    Ok(response.body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn addresses() {
        assert_eq!(split_url("HTTPS://Host:443/A b?c"), Some(("https://host".into(), "/A b?c")));
        assert_eq!(split_url("http://host:8080"), Some(("http://host:8080".into(), "")));
        assert_eq!(split_url("host/path"), None);
        assert_eq!(split_origin("https://host"), ("host", 443));
        assert_eq!(split_origin("http://[::1]:81"), ("[::1]", 81));
        assert_eq!(split_origin("http://[::1]"), ("[::1]", 80));
        assert_eq!(encode("/папка/a b?x=1&y=%20#part"), "/%D0%BF%D0%B0%D0%BF%D0%BA%D0%B0/a%20b?x=1&y=%20");
    }

    #[test]
    fn domains_in_other_letters() {
        for (origin, ascii) in [
            ("https://пример.рф", "https://xn--e1afmkfd.xn--p1ai"), ("http://git.пример.рф:8443", "http://git.xn--e1afmkfd.xn--p1ai:8443"),
            ("https://bücher.example", "https://xn--bcher-kva.example"), ("https://münchen-ost.de", "https://xn--mnchen-ost-9db.de"),
            ("https://他们为什么不说中文.cn", "https://xn--ihqwcrb4cv8a8dqg056pqjye.cn"), ("https://кто-есть-кто.рус", "https://xn-----nlcsduevfec1j.xn--p1acf"),
            ("http://[::1]:80", "http://[::1]:80"), ("https://host", "https://host"),
        ] {
            assert_eq!(ascii_origin(origin), ascii);
        }
    }

    #[test]
    fn addresses_of_redirects() {
        // The examples of RFC 3986, 5.4, without the obsolete ones; a fragment is never sent.
        for (location, target) in [
            ("g", "http://a/b/c/g"), ("./g", "http://a/b/c/g"), ("g/", "http://a/b/c/g/"), ("/g", "http://a/g"), ("//g", "http://g"),
            ("?y", "http://a/b/c/d;p?y"), ("g?y", "http://a/b/c/g?y"), ("#s", "http://a/b/c/d;p?q"), ("g?y#s", "http://a/b/c/g?y"),
            (";x", "http://a/b/c/;x"), ("", "http://a/b/c/d;p?q"), (".", "http://a/b/c/"), ("./", "http://a/b/c/"), ("..", "http://a/b/"),
            ("../g", "http://a/b/g"), ("../..", "http://a/"), ("../../g", "http://a/g"), ("../../../g", "http://a/g"), ("/./g", "http://a/g"),
            ("/../g", "http://a/g"), ("g.", "http://a/b/c/g."), ("..g", "http://a/b/c/..g"), ("./g/.", "http://a/b/c/g/"), ("g/../h", "http://a/b/c/h"),
            ("g?y/../x", "http://a/b/c/g?y/../x"), ("https://b/x", "https://b/x"),
        ] {
            assert_eq!(follow("http://a/b/c/d;p?q", location).unwrap(), target, "{location}");
        }
        for (from, location, target) in [("https://a", "x", "https://a/x"), ("https://a", "?x", "https://a/?x"), ("https://a/p?r=/s", "x", "https://a/x"),
            ("https://a:8443/p", "//b/x", "https://b/x")] {
            assert_eq!(follow(from, location).unwrap(), target, "{from} {location}");
        }
    }

    #[test]
    fn hosts_without_a_proxy() {
        for entry in ["host.corp", ".corp", "*.corp", "corp", "*", "10.0.0.1, host.corp", "host.corp:443", "host.*"] {
            assert!(is_direct(entry, "host.corp", 443), "{entry}");
        }
        for entry in ["", "other.corp", "ost.corp", "host.corp:80", "*.org", "host"] {
            assert!(!is_direct(entry, "host.corp", 443), "{entry}");
        }
        assert!(is_direct("::1", "[::1]", 80) && is_direct("192.168.*", "192.168.1.5", 80));
    }

    #[test]
    fn a_proxy_of_the_windows_settings() {
        assert_eq!(server_for("p:8080", "https").unwrap(), "http://p:8080");
        assert_eq!(server_for("http=a:1;https=b:2", "https").unwrap(), "http://b:2");
        assert_eq!(server_for("p:1;q:2", "http").unwrap(), "http://p:1");
        assert_eq!(server_for("http=a:1", "https"), None);
        assert_eq!(server_for("", "https"), None);
    }

    /// Answers each connection with the next text and returns what was asked.
    fn serve(answers: Vec<String>) -> (String, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            answers.into_iter().map(|answer| {
                let mut stream = listener.accept().unwrap().0;
                let mut asked = String::new();
                for line in BufReader::new(stream.try_clone().unwrap()).lines().map_while(std::result::Result::ok).take_while(|line| !line.is_empty()) {
                    asked += &format!("{}\n", line.to_lowercase());
                }
                let _ = stream.write_all(answer.as_bytes());
                asked
            }).collect()
        });
        (address, server)
    }

    #[test]
    fn a_token_stays_with_its_server() {
        let (other, second) = serve(vec!["HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi".into()]);
        let (own, first) = serve(vec![
            "HTTP/1.1 302 Found\r\nLocation: ?download=1\r\nContent-Length: 0\r\n\r\n".into(),
            format!("HTTP/1.1 302 Found\r\nLocation: {other}/file\r\nContent-Length: 0\r\n\r\n"),
        ]);
        let url = format!("{own}/start");
        let answer = request(&Request { headers: &[("Authorization", "token secret")], ..Request::get(&url) }).unwrap();
        assert_eq!((answer.status, answer.body.as_slice(), answer.url), (200, b"hi".as_slice(), format!("{other}/file")));
        let asked = first.join().unwrap();
        assert!(asked.iter().all(|asked| asked.contains("token secret")) && asked[1].starts_with("get /start?download=1 "));
        let asked = second.join().unwrap();
        assert!(asked[0].starts_with("get /file http/1.1") && asked[0].contains("user-agent: skillarium") && !asked[0].contains("secret"));
    }

    #[test]
    fn answers_that_are_cut_or_too_large() {
        let cut = "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nhalf";
        let (address, server) = serve(vec![cut.into()]);
        assert!(download(&address, &|_| {}).unwrap_err().network);
        server.join().unwrap();
        let (address, server) = serve(vec![format!("HTTP/1.1 200 OK\r\nContent-Length: 5000\r\n\r\n{}", "x".repeat(5000))]);
        let refusal = request(&Request { limit: 1000, ..Request::get(&address) }).err().unwrap();
        assert!(!refusal.network && refusal.message.contains("is too large"));
        server.join().unwrap();
        let (address, server) = serve(vec!["HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n".into()]);
        assert!(download(&address, &|_| {}).unwrap_err().message.contains("Download failed (404)"));
        server.join().unwrap();
    }
}
