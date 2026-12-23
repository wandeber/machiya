#![cfg_attr(windows, windows_subsystem = "windows")]

#[cfg(target_os = "macos")]
mod calendar;
#[cfg(target_os = "macos")]
mod identity_upgrade;
mod service;
mod updates;
#[cfg(target_os = "macos")]
mod telegram_keychain;
#[cfg(target_os = "macos")]
mod voice;

use service::{Online, Ports};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIconBuilder,
    webview::{DownloadEvent, NewWindowResponse},
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

static NEXT_CHAT: AtomicUsize = AtomicUsize::new(1);

const VIEWS: &[(&str, &str, &str)] = &[
    ("building", "Building", "CmdOrCtrl+1"),
    ("office", "Offices", "CmdOrCtrl+Shift+1"),
    ("conversations", "Conversations", "CmdOrCtrl+2"),
    ("activity", "Activity", "CmdOrCtrl+3"),
    ("subagents", "Subagents", "CmdOrCtrl+4"),
    ("console", "Full Console", "CmdOrCtrl+5"),
    ("flows", "Flows", "CmdOrCtrl+6"),
    ("agents", "Agents", "CmdOrCtrl+7"),
    ("usage", "Usage", "CmdOrCtrl+8"),
    ("teams", "Teams", "CmdOrCtrl+9"),
    ("calendar", "Calendar", "CmdOrCtrl+Alt+2"),
    ("telegram", "Telegram", "CmdOrCtrl+Alt+3"),
    ("mail", "Mail", "CmdOrCtrl+Alt+4"),
    ("relay", "Live updates", "CmdOrCtrl+Alt+5"),
];

fn present(app: &AppHandle) -> Option<WebviewWindow> {
    let main = app.get_webview_window("main")?;
    #[cfg(target_os = "macos")]
    let _ = app.show();
    let _ = main.unminimize();
    let _ = main.show();
    let _ = main.set_focus();
    Some(main)
}

#[cfg(target_os = "macos")]
fn voice_action(id: &str) -> bool {
    if id.starts_with("voice-") && id != "voice-status" {
        voice::action(id);
        true
    } else {
        false
    }
}

fn action(app: &AppHandle, id: &str) {
    #[cfg(target_os = "macos")]
    if voice_action(id) {
        return;
    }
    match id {
        "show" => {
            present(app);
        }
        "quit" => app.exit(0),
        "check-updates" => app.state::<updates::Updates>().request(),
        "open-release" => updates::open_release(),
        "reload" => {
            if app.state::<Online>().0.load(Ordering::Acquire) {
                if let Some(window) = app
                    .webview_windows()
                    .into_values()
                    .find(|window| window.is_focused().unwrap_or(false))
                    .or_else(|| present(app))
                {
                    let _ = window.reload();
                }
            }
        }
        id if VIEWS.iter().any(|(route, _, _)| id == *route) => {
            if let Some(main) = present(app) {
                let _ = main.eval(format!(
                    "window.dispatchEvent(new CustomEvent('agent-control:navigate', {{detail:'{id}'}}))"
                ));
            }
        }
        _ => {}
    }
}

fn install_menus(app: &AppHandle) -> tauri::Result<()> {
    let bar = Menu::default(app)?;
    let go = Submenu::new(app, "Go", true)?;
    let tray = Menu::new(app)?;
    let show = MenuItem::with_id(app, "show", "Show Machiya", true, Some("CmdOrCtrl+0"))?;
    go.append(&show)?;
    tray.append(&show)?;
    for (id, label, key) in VIEWS {
        if matches!(*id, "building" | "activity" | "flows" | "teams") {
            go.append(&PredefinedMenuItem::separator(app)?)?;
            tray.append(&PredefinedMenuItem::separator(app)?)?;
        }
        let item = MenuItem::with_id(app, *id, *label, true, Some(*key))?;
        go.append(&item)?;
        tray.append(&item)?;
    }
    go.append(&PredefinedMenuItem::separator(app)?)?;
    go.append(&MenuItem::with_id(
        app,
        "reload",
        "Reload Window",
        true,
        Some("CmdOrCtrl+R"),
    )?)?;
    bar.insert(&go, if cfg!(windows) { 2 } else { 4 })?;
    #[cfg(target_os = "macos")]
    voice::install(app, &bar, &tray)?;
    updates::install(app, &go, &tray)?;
    app.set_menu(bar)?;
    tray.append(&PredefinedMenuItem::separator(app)?)?;
    tray.append(&MenuItem::with_id(
        app,
        "quit",
        "Quit Machiya",
        true,
        None::<&str>,
    )?)?;
    let icon = TrayIconBuilder::new().tooltip("Machiya").menu(&tray);
    #[cfg(target_os = "macos")]
    let icon = icon
        .icon(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
        .icon_as_template(true);
    #[cfg(windows)]
    let icon = icon
        .icon(Image::from_bytes(include_bytes!("../icons/icon.png"))?)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|icon, event| {
            use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                present(icon.app_handle());
            }
        });
    icon.build(app)?;
    app.on_menu_event(|app, event| action(app, event.id().as_ref()));
    Ok(())
}

