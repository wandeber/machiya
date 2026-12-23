use std::{io::Write, process::ChildStdin, sync::Mutex, thread};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    AppHandle, Manager, Wry,
};

const CHECK: &str = "Check for Updates…";
const RELEASES: &str = "https://github.com/wandeber/machiya/releases/latest";

pub struct Updates {
    pub input: Mutex<Option<ChildStdin>>,
    check: MenuItem<Wry>,
    release: MenuItem<Wry>,
}

pub fn install(app: &AppHandle, go: &Submenu<Wry>, tray: &Menu<Wry>) -> tauri::Result<()> {
    let check = MenuItem::with_id(app, "check-updates", CHECK, false, None::<&str>)?;
    let release = MenuItem::with_id(
        app,
        "open-release",
        "Machiya Releases on GitHub…",
        true,
        None::<&str>,
    )?;
    go.append(&PredefinedMenuItem::separator(app)?)?;
    tray.append(&PredefinedMenuItem::separator(app)?)?;
    for item in [&check, &release] {
        go.append(item)?;
        tray.append(item)?;
    }
    app.manage(Updates {
        input: Mutex::new(None),
        check,
        release,
    });
    Ok(())
}

pub fn open_release() {
    // Never navigate to a URL supplied by release metadata or the local cache.
    thread::spawn(|| crate::open_external(&RELEASES.parse().unwrap()));
}

fn menu_labels(message: &str) -> Option<(&'static str, bool, String)> {
    let (phase, available) = message.split_once(':')?;
    let release = if available.is_empty() {
        "Machiya Releases on GitHub…".to_owned()
    } else {
        let parts = available.split('.');
        if parts.clone().count() != 3
            || !parts
                .into_iter()
                .all(|s| !s.is_empty() && s.len() <= 16 && s.bytes().all(|c| c.is_ascii_digit()))
        {
            return None;
        }
        format!("Machiya {available} Available on GitHub…")
    };
    let label = match phase {
        "idle" | "checked" if !available.is_empty() => CHECK,
        "idle" => CHECK,
        "checking" => "Checking for Updates…",
        "checked" => "Up to Date · Check Again…",
        "error" => "Update Check Failed · Retry…",
        _ => return None,
    };
    Some((label, phase != "checking", release))
}

impl Updates {
    pub fn request(&self) {
        // Calendar or Keychain may be waiting for an OS permission prompt.
        // Never block the menu thread behind that prompt.
        let sent = self.input.try_lock().ok().is_some_and(|mut pipe| {
            pipe.as_mut()
                .is_some_and(|stdin| writeln!(stdin, "check-updates").is_ok())
        });
        if !sent {
            let _ = self.check.set_text("Service Busy · Retry Update Check…");
        }
    }

    pub fn render(&self, message: &str) {
        if let Some((label, enabled, release)) = menu_labels(message) {
            let _ = self.check.set_text(label);
            let _ = self.check.set_enabled(enabled);
            let _ = self.release.set_text(release);
        }
    }

    pub fn disconnected(&self) {
        self.input.lock().unwrap().take();
        let _ = self.check.set_enabled(false);
        let _ = self.check.set_text(CHECK);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_only_known_phases_and_numeric_versions() {
        assert!(!menu_labels("checking:").unwrap().1);
        assert!(menu_labels("checked:").unwrap().0.contains("Up to Date"));
        let (label, enabled, release) = menu_labels("error:0.2.0").unwrap();
        assert!(enabled && label.contains("Retry") && release.contains("0.2.0"));
        assert!(menu_labels("checked:0.2.1/redirect").is_none());
        assert!(menu_labels("invalid:").is_none());
    }
}
