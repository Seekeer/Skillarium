//! The same for Linux: symbolic links, flock and the terminal.
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{self, Read};
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::{fs, mem};

use crate::system::{At, Failure, Result};

/// Opens a file and locks it with flock(2), or returns None while another process holds it.
pub fn open_exclusive(name: &str) -> Result<Option<File>> {
    let file = OpenOptions::new().read(true).write(true).create(true).truncate(false).mode(0o666).open(name).at(name)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(error)) => Err(Failure::new(format!("Cannot lock {name}: {error}"))),
    }
}

pub fn create_link(link: &str, target: &str) -> io::Result<()> {
    std::os::unix::fs::symlink(target, link)
}

pub fn remove_link(link: &str) -> io::Result<()> {
    fs::remove_file(link)
}

pub fn host_name() -> String {
    let mut name = [0u8; 256];
    // SAFETY: the last byte stays zero.
    unsafe { libc::gethostname(name.as_mut_ptr().cast(), name.len() - 1) };
    let length = name.iter().position(|byte| *byte == 0).unwrap_or(0);
    String::from_utf8_lossy(&name[..length]).into_owned()
}

/// The keyboard without echo; the terminal gets its mode back afterwards.
pub struct Keyboard {
    terminal: File,
    mode: libc::termios,
}

impl Keyboard {
    /// The terminal itself, also when standard input is something else (curl ... | bash).
    pub fn open() -> io::Result<Self> {
        let terminal = OpenOptions::new().read(true).write(true).open("/dev/tty")?;
        // SAFETY: an open descriptor and a structure of ours.
        unsafe {
            let mut mode: libc::termios = mem::zeroed();
            if libc::tcgetattr(terminal.as_raw_fd(), &mut mode) != 0 {
                return Err(io::Error::last_os_error());
            }
            let mut raw = mode;
            raw.c_lflag &= !(libc::ECHO | libc::ICANON | libc::ISIG);
            if libc::tcsetattr(terminal.as_raw_fd(), libc::TCSANOW, &raw) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self { terminal, mode })
        }
    }

    pub fn read(&mut self) -> io::Result<Option<char>> {
        let mut bytes = Vec::new();
        loop {
            let mut byte = [0];
            if self.terminal.read(&mut byte)? == 0 {
                return Ok(None);
            }
            bytes.push(byte[0]);
            match std::str::from_utf8(&bytes) {
                Ok(text) => return Ok(text.chars().next()),
                Err(_) if bytes.len() == 4 => return Ok(Some(char::REPLACEMENT_CHARACTER)),
                Err(_) => {}
            }
        }
    }
}

impl Drop for Keyboard {
    fn drop(&mut self) {
        // SAFETY: an open descriptor and the mode it had.
        unsafe { libc::tcsetattr(self.terminal.as_raw_fd(), libc::TCSANOW, &self.mode) };
    }
}