fn is_launcher(url: &Url) -> bool {
    let origin = if cfg!(windows) {
        ("http", "tauri.localhost")
    } else {
        ("tauri", "localhost")
    };
    (url.scheme(), url.host_str()) == (origin.0, Some(origin.1))
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(url.path(), "" | "/" | "/index.html")
}

fn open_external(url: &Url) {
    #[cfg(target_os = "macos")]
    let _ = Command::new("/usr/bin/open").arg(url.as_str()).status();
    #[cfg(windows)]
    if let Some(root) = std::env::var_os("SystemRoot") {
        let _ = Command::new(std::path::PathBuf::from(root).join("System32/rundll32.exe"))
            .args(["url.dll,FileProtocolHandler", url.as_str()])
            .status();
    }
}

fn is_chat(url: &Url, ports: Ports) -> bool {
    ports.is_console(url)
        && url
            .fragment()
            .is_some_and(|f| f.starts_with("/conversations?") && f.len() < 4096)
}

fn create_window(app: &AppHandle, ports: Ports, chat: Option<Url>) -> tauri::Result<WebviewWindow> {
    let detached = chat.is_some();
    let (label, url, kind) = match chat {
        Some(url) => (
            format!("chat-{}", NEXT_CHAT.fetch_add(1, Ordering::Relaxed)),
            WebviewUrl::External(url),
            "chat",
        ),
        None => ("main".into(), WebviewUrl::App("index.html".into()), "main"),
    };
    let handle = app.clone();
    let guard = app.clone();
    // Detached chats keep their system title bar and receive no IPC capabilities.
    let builder = WebviewWindowBuilder::new(app, label, url)
        .initialization_script(format!(
            "Object.defineProperties(window, {{ __AGENT_CONTROL_DESKTOP__: {{ value: '{kind}' }}, __AGENT_CONTROL_PLATFORM__: {{ value: '{}' }}, __AGENT_CONTROL_VERSION__: {{ value: '{}' }} }});",
            std::env::consts::OS,
            env!("CARGO_PKG_VERSION")
        ))
        .disable_drag_drop_handler()
        // WKWebView cancels HTML downloads without a delegate. Only allow
        // blobs created by this console, in the system downloads folder.
        .on_download(move |webview, event| match event {
            DownloadEvent::Requested { url, destination } => {
                url.scheme() == "blob"
                    && url.origin() == ports.url().origin()
                    && webview.state::<Online>().0.load(Ordering::Acquire)
                    && webview
                        .path()
                        .download_dir()
                        .is_ok_and(|dir| destination.parent() == Some(dir.as_path()))
            }
            _ => true,
        })
        .on_navigation(move |url| {
            (!detached && is_launcher(url))
                || (guard.state::<Online>().0.load(Ordering::Acquire) && ports.is_console(url))
        })
        .on_new_window(move |url, _| {
            if !detached
                && is_chat(&url, ports)
                && handle.state::<Online>().0.load(Ordering::Acquire)
            {
                let app = handle.clone();
                let _ = handle.run_on_main_thread(move || {
                    if create_window(&app, ports, Some(url)).is_err() {
                        eprintln!("Could not open a conversation window.");
                    }
                });
            } else if matches!(url.scheme(), "http" | "https")
                && !ports.is_console(&url)
                && url.username().is_empty()
                && url.password().is_none()
            {
                // Markdown and pricing links open in the system browser, never in the app.
                std::thread::spawn(move || open_external(&url));
            }
            NewWindowResponse::Deny
        });
    if detached {
        builder
            .title("Conversation — Machiya")
            .inner_size(900., 770.)
            .min_inner_size(520., 480.)
            .build()
    } else {
        #[cfg(target_os = "macos")]
        let builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
        builder
            .title("Machiya")
            .inner_size(1360., 870.)
            .min_inner_size(900., 600.)
            .center()
            .build()
    }
}

