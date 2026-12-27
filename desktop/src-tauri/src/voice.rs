use std::ffi::CStr;
use std::os::raw::{c_char, c_int};
use std::thread;
use std::time::Duration;

use tauri::menu::{Menu, MenuItem, Submenu};
use tauri::{AppHandle, Runtime};

const VIRTUAL_INPUT_ENABLED: bool = false;

unsafe extern "C" {
    fn mi_voice_select_input();
    fn mi_voice_select_output();
    fn mi_voice_start_physical();
    fn mi_voice_start_and_resume();
    fn mi_voice_resume_if_enabled();
    fn mi_voice_start_virtual();
    fn mi_voice_stop();
    fn mi_voice_mute();
    fn mi_voice_unmute();
    fn mi_voice_shutdown();
    fn mi_voice_show_diagnostics();
    fn mi_voice_status() -> *mut c_char;
    fn mi_voice_free(value: *mut c_char);
}

fn take_string(value: *mut c_char) -> String {
    if value.is_null() {
        return String::new();
    }
    // SAFETY: the macOS bridge returns a malloc-allocated string for this call.
    let text = unsafe { CStr::from_ptr(value) }
        .to_string_lossy()
        .into_owned();
    unsafe { mi_voice_free(value) };
    text
}

pub fn status() -> String {
    // SAFETY: the bridge returns a newly allocated NUL-terminated string.
    let base = take_string(unsafe { mi_voice_status() });
    if base.is_empty() {
        "Voice Input: stopped · mute state unconfirmed".to_string()
    } else {
        format!("Voice Input: {base}")
    }
}

pub fn install<R: Runtime>(
    app: &AppHandle<R>,
    bar: &tauri::menu::Menu<R>,
    tray: &Menu<R>,
) -> tauri::Result<()> {
    // Only the installed profile can opt in to resuming the selected microphone.
    let installed = std::env::var_os("MACHIYA_DESKTOP_BUNDLE_ID").is_some()
        && std::env::var_os("AGENT_CONTROL_HOME").is_none()
        && std::env::var_os("AGENT_CONTROL_DB").is_none();
    if installed {
        unsafe { mi_voice_resume_if_enabled() };
    }
    let status_item = MenuItem::with_id(app, "voice-status", status(), false, None::<&str>)?;
    let choose_input = MenuItem::with_id(
        app,
        "voice-choose-input",
        "Choose Bluetooth Microphone…",
        true,
        None::<&str>,
    )?;
    let start_physical = MenuItem::with_id(
        app,
        "voice-start-physical",
        "Start AirPods Mute for all apps using that mic",
        true,
        None::<&str>,
    )?;
    let start_and_resume = MenuItem::with_id(
        app,
        "voice-start-and-resume",
        "Start AirPods Mute and Resume on Launch",
        installed,
        None::<&str>,
    )?;
    let stop = MenuItem::with_id(app, "voice-stop", "Stop Voice Input", true, None::<&str>)?;
    let mute = MenuItem::with_id(app, "voice-mute", "Mute Input", true, None::<&str>)?;
    let unmute = MenuItem::with_id(app, "voice-unmute", "Unmute Input", true, None::<&str>)?;
    let diagnostics =
        MenuItem::with_id(app, "voice-diagnostics", "Diagnostics…", true, None::<&str>)?;
    let control_separator = tauri::menu::PredefinedMenuItem::separator(app)?;
    let submenu = Submenu::with_items(
        app,
        "Voice Input",
        true,
        &[
            &status_item,
            &choose_input,
            &start_physical,
            &start_and_resume,
            &control_separator,
            &stop,
            &mute,
            &unmute,
            &diagnostics,
        ],
    )?;
    bar.append(&submenu)?;
    tray.append(&tauri::menu::PredefinedMenuItem::separator(app)?)?;
    tray.append(&status_item)?;
    tray.append(&choose_input)?;
    tray.append(&start_physical)?;
    tray.append(&start_and_resume)?;
    tray.append(&tauri::menu::PredefinedMenuItem::separator(app)?)?;
    tray.append(&stop)?;
    tray.append(&mute)?;
    tray.append(&unmute)?;
    tray.append(&diagnostics)?;

    let handle = app.clone();
    let refresh_item = status_item.clone();
    thread::spawn(move || loop {
        let next = status();
        let item = refresh_item.clone();
        let _ = handle.run_on_main_thread(move || {
            let _ = item.set_text(&next);
        });
        thread::sleep(Duration::from_millis(500));
    });
    Ok(())
}

pub fn action(id: &str) {
    match id {
        "voice-choose-input" => unsafe { mi_voice_select_input() },
        "voice-choose-output" if VIRTUAL_INPUT_ENABLED => unsafe { mi_voice_select_output() },
        "voice-start-physical" => unsafe { mi_voice_start_physical() },
        "voice-start-and-resume" => unsafe { mi_voice_start_and_resume() },
        "voice-start-virtual" | "voice-start" if VIRTUAL_INPUT_ENABLED => unsafe {
            mi_voice_start_virtual()
        },
        "voice-stop" => unsafe { mi_voice_stop() },
        "voice-mute" => unsafe { mi_voice_mute() },
        "voice-unmute" => unsafe { mi_voice_unmute() },
        "voice-diagnostics" => unsafe { mi_voice_show_diagnostics() },
        _ => {}
    }
}

pub fn shutdown() {
    unsafe { mi_voice_shutdown() }
}

pub fn helper_main() -> ! {
    // SAFETY: called only after checking the private helper environment marker.
    let code = unsafe { mi_voice_helper_main() };
    std::process::exit(code)
}

unsafe extern "C" {
    fn mi_voice_helper_main() -> c_int;
}
