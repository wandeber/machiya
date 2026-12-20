import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(import.meta.dirname, "../src-tauri");
const { identifier } = JSON.parse(readFileSync(join(root, "tauri.conf.json"), "utf8"));
const codesign = "/usr/bin/codesign";
const run = args => execFileSync(codesign, args, { stdio: "inherit" });

function signature(app) {
  const result = spawnSync(codesign, ["--display", "--verbose=4", "-r-", app], { encoding: "utf8" });
  if (result.status !== 0) throw new Error("Could not inspect the macOS app signature.");
  const output = result.stdout + result.stderr;
  const team = /^TeamIdentifier=(\S+)$/m.exec(output)?.[1];
  return {
    identifier: /^Identifier=(.+)$/m.exec(output)?.[1],
    team,
    authority: /^Authority=(.+)$/m.exec(output)?.[1],
    requirement: /^designated => (.+)$/m.exec(output)?.[1]
  };
}

function inheritedIdentity(previous) {
  const listing = execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  const valid = [...listing.matchAll(/^\s*\d+\) ([A-Fa-f0-9]{40}) "([^"\r\n]+)"\s*$/gm)];
  const exact = valid.filter(([, , label]) => label === previous.authority);
  const compatible = valid.filter(([, , label]) =>
    label.startsWith("Developer ID Application: ") && label.endsWith(` (${previous.team})`));
  const candidates = exact.length ? exact : previous.authority.startsWith("Developer ID Application: ") ? compatible : [];
  if (candidates.length !== 1) {
    throw new Error("Cannot select the installed app's signing identity. Set AGENT_CONTROL_MACOS_SIGNING_IDENTITY to a valid certificate for the same signing requirement.");
  }
  return candidates[0][1];
}

export function signMacApp(app) {
  if (process.platform !== "darwin") throw new Error("macOS code signing requires macOS.");
  const bundleId = execFileSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Contents/Info.plist")], { encoding: "utf8" }).trim();
  if (bundleId !== identifier) throw new Error("Expected a Machiya app bundle.");

  // Check the previous product name too on the first upgrade to Machiya.
  const installed = process.env.AGENT_CONTROL_MACOS_INSTALLED_APP?.trim() ||
    [join(homedir(), "Applications"), "/Applications"]
      .flatMap(directory => ["Machiya.app", "Agent Control.app"].map(name => join(directory, name)))
      .find(path => existsSync(path));
  let previous;
  if (installed && existsSync(installed)) {
    if (realpathSync(app) === realpathSync(installed)) throw new Error("Sign a staged copy of Machiya before replacing the installed app.");
    run(["--verify", "--strict", installed]);
    const current = signature(installed);
    if (current.identifier !== identifier) throw new Error("The comparison app is not Machiya.");
    if (current.authority) {
      if (!current.requirement) throw new Error("The installed app has no designated code requirement.");
      previous = current;
    }
  }

  const configured = process.env.AGENT_CONTROL_MACOS_SIGNING_IDENTITY?.trim();
  if (previous && configured === "-") throw new Error("An ad hoc signature would break the installed app's signing identity.");
  const identity = configured || (previous ? inheritedIdentity(previous) : "-");
  // Sign only the outer bundle. Keep the bundled Node runtime's own signature.
  run(["--force", "--sign", identity, "--options", "runtime",
    "--entitlements", join(root, "Entitlements.plist"), app]);
  run(["--verify", "--deep", "--strict", app]);
  if (previous) {
    // Let macOS check both requirements so updates and rollbacks keep the same access.
    const next = signature(app);
    if (!next.authority || !next.requirement) throw new Error("Expected a certificate-signed Machiya update.");
    run(["--verify", "--strict", "-R", "=" + previous.requirement, app]);
    run(["--verify", "--strict", "-R", "=" + next.requirement, installed]);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (!process.argv[2]) throw new Error("Provide the staged Machiya.app path.");
  signMacApp(resolve(process.argv[2]));
}
