//! Command-line options in the spelling of both native clients.
use std::collections::HashMap;

use crate::regex;
use crate::system::{Failure, Result};

/// "-TokenFile", "--token-file" and "--TokenFile" are one option.
fn option_key(name: &str) -> String {
    name.replace('-', "").to_lowercase()
}

pub struct Parsed {
    pub values: HashMap<String, String>,
    pub positional: Vec<String>,
}

impl Parsed {
    pub fn has(&self, name: &str) -> bool {
        self.values.contains_key(name)
    }

    /// "" when the option was not given.
    pub fn value(&self, name: &str) -> &str {
        self.values.get(name).map_or("", String::as_str)
    }
}

/// named take a value (--name value, --name=value); switches do not.
pub fn parse_options(args: &[String], named: &[&str], switches: &[&str]) -> Result<Parsed> {
    let mut parsed = Parsed { values: HashMap::new(), positional: Vec::new() };
    let mut args = args.iter();
    while let Some(argument) = args.next() {
        let Some(found) = regex!(r"^(--?[A-Za-z][A-Za-z-]*)(?:=((?s:.*)))?$").captures(argument) else {
            parsed.positional.push(argument.clone());
            continue;
        };
        let key = option_key(&found[1]);
        let inline = found.get(2).map(|value| value.as_str().to_string());
        if named.contains(&key.as_str()) {
            let value = inline.or_else(|| args.next().cloned()).filter(|value| !value.is_empty());
            parsed.values.insert(key, value.ok_or_else(|| Failure::usage(format!("{} needs a value.", &found[1])))?);
        } else if switches.contains(&key.as_str()) && inline.is_none() {
            parsed.values.insert(key, "true".into());
        } else {
            return Err(Failure::usage(format!("Unknown option: {argument}")));
        }
    }
    Ok(parsed)
}

/// Takes --library out of the arguments and leaves the others as they are.
pub fn split_library(args: &[String]) -> Result<(String, Vec<String>)> {
    let mut rest = args.to_vec();
    let Some(at) = rest.iter().position(|item| regex!(r"(?i)^--?library(=|$)").is_match(item)) else {
        return Ok((String::new(), rest));
    };
    let option = rest.remove(at);
    let library = match option.split_once('=') {
        Some((_, value)) => value.to_string(),
        None if at < rest.len() => rest.remove(at),
        None => String::new(),
    };
    if library.is_empty() {
        return Err(Failure::usage("--library needs a folder or a library name."));
    }
    Ok((library, rest))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(args: &[&str]) -> Vec<String> {
        args.iter().map(ToString::to_string).collect()
    }

    #[test]
    fn options_of_both_native_clients() {
        let named = ["library", "tokenfile"];
        for args in [["--library", "x", "--token-file=y", "--no-app"].as_slice(), &["-Library", "x", "-TokenFile", "y", "-NoApp"]] {
            let parsed = parse_options(&list(args), &named, &["noapp"]).unwrap();
            assert_eq!((parsed.value("library"), parsed.value("tokenfile"), parsed.has("noapp"), parsed.positional.len()), ("x", "y", true, 0));
        }
        let message = |args: &[&str]| parse_options(&list(args), &named, &["noapp"]).err().unwrap().message;
        assert!(message(&["--library"]).contains("needs a value") && message(&["--library="]).contains("needs a value"));
        assert!(message(&["--what"]).contains("Unknown option") && message(&["--no-app=1"]).contains("Unknown option"));
        assert_eq!(parse_options(&list(&["-", "a=b", "--library=a\nb"]), &named, &[]).unwrap().positional, ["-", "a=b"]);
    }

    #[test]
    fn a_library_among_other_arguments() {
        assert_eq!(split_library(&list(&["bind", "--library=a b", "x"])).unwrap(), ("a b".into(), list(&["bind", "x"])));
        assert_eq!(split_library(&list(&["-Library", "x", "-Mode", "Sync"])).unwrap(), ("x".into(), list(&["-Mode", "Sync"])));
        assert_eq!(split_library(&list(&["status"])).unwrap(), (String::new(), list(&["status"])));
        assert!(split_library(&list(&["status", "--library"])).is_err());
    }
}
