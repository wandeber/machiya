import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LEGACY_BUNDLE_ID, MACHIYA_BUNDLE_ID } from "./desktop-identity.mjs";

const markerName = ".machiya-profile-migration-v1";
const markerContents = `${LEGACY_BUNDLE_ID} -> ${MACHIYA_BUNDLE_ID}\n`;

function fingerprints(root) {
  const entries = [];
  function visit(path, name) {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error("An unexpected symlink in the WebKit profile requires review.");
    if (stat.isDirectory()) {
      entries.push([name, "directory", stat.mode & 0o777]);
      for (const child of readdirSync(path).sort()) visit(join(path, child), `${name}/${child}`);
    } else if (stat.isFile()) {
      entries.push([name, stat.size, stat.mode & 0o777, createHash("sha256").update(readFileSync(path)).digest("hex")]);
    } else throw new Error("An unexpected WebKit profile file type requires review.");
  }
  visit(root, "");
  return JSON.stringify(entries);
}

function verifiedMarker(root) {
  const marker = join(root, markerName);
  const stat = lstatSync(marker, { throwIfNoEntry: false });
  return stat?.isFile() && readFileSync(marker, "utf8") === markerContents;
}

function markVerified(root) {
  writeFileSync(join(root, markerName), markerContents, { flag: "wx", mode: 0o600, flush: true });
}

// A packaged smoke test can initialize WebKit under the real bundle ID even
// with an isolated HOME. Recognize only paired, first-party localhost origins
// in WebKit's binary origin format. Unknown encodings always require review.
function localPort(path) {
  const bytes = readFileSync(path);
  const header = Buffer.from("04000000016874747009000000016c6f63616c686f737401", "hex");
  if (bytes.length !== 52 || !bytes.subarray(0, 24).equals(header) ||
      !bytes.subarray(0, 26).equals(bytes.subarray(26))) return undefined;
  return bytes.readUInt16LE(24);
}

function onlyTemporaryOrigins(source, original, destination, files, port) {
  if (port !== 3776) return false;
  const origin = /^\/WebsiteData\/Default\/([^/]+)\/\1\/origin$/;
  const entries = JSON.parse(files).filter(([, kind]) => kind !== "directory").map(([name]) => name);
  const origins = entries.filter(name => origin.test(name));
  if (!origins.length || !origins.every(name => localPort(join(destination, name)) >= 49152)) return false;
  for (const name of entries) {
    if (origin.test(name) || /^\/WebsiteData\/(Default\/salt|MediaKeys\/v1\/salt|EnhancedSecurity\/EnhancedSecuritySites\.db(-wal|-shm)?|ResourceLoadStatistics\/(pcm|observations)\.db(-wal|-shm)?)$/.test(name)) continue;
    const base = name.replace(/LocalStorage\/localstorage\.sqlite3(-shm|-wal)?$/, "origin");
    if (!origins.includes(base)) return false;
  }
  return JSON.parse(original).some(([name, kind]) =>
    kind !== "directory" && origin.test(name) && localPort(join(source, name)) === port);
}

/** Publish a verified second profile. Retain the old profile for rollback. */
export function copyWebKitProfile(source, destination, assertIdle, port = 3776) {
  const oldProfile = lstatSync(source, { throwIfNoEntry: false });
  if (!oldProfile) return "absent";
  if (!oldProfile.isDirectory()) throw new Error("The legacy WebKit profile is not a physical directory; review before migrating.");
  const newProfile = lstatSync(destination, { throwIfNoEntry: false });
  if (newProfile && !newProfile.isDirectory()) throw new Error("The new WebKit profile is not a physical directory; review before migrating.");
  assertIdle();
  if (newProfile && verifiedMarker(destination)) return "already-prepared";
  const original = fingerprints(source);
  const existing = newProfile && fingerprints(destination);
  if (existing === original) {
    assertIdle();
    markVerified(destination);
    return "prepared";
  }
  if (existing && !onlyTemporaryOrigins(source, original, destination, existing, port)) {
    throw new Error("The new WebKit profile already exists with different contents; preserve both profiles and review before retrying.");
  }
  const stage = destination + ".stage-" + randomUUID();
  const archive = destination + ".before-migration-" + randomUUID();
  try {
    cpSync(source, stage, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
    if (fingerprints(stage) !== original) throw new Error("WebKit profile verification failed.");
    markVerified(stage);
    assertIdle();
    if (fingerprints(source) !== original) throw new Error("The source WebKit profile changed during migration.");
    if (existing) {
      if (fingerprints(destination) !== existing) throw new Error("The new WebKit profile changed during migration.");
      renameSync(destination, archive);
    }
    try {
      if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error("The new WebKit profile appeared during the migration; review before retrying.");
      renameSync(stage, destination);
    } catch (error) {
      if (existing && !lstatSync(destination, { throwIfNoEntry: false })) renameSync(archive, destination);
      throw error;
    }
    return "prepared";
  } finally { if (existsSync(stage)) rmSync(stage, { recursive: true }); }
}

function appRunning(ignorePid = 0) {
  const result = spawnSync("/usr/bin/pgrep", ["-f", "\\.app/Contents/MacOS/(machiya-desktop|agent-control-desktop)([[:space:]]|$)"], { encoding: "utf8" });
  if (result.status !== 0 && result.status !== 1) throw new Error("Could not check the existing application process.");
  if (result.status === 1) return false;
  const pids = result.stdout.trim().split(/\s+/).map(Number);
  if (pids.some(pid => !Number.isSafeInteger(pid) || pid < 1)) throw new Error("Could not check the existing application process.");
  return pids.some(pid => pid !== ignorePid);
}

function run() {
  if (process.platform !== "darwin") throw new Error("WebKit profile migration is a macOS operation.");
  const source = join(homedir(), "Library", "WebKit", LEGACY_BUNDLE_ID);
  const destination = join(homedir(), "Library", "WebKit", MACHIYA_BUNDLE_ID);
  const action = process.argv[2] ?? "plan";
  if (action === "plan") console.log(JSON.stringify({ source, destination, sourceExists: existsSync(source), destinationExists: existsSync(destination), appRunning: appRunning() }));
  else if (action === "prepare" || action === "first-launch") {
    // On first launch the native app is deliberately waiting for this subprocess
    // before creating its webview. Other instances must still be closed.
    const ignorePid = action === "first-launch" ? process.ppid : 0;
    const idle = () => {
      if (appRunning(ignorePid)) throw new Error("Quit the other Machiya or Agent Control application, then reopen Machiya to migrate its workspace.");
      // Check open profile descriptors, including WebKit helpers that may
      // survive the app process for a short time after it quits.
      for (const directory of [source, destination].filter(existsSync)) {
        const result = spawnSync("/usr/sbin/lsof", ["-nP", "+D", directory], { encoding: "utf8", timeout: 20_000 });
        if (result.error || result.status !== 1 || result.stdout || result.stderr) throw new Error("A WebKit profile may still be in use. Quit Machiya, wait until it closes, and reopen it.");
      }
    };
    console.log(JSON.stringify({ status: copyWebKitProfile(source, destination, idle, Number(process.env.MACHIYA_DESKTOP_PORT ?? process.env.AGENT_CONTROL_DESKTOP_PORT ?? 3776)), source, destination }));
  } else throw new Error("Use migrate-macos-profile.mjs plan, prepare or first-launch.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try { run(); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
