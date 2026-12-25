//! What the app takes from the client. It runs inside the app: every call answers with an exit
//! code, the JSON the command would print and its messages.
use serde::Serialize;
use serde_json::Value;

pub use crate::config::{ConfiguredLibrary, is_library};
pub use crate::engine::{NewerApp, channel_of, deploy_bundled_engine, engine_home, version_of};
pub use crate::library::is_skill_name;
pub use crate::locks::{Lock, try_lock};
pub use crate::system::{
    Result, Terminal, cache_dir, config_file, create_folder, home_dir, join, local_app_data, names_in, parent, random_id, read_text, remove_tree, resolve, timestamp,
    variable, write_text,
};

use crate::config::{configured_entries, read_config};
use crate::system::Collected;

#[derive(Serialize, Debug, PartialEq)]
pub struct Answer {
    pub code: i32,
    pub json: Value,
    pub messages: Vec<String>,
}

/// Runs a command of the program. engine: the folder whose files schedules and links go through;
/// input: what the command reads instead of standard input.
pub fn call(engine: &str, args: &[&str], input: &str) -> Answer {
    let output = Collected { given: input.to_string(), ..Collected::default() };
    let code = crate::run(&output, engine, Ok(args.iter().map(ToString::to_string).collect()));
    Answer { code, json: output.value.take(), messages: output.messages.take() }
}

/// Connected libraries as written; the app starts even with a configuration it cannot read.
pub fn connected_libraries() -> Vec<ConfiguredLibrary> {
    read_config().map(|config| configured_entries(&config)).unwrap_or_default()
}
