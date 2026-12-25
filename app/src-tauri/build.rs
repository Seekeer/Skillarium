use std::path::Path;

/// release/build_app.py names the archive of the engine that the app carries. It goes into the
/// program itself: the builder of AppImages changes every program it finds among the files,
/// and the client does not survive that. Without an archive this is a development build.
fn main() {
    println!("cargo:rerun-if-env-changed=SKILLARIUM_APP_ENGINE");
    let carried = Path::new(&std::env::var("OUT_DIR").unwrap()).join("engine");
    match std::env::var("SKILLARIUM_APP_ENGINE") {
        Ok(archive) => {
            println!("cargo:rerun-if-changed={archive}");
            std::fs::copy(&archive, carried).unwrap_or_else(|error| panic!("{archive}: {error}"));
        }
        Err(_) => std::fs::write(carried, "").unwrap(),
    }
    tauri_build::build();
}
