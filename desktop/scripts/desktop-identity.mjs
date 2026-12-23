import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const LEGACY_BUNDLE_ID = "com.wandeber.agent-control";
export const MACHIYA_BUNDLE_ID = "com.wandeber.machiya";

export function installedMacApp(env = process.env) {
  return env.MACHIYA_MACOS_INSTALLED_APP?.trim() || env.AGENT_CONTROL_MACOS_INSTALLED_APP?.trim() ||
    [join(homedir(), "Applications"), "/Applications"]
      .flatMap(directory => ["Machiya.app", "Agent Control.app"].map(name => join(directory, name)))
      .find(path => existsSync(path));
}

export function macBundleIdentifier(app) {
  return execFileSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Contents/Info.plist")], { encoding: "utf8" }).trim();
}

export function selectDesktopIdentity({ requested, platform }) {
  if (requested === "legacy") return LEGACY_BUNDLE_ID;
  if (requested === "canonical") return MACHIYA_BUNDLE_ID;
  if (requested) throw new Error("MACHIYA_BUNDLE_ID must be legacy or canonical.");
  // The macOS first-launch migration prepares the old WebKit profile before
  // the new identity creates a window. Windows still needs a verified NSIS upgrade.
  if (platform === "win32") return LEGACY_BUNDLE_ID;
  return MACHIYA_BUNDLE_ID;
}
