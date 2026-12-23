fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        let sdk = std::process::Command::new("xcrun")
            .args(["--sdk", "macosx", "--show-sdk-path"])
            .output()
            .expect("xcrun must be available to select the macOS SDK");
        assert!(sdk.status.success(), "xcrun could not locate the macOS SDK");
        let sdk = String::from_utf8(sdk.stdout)
            .expect("the macOS SDK path must be UTF-8")
            .trim()
            .to_string();
        let core_audio = std::path::Path::new(&sdk)
            .join("System/Library/Frameworks/CoreAudio.framework/Headers/AudioHardwareTapping.h");
        let av_audio = std::path::Path::new(&sdk)
            .join("System/Library/Frameworks/AVFAudio.framework/Headers/AVAudioApplication.h");
        assert!(
            core_audio.is_file() && av_audio.is_file(),
            "Voice Input requires a macOS SDK with public process-tap and AVAudioApplication headers ({sdk})"
        );
        println!("cargo:rerun-if-changed=src/calendar.m");
        println!("cargo:rerun-if-changed=src/telegram-keychain.m");
        println!("cargo:rerun-if-changed=src/voice-input.m");
        println!("cargo:rerun-if-changed=src/voice_gate.c");
        println!("cargo:rerun-if-changed=src/voice_gate.h");
        cc::Build::new()
            .file("src/calendar.m")
            .file("src/telegram-keychain.m")
            .file("src/voice-input.m")
            .file("src/voice_gate.c")
            .flag("-isysroot")
            .flag(&sdk)
            .flag("-fobjc-arc")
            .flag("-fblocks")
            .flag("-mmacosx-version-min=14.0")
            .compile("desktop_calendar");
        for framework in [
            "AppKit",
            "AudioToolbox",
            "AVFoundation",
            "AVFAudio",
            "CoreAudio",
            "EventKit",
            "Foundation",
            "LocalAuthentication",
            "Security",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    tauri_build::build()
}
