import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { "windows-runtime": { type: "string" } } });
// A cross build needs target binaries supplied together. Never package host binaries as Windows files.
const cross = values["windows-runtime"] && resolve(values["windows-runtime"]);
const windows = process.platform === "win32" || !!cross;
if (!windows && process.platform !== "darwin") throw new Error("Build Machiya Desktop on macOS or Windows.");
const root = resolve(import.meta.dirname, "../..");
const target = join(root, "desktop/src-tauri/staged");
const service = join(target, "service");
const pkg = "mcp/agent-control";
const dest = join(service, pkg);
const host = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (\S+)/m)?.[1];
const triple = cross ? "x86_64-pc-windows-gnu" : host;
const expected = windows ? "x86_64-pc-windows-msvc" : ({ arm64: "aarch64", x64: "x86_64" })[process.arch] + "-apple-darwin";
if (!cross && (host !== expected || (windows && process.arch !== "x64"))) {
  throw new Error("Use matching native Node and Rust toolchains (x64 MSVC on Windows).");
}

rmSync(target, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
copyFileSync(cross ? join(cross, "node.exe") : process.execPath, join(target, "node-" + triple + (windows ? ".exe" : "")));
function copy(source, output = source) {
  cpSync(join(root, source), join(service, output), { recursive: true });
}

// Only ship redistributable resources. Never copy a checkout, controller home or pnpm store.
const inputs = execFileSync("git", ["ls-files", "-z", "--", "agents", "flows", "skills/agent-office", pkg + "/vendor",
  pkg + "/assets"], { cwd: root, encoding: "utf8" });
for (const name of inputs.split("\0").filter(Boolean)) copy(name);
const worker = windows ? "dictation-windows.py" : "dictation.py";
copy(join(pkg, "runtime", worker));
copy(join(pkg, "runtime", worker + ".lock"));
for (const file of ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) copy(join(pkg, file));
copy(pkg + "/dist");
copy("relay/worker.mjs");
copy("relay/wrangler.jsonc");
copy("web/out", "web-runtime");
copy("desktop/scripts/service.mjs", "service.mjs");
copy("desktop/scripts/updates.mjs", "updates.mjs");
copy("desktop/scripts/identity-upgrade.mjs", "identity-upgrade.mjs");
copy("desktop/scripts/prepare-data-upgrade.mjs", "prepare-data-upgrade.mjs");
copy("desktop/scripts/migrate-macos-profile.mjs", "migrate-macos-profile.mjs");
copy("desktop/scripts/desktop-identity.mjs", "desktop-identity.mjs");
copy("scripts/migrate-codex-identity.mjs");
copy("scripts/migrate-opencode-identity.mjs");
copy(join(pkg, "runtime/bootstrap.mjs"));
copy(join(pkg, "runtime/state-backup.mjs"));
copy(join(pkg, "runtime/physical-home-migration.mjs"));
copy("LICENSE");
const nodeLicense = cross ? join(cross, "LICENSE-node") : resolve(dirname(process.execPath), windows ? "LICENSE" : "../LICENSE");
if (existsSync(nodeLicense)) copyFileSync(nodeLicense, join(service, "LICENSE-node"));

const install = ["install", "--prod", "--frozen-lockfile", "--ignore-scripts", "--node-linker=hoisted"];
if (cross) install.push("--os", "win32", "--cpu", "x64");
// Windows cannot execute a pnpm.cmd shim directly with execFile.
const pnpm = process.env.npm_execpath;
const useNode = pnpm && /\.[cm]?js$/i.test(pnpm);
if (useNode) install.unshift(pnpm);
execFileSync(useNode ? process.execPath : pnpm || "pnpm", install, {
  cwd: dest, stdio: "inherit", env: { ...process.env, CI: "true" }
});
const dependencies = join(dest, "node_modules");
for (const name of [".bin", ".modules.yaml", ".pnpm-workspace-state-v1.json", ".package-map.json", ".pnpm"]) {
  rmSync(join(dependencies, name), { recursive: true, force: true });
}

// Use the same SQLite ABI as the exact Node binary above. No installs on first launch.
const binding = "node_modules/better-sqlite3/build/Release/better_sqlite3.node";
mkdirSync(dirname(join(dest, binding)), { recursive: true });
if (cross) {
  copyFileSync(join(cross, "better_sqlite3.node"), join(dest, binding));
} else {
  copy(join(pkg, binding));
  const require = createRequire(join(dest, "package.json"));
  const Database = require("better-sqlite3");
  const probe = new Database(":memory:");
  probe.prepare("SELECT 1").get();
  probe.close();
}

// The development launcher bootstraps modules inside the package. The app bundle is immutable.
for (const name of ["machiya", "agentctl"]) {
  const launcher = join(dest, `bin/${name}${windows ? ".cmd" : ""}`);
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, windows
    ? '@echo off\r\n"%~dp0..\\..\\..\\..\\node.exe" "%~dp0..\\dist\\cli.js" %*\r\n'
    : '#!/bin/sh\nexec node "$(dirname "$0")/../dist/cli.js" "$@"\n', { mode: 0o755 });
}
