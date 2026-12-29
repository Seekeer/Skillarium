//! The locks shared with the clients before 0.9.1 and with the server's Python: the same files,
//! the same kind of lock (an exclusive open on Windows, flock on Linux).
use std::fs::File;
use std::time::{Duration, Instant};

use crate::fail;
use crate::os::open_exclusive;
use crate::system::{Result, sleep, variable};

/// Held until it is dropped, and by the system until this process ends.
pub struct Lock(#[allow(dead_code)] File);

/// Takes the lock, or returns None while another process holds it.
pub fn try_lock(file: &str) -> Result<Option<Lock>> {
    Ok(open_exclusive(file)?.map(Lock))
}

/// Waits for the lock; other runs hold it for seconds.
pub fn wait_for_lock(file: &str, refusal: &str) -> Result<Lock> {
    let seconds = variable("AGENT_SKILLS_LOCK_TIMEOUT").and_then(|value| value.parse().ok()).unwrap_or(300.0);
    let start = Instant::now();
    loop {
        if let Some(lock) = try_lock(file)? {
            return Ok(lock);
        }
        if start.elapsed() > Duration::from_secs_f64(seconds) {
            fail!("{refusal}");
        }
        sleep(200);
    }
}
