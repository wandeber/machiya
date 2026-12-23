use std::{
    env,
    io::{self, BufRead, BufReader},
    path::PathBuf,
    process::{Command, Stdio},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::{Duration, Instant},
};
use tauri::{Manager, Url, WebviewWindow};

#[derive(Clone, Copy)]
pub struct Ports {
    pub web: u16,
    pub api: u16,
}

impl Ports {
    pub fn from_env() -> io::Result<Self> {
        fn port(key: &str, legacy: &str, fallback: u16) -> io::Result<u16> {
            match env::var(key).or_else(|_| env::var(legacy)) {
                Ok(value) => value.parse().ok().filter(|n| *n >= 1024).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::InvalidInput, format!("Invalid {key}"))
                }),
                Err(_) => Ok(fallback),
            }
        }
        let web = port("MACHIYA_DESKTOP_PORT", "AGENT_CONTROL_DESKTOP_PORT", 3776)?;
        let api = port("MACHIYA_DESKTOP_API_PORT", "AGENT_CONTROL_DESKTOP_API_PORT", 3777)?;
        if web == api {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Use distinct desktop ports",
            ));
        }
        Ok(Self { web, api })
    }

    pub fn url(&self) -> Url {
        format!(
            "http://localhost:{}/?apiPort={}#/office",
            self.web, self.api
        )
        .parse()
        .unwrap()
    }

    pub fn is_console(&self, url: &Url) -> bool {
        // Run and flow selection live in the query, even after moving to the office.
        // Allow reloading that selection without ever accepting another API origin.
        let mut query = url.query_pairs();
        let api = self.api.to_string();
        url.scheme() == "http"
            && url.host_str() == Some("localhost")
            && url.port() == Some(self.web)
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && query
                .next()
                .is_some_and(|(key, value)| key == "apiPort" && value == api)
            && query.all(|(key, _)| matches!(key.as_ref(), "run_id" | "flow_id"))
    }
}

pub struct Online(pub AtomicBool);

pub fn trace(stage: &str) {
    if env::var_os("MACHIYA_DESKTOP_TRACE").or_else(|| env::var_os("AGENT_CONTROL_DESKTOP_TRACE")).is_some() {
        eprintln!("Desktop startup: {stage}");
    }
}

fn command(resources: PathBuf, ports: Ports) -> io::Result<Command> {
    let exe = env::current_exe()?;
    let bin = exe.parent().unwrap();
    // NSIS installs the service beside the executable. Tauri's canonical
    // resource path can have a Windows device prefix unsuitable for Node.
    let root = if cfg!(windows) {
        bin
    } else {
        resources.as_path()
    }
    .join("control");
    #[cfg(debug_assertions)]
    let root = if root.join("service.mjs").is_file() {
        root
    } else {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("staged/service")
    };
    let mut paths = vec![bin.to_owned()];
    let home = env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    if let Some(home) = home.as_ref() {
        let home = PathBuf::from(home);
        paths.extend([home.join(".local/bin"), home.join(".cargo/bin")]);
        #[cfg(target_os = "macos")]
        paths.push(home.join("Library/pnpm"));
    }
    #[cfg(target_os = "macos")]
    paths.extend([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ]);
    paths.extend(
        env::split_paths(&env::var_os("PATH").unwrap_or_default()).filter(|p| p.is_absolute()),
    );
    #[cfg(windows)]
    for (variable, subdirectory) in [("APPDATA", "npm"), ("LOCALAPPDATA", "pnpm")] {
        if let Some(dir) = env::var_os(variable) {
            paths.push(PathBuf::from(dir).join(subdirectory));
        }
    }
    let mut command = Command::new(bin.join(format!("node{}", env::consts::EXE_SUFFIX)));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // The sidecar communicates over pipes and must never open a console window.
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
        if let Some(home) = home {
            command.env("HOME", home);
        }
    }
    command
        .current_dir(&root)
        .env("PATH", env::join_paths(paths).map_err(io::Error::other)?)
        .env("MACHIYA_DESKTOP_VERSION", env!("CARGO_PKG_VERSION"))
        .arg("service.mjs")
        .arg(ports.web.to_string())
        .arg(ports.api.to_string())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(if env::var_os("MACHIYA_DESKTOP_TRACE").or_else(|| env::var_os("AGENT_CONTROL_DESKTOP_TRACE")).is_some() {
            Stdio::inherit()
        } else {
            Stdio::null()
        });
    // A shell or another Codex client can launch this app with a different
    // CODEX_HOME. Keep that account available as a CLI profile while using
    // the local Desktop home for the control socket and native thread IDs.
    command.env_remove("AGENT_CONTROL_DESKTOP_CLI_HOME");
    command.env_remove("MACHIYA_DESKTOP_CLI_HOME");
    if let Some(home) = env::var_os("CODEX_HOME") {
        command.env("AGENT_CONTROL_DESKTOP_CLI_HOME", home);
    }
    if let Some(home) = env::var_os("MACHIYA_DESKTOP_CODEX_HOME").or_else(|| env::var_os("AGENT_CONTROL_DESKTOP_CODEX_HOME")) {
        command.env("CODEX_HOME", home);
    } else {
        command.env_remove("CODEX_HOME");
    }
    // Launch as the local operator, never as the chat or worker that built the app.
    for key in [
        "CODEX_THREAD_ID",
        "AGENT_CONTROL_REQUESTER_THREAD_ID",
        "AGENT_CONTROL_TOKEN",
        "AGENT_CONTROL_ADMIN_KEY",
        "AGENT_CONTROL_SQLITE_BINDING",
        "NODE_OPTIONS",
        "NODE_PATH",
        "AGENT_CONTROL_TELEGRAM_API_ID",
        "AGENT_CONTROL_TELEGRAM_API_HASH",
        "AGENT_CONTROL_TELEGRAM_KEYCHAIN",
        "MACHIYA_REQUESTER_THREAD_ID",
        "MACHIYA_TOKEN",
        "MACHIYA_ADMIN_KEY",
        "MACHIYA_SQLITE_BINDING",
        "MACHIYA_TELEGRAM_API_ID",
        "MACHIYA_TELEGRAM_API_HASH",
        "MACHIYA_TELEGRAM_KEYCHAIN",
    ] {
        command.env_remove(key);
    }
    #[cfg(target_os = "macos")]
    command.env("AGENT_CONTROL_TELEGRAM_KEYCHAIN", "1");
    Ok(command)
}

