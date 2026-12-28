//! Questions to a person at the terminal.
use std::io::{self, BufRead, IsTerminal, Write};

use crate::os::Keyboard;
use crate::system::{Failure, Result};

/// Reads one line without showing it, also when standard input is a script (curl ... | bash).
pub fn read_secret(question: &str) -> Result<String> {
    // The echo goes off before the question appears: a pasted token must not outrun it.
    let mut keyboard = Keyboard::open().map_err(|_| Failure::new("No terminal to ask for the token; pass --token-file."))?;
    eprint!("{question}");
    let mut typed = String::new();
    let result = loop {
        match keyboard.read() {
            Err(error) => break Err(error.into()),
            Ok(None | Some('\r' | '\n' | '\x04')) => break Ok(typed),
            Ok(Some('\x03')) => break Err(Failure { code: 130, ..Failure::new("Cancelled.") }),
            Ok(Some('\x7f' | '\x08')) => drop(typed.pop()),
            Ok(Some(letter)) if letter >= ' ' => typed.push(letter),
            Ok(Some(_)) => {}
        }
    };
    eprintln!();
    result
}

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        Failure::new(error.to_string())
    }
}

/// None when nobody can answer: standard input is not a terminal or was closed.
pub fn ask(question: &str) -> Result<Option<String>> {
    let input = io::stdin();
    if !input.is_terminal() {
        return Ok(None);
    }
    print!("{question}");
    io::stdout().flush()?;
    let mut line = String::new();
    Ok((input.lock().read_line(&mut line)? > 0).then_some(line))
}
