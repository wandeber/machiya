import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installedMacApp, macBundleIdentifier, LEGACY_BUNDLE_ID, MACHIYA_BUNDLE_ID } from "./desktop-identity.mjs";

const root = resolve(import.meta.dirname, "../src-tauri");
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
    throw new Error("Cannot select the installed app's signing identity. Set MACHIYA_MACOS_SIGNING_IDENTITY to a valid certificate for the same signing requirement.");
  }
  return candidates[0][1];
}

export function signMacApp(app) {
  if (process.platform !== "darwin") throw new Error("macOS code signing requires macOS.");
  const bundleId = macBundleIdentifier(app);
  if (![LEGACY_BUNDLE_ID, MACHIYA_BUNDLE_ID].includes(bundleId)) throw new Error("Expected a Machiya app bundle.");

  // Check the previous product name too on the first upgrade to Machiya.
  const installed = installedMacApp();
  let previous, migrating = false;
  if (installed && existsSync(installed)) {
    if (realpathSync(app) === realpathSync(installed)) throw new Error("Sign a staged copy of Machiya before replacing the installed app.");
    run(["--verify", "--strict", installed]);
    const current = signature(installed);
    if (![LEGACY_BUNDLE_ID, MACHIYA_BUNDLE_ID].includes(current.identifier)) throw new Error("The comparison app is not Machiya.");
    migrating = current.identifier !== bundleId;
    if (migrating && !(current.identifier === LEGACY_BUNDLE_ID && bundleId === MACHIYA_BUNDLE_ID)) {
      throw new Error("Only the supported Agent Control to Machiya bundle identity migration is allowed.");
    }
    if (current.authority) {
      if (!current.requirement) throw new Error("The installed app has no designated code requirement.");
      previous = current;
    }
  }

  const configured = process.env.MACHIYA_MACOS_SIGNING_IDENTITY?.trim() || process.env.AGENT_CONTROL_MACOS_SIGNING_IDENTITY?.trim();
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
    if (migrating) {
      // The new identifier necessarily changes the designated requirement.
      // Keep the same signing team; OS permissions still need reauthorization.
      if (!previous.team || next.team !== previous.team) throw new Error("The Machiya migration must keep the previous signing team.");
    } else {
      run(["--verify", "--strict", "-R", "=" + previous.requirement, app]);
      run(["--verify", "--strict", "-R", "=" + next.requirement, installed]);
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (!process.argv[2]) throw new Error("Provide the staged Machiya.app path.");
  signMacApp(resolve(process.argv[2]));
}
