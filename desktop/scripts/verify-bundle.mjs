import { execFileSync } from "node:child_process";
import { createReadStream, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { macBundleIdentifier, selectDesktopIdentity } from "./desktop-identity.mjs";
import { signMacApp } from "./sign-macos.mjs";

const profile = process.argv[2];
if (!["debug", "release"].includes(profile)) throw new Error("Missing desktop build profile.");
const root = resolve(import.meta.dirname, "../src-tauri");
const target = resolve(process.env.CARGO_TARGET_DIR || join(root, "target"));
const windows = process.platform === "win32";
const output = join(target, profile);
const app = join(output, "bundle/macos/Machiya.app");
// NSIS doesn't leave an unpacked installation in target/release. Check the
// staged pair locally, then repeat against the actual installation in CI.
const installation = process.argv[3];
const node = windows
  ? installation ? join(installation, "node.exe") : join(root, "staged/node-x86_64-pc-windows-msvc.exe")
  : join(app, "Contents/MacOS/node");
const resources = windows
  ? installation ? join(installation, "control") : join(root, "staged/service")
  : join(app, "Contents/Resources/control");
const service = join(resources, "mcp/agent-control");
const run = (binary, args) => execFileSync(binary, args, { stdio: "inherit", cwd: service });
async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
if (await digest(node) !== await digest(process.execPath)) throw new Error("Bundled Node differs from the build runtime.");
if (windows) {
  const installers = readdirSync(join(output, "bundle/nsis")).filter(file => file.endsWith("-setup.exe"));
  if (installers.length !== 1) throw new Error("Expected one NSIS installer.");
} else {
  const expected = selectDesktopIdentity({ platform: process.platform, requested: process.env.MACHIYA_BUNDLE_ID });
  if (macBundleIdentifier(app) !== expected) throw new Error("The packaged app has the wrong Machiya bundle identity.");
  signMacApp(app);
}
for (const file of ["updates.mjs", "identity-upgrade.mjs", "prepare-data-upgrade.mjs", "migrate-macos-profile.mjs",
  "scripts/migrate-codex-identity.mjs", "scripts/migrate-opencode-identity.mjs"]) {
  run(node, ["--check", join(resources, file)]);
}
run(node, ["-e", 'new (require("better-sqlite3"))(":memory:").prepare("SELECT 1").get()']);