#[cfg(target_os = "macos")]
fn sync_titlebar(window: &tauri::Window) -> tauri::Result<()> {
    use objc2_app_kit::{
        NSToolbar, NSToolbarDisplayMode, NSWindow, NSWindowStyleMask, NSWindowToolbarStyle,
    };

    let main = objc2::MainThreadMarker::new().expect("Window events run on the main thread");
    // SAFETY: Tauri owns this live NSWindow during setup and resize events.
    let native = unsafe { &*window.ns_window()?.cast::<NSWindow>() };
    // The toolbar centers the traffic lights in the 52 pt web header. In full
    // screen AppKit can draw it separately, obscuring the web controls.
    if native.styleMask().contains(NSWindowStyleMask::FullScreen) {
        if native.toolbar().is_some() {
            native.setToolbar(None);
        }
    } else if native.toolbar().is_none() {
        let toolbar = NSToolbar::new(main);
        toolbar.setDisplayMode(NSToolbarDisplayMode::IconOnly);
        native.setToolbarStyle(NSWindowToolbarStyle::Unified);
        native.setToolbar(Some(&toolbar));
    }
    Ok(())
}

fn main() {
    #[cfg(target_os = "macos")]
    if std::env::var_os("MACHIYA_VOICE_HELPER").is_some() {
        voice::helper_main();
    }
    let context = tauri::generate_context!();
    // Only the packaged app that completed preflight can migrate integrations.
    // A development binary must never adopt an inherited bundle identity.
    std::env::remove_var("MACHIYA_DESKTOP_BUNDLE_ID");
    std::env::remove_var("AGENT_CONTROL_DESKTOP_BUNDLE_ID");
    #[cfg(target_os = "macos")]
    match identity_upgrade::prepare(&context.config().identifier) {
        Ok(true) => std::env::set_var("MACHIYA_DESKTOP_BUNDLE_ID", &context.config().identifier),
        Ok(false) => {}
        Err(error) => {
            identity_upgrade::show_error(&error);
            std::process::exit(1);
        }
    }
    service::trace("initializing Tauri");
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        // A second launch restores the hidden workspace without starting another service.
        present(app);
    }));
    let app = builder
        .manage(Online(AtomicBool::new(false)))
        .setup(|app| {
            service::trace("initializing workspace");
            let ports = Ports::from_env()?;
            // Only the main workspace at this instance's guarded console URL
            // needs the two gestures implemented by data-tauri-drag-region.
            #[cfg(target_os = "macos")]
            app.add_capability(
                tauri::ipc::CapabilityBuilder::new("workspace-titlebar")
                    .window("main")
                    .local(false)
                    .remote(format!("http://localhost:{}/", ports.web))
                    .permission("core:window:allow-start-dragging")
                    .permission("core:window:allow-internal-toggle-maximize"),
            )?;
            install_menus(app.handle())?;
            service::trace("opening workspace webview");
            let window = create_window(app.handle(), ports, None)?;
            service::trace("workspace webview ready");
            #[cfg(target_os = "macos")]
            sync_titlebar(&window.as_ref().window())?;
            service::supervise(window, ports)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(target_os = "macos")]
            if window.label() == "main" && matches!(event, WindowEvent::Resized(_)) {
                if let Err(error) = sync_titlebar(window) {
                    eprintln!("Could not update the workspace toolbar: {error}");
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
        .build(context)
        .expect("Machiya could not start");
    app.run(|_handle, _event| {
        #[cfg(target_os = "macos")]
        if matches!(_event, tauri::RunEvent::Exit) {
            voice::shutdown();
        }
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { .. } = _event {
            present(_handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_native_launch_page_can_load_before_the_service_is_ready() {
        let origin = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        assert!(is_launcher(
            &format!("{origin}/index.html").parse().unwrap()
        ));
        for suffix in [".example/", ":3776/", "/other"] {
            assert!(!is_launcher(&format!("{origin}{suffix}").parse().unwrap()));
        }
    }

    #[test]
    fn only_a_conversation_on_the_bound_console_can_be_detached() {
        let ports = Ports {
            web: 3776,
            api: 3777,
        };
        let request = "http://localhost:3776/?apiPort=3777#/conversations?id=abc";
        assert!(is_chat(&request.parse().unwrap(), ports));
        assert!(ports.is_console(
            &"http://localhost:3776/?apiPort=3777&run_id=1&run_id=2&flow_id=demo#/flows"
                .parse()
                .unwrap()
        ));
        for other in [
            request.replace("localhost", "localhost.example"),
            request.replace("3777", "3767"),
            request.replace("3777", "3777&apiPort=3767"),
            request.replace("3777", "3777&apiBase=https://example.com"),
            request.replace("3777", "3777&wsUrl=wss://example.com"),
            request.replace("3776", "3766"),
            request.replace("conversations", "office"),
            request.replace("/?", "/other?"),
            request.replace("localhost", "other@localhost"),
        ] {
            assert!(!is_chat(&other.parse().unwrap(), ports));
        }
    }
}
