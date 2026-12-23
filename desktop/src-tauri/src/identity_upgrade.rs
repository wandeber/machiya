use std::{env, path::Path, process::Command};

const CANONICAL_BUNDLE: &str = "com.wandeber.machiya";

/// Run before Tauri creates its webview, so WebKit cannot initialize an empty
/// canonical profile ahead of the migration. Development binaries are not
/// installed app bundles and do not migrate the user's live profile.
pub fn prepare(identifier: &str) -> Result<bool, String> {
    if identifier != CANONICAL_BUNDLE {
        return Ok(false);
    }
    let executable =
        env::current_exe().map_err(|error| format!("Cannot locate Machiya: {error}"))?;
    let Some(contents) = bundle_contents(&executable) else {
        return Ok(false);
    };
    let resources = contents.join("Resources/control");
    for (script, arguments) in [
        ("migrate-macos-profile.mjs", &["first-launch"][..]),
        ("prepare-data-upgrade.mjs", &[][..]),
    ] {
        let output = Command::new(contents.join("MacOS/node"))
            .current_dir(&resources)
            .arg(resources.join(script))
            .args(arguments)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .output()
            .map_err(|error| format!("Could not prepare the Machiya installation: {error}"))?;
        if !output.status.success() {
            let message = String::from_utf8_lossy(&output.stderr);
            return Err(if message.trim().is_empty() {
                "Could not prepare the Machiya installation. Reopen Machiya to retry.".into()
            } else {
                message.trim().to_owned()
            });
        }
    }
    Ok(true)
}

fn bundle_contents(executable: &Path) -> Option<&Path> {
    let bin = executable.parent()?;
    let contents = bin.parent()?;
    let bundle = contents.parent()?;
    (bin.file_name()? == "MacOS"
        && contents.file_name()? == "Contents"
        && bundle.extension()? == "app")
        .then_some(contents)
}

/// The migration can fail before there is a window to display an error in.
/// Report the reason without initializing the canonical WebKit profile.
pub fn show_error(message: &str) {
    eprintln!("Machiya could not migrate its workspace profile: {message}");
    let _ = Command::new("/usr/bin/osascript")
        .args([
            "-e",
            "on run argv",
            "-e",
            "display alert \"Machiya could not migrate its workspace\" message (item 1 of argv) as warning",
            "-e",
            "end run",
            message,
        ])
        .status();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_packaged_apps_resolve_a_migration_runtime() {
        assert_eq!(
            bundle_contents(Path::new(
                "/Applications/Machiya.app/Contents/MacOS/machiya-desktop"
            )),
            Some(Path::new("/Applications/Machiya.app/Contents"))
        );
        assert_eq!(
            bundle_contents(Path::new("/target/debug/machiya-desktop")),
            None
        );
    }
}
