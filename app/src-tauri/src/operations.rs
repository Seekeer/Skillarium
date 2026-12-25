//! The commands of the client that run in this process. They change files and Git in several
//! steps, so the app ends only after them.
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};

#[derive(Default)]
struct State {
    running: usize,
    closing: bool,
}

#[derive(Default)]
pub struct Operations {
    state: Mutex<State>,
    ended: Condvar,
}

/// One running command.
pub struct Operation<'a>(&'a Operations);

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        self.0.state().running -= 1;
        self.0.ended.notify_all();
    }
}

impl Operations {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// None: the app is closing.
    pub fn begin(&self) -> Option<Operation<'_>> {
        let mut state = self.state();
        if state.closing {
            return None;
        }
        state.running += 1;
        Some(Operation(self))
    }

    pub fn are_running(&self) -> bool {
        self.state().running > 0
    }

    /// Waits for the running commands; no other begins.
    pub fn finish(&self) {
        let mut state = self.state();
        state.closing = true;
        while state.running > 0 {
            state = self.ended.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
    }

    /// The app stays after all.
    pub fn resume(&self) {
        self.state().closing = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::thread;
    use std::time::Duration;

    #[test]
    fn the_app_waits_for_running_commands_and_begins_no_other() {
        let (operations, done) = (Operations::default(), AtomicBool::new(false));
        thread::scope(|scope| {
            let running = operations.begin().unwrap();
            scope.spawn(|| {
                let _running = running;
                while operations.begin().is_some() {
                    thread::sleep(Duration::from_millis(5));
                }
                done.store(true, Ordering::SeqCst);
            });
            assert!(operations.are_running());
            operations.finish();
            assert!(done.load(Ordering::SeqCst) && !operations.are_running());
        });
        assert!(operations.begin().is_none());
        operations.resume();
        assert!(operations.begin().is_some());
    }
}