/// A closed stdin ends the owned server on quit, including an unexpected app exit.
/// A service restart uses the same origins, so open pages reconnect without losing drafts.
pub fn supervise(window: WebviewWindow, ports: Ports) -> tauri::Result<()> {
    let resources = window.path().resource_dir()?;
    thread::spawn(move || {
        let mut opened = false;
        let mut retry = 1;
        loop {
            let start = Instant::now();
            let online = window.state::<Online>();
            let mut busy = false;
            let spawned = command(resources.clone(), ports).and_then(|mut c| c.spawn());
            if let Ok(mut child) = spawned {
                trace("spawned local service");
                let updates = window.state::<crate::updates::Updates>();
                *updates.input.lock().unwrap() = child.stdin.take();
                let reader = BufReader::new(child.stdout.take().unwrap());
                for line in reader.lines().map_while(Result::ok) {
                    if line == "ready" {
                        trace("local service ready");
                        online.0.store(true, Ordering::Release);
                        if !opened {
                            opened = window.navigate(ports.url()).is_ok();
                        }
                    } else if let Some(message) = line.strip_prefix("updates:") {
                        updates.render(message);
                    } else if let Some(request) = line.strip_prefix("calendar:") {
                        #[cfg(target_os = "macos")]
                        if let Some(stdin) = updates.input.lock().unwrap().as_mut() {
                            crate::calendar::respond(request, stdin);
                        }
                        #[cfg(not(target_os = "macos"))]
                        let _ = request;
                    } else if let Some(request) = line.strip_prefix("telegram-registration:") {
                        #[cfg(target_os = "macos")]
                        if let Some(stdin) = updates.input.lock().unwrap().as_mut() {
                            crate::telegram_keychain::respond(request, stdin);
                        }
                        #[cfg(not(target_os = "macos"))]
                        let _ = request;
                    } else if line == "busy" {
                        busy = true;
                        trace("local port in use");
                    }
                }
                updates.disconnected();
                if let Ok(status) = child.wait() {
                    trace(&format!("local service exited ({status})"));
                }
            } else if let Err(error) = spawned {
                trace(&format!(
                    "failed to launch local service ({})",
                    error.kind()
                ));
            }
            online.0.store(false, Ordering::Release);
            if !opened {
                let message = if busy {
                    format!(
                        "Local port {} or {} is in use. Waiting for the port to become available…",
                        ports.web, ports.api
                    )
                } else {
                    "Could not start the local service. Retrying…".to_string()
                };
                let _ = window.eval(format!(
                    "document.querySelector('[role=status]').textContent = '{message}'"
                ));
            }
            if start.elapsed().as_secs() > 15 {
                retry = 1;
            }
            thread::sleep(Duration::from_secs(retry));
            retry = (retry * 2).min(15);
        }
    });
    Ok(())
}
