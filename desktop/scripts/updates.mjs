import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";

const latest = "https://api.github.com/repos/wandeber/machiya/releases/latest";
const week = 7 * 24 * 60 * 60 * 1000;

function versionParts(version) {
  if (typeof version !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) return;
  const parts = version.split(".").map(Number);
  if (parts.every(Number.isSafeInteger)) return parts;
}

export function newerVersion(candidate, current) {
  const next = versionParts(candidate), installed = versionParts(current);
  if (!next || !installed) return false;
  const index = next.findIndex((part, i) => part !== installed[i]);
  return index >= 0 && next[index] > installed[index];
}

async function githubVersion(request) {
  const response = await request(latest, {
    headers: { Accept: "application/vnd.github+json", "User-Agent": "Machiya-Desktop" },
    signal: AbortSignal.timeout(10_000), redirect: "error", credentials: "omit"
  });
  if (!response.ok) throw new Error("Release lookup failed");
  const release = await response.json();
  const version = /^version-(.+)$/.exec(release?.tag_name)?.[1];
  if (release?.draft !== false || release.prerelease !== false || typeof release.published_at !== "string" ||
      !Number.isFinite(Date.parse(release.published_at)) || !versionParts(version)) {
    throw new Error("Unexpected release metadata");
  }
  return version;
}

// One checker per desktop service. Persist the attempt even when offline and
// keep the last confirmed version visible across restarts and transient errors.
export function createUpdateChecker({ current, cache, report, request = fetch, now = Date.now }) {
  let checkedAt, version, pending;
  try {
    const saved = JSON.parse(readFileSync(cache, "utf8"));
    if (versionParts(saved.version)) version = saved.version;
    if (Number.isSafeInteger(saved.checkedAt) && saved.checkedAt > 0) checkedAt = saved.checkedAt;
  } catch { /* First launch or invalid cache. */ }

  function save() {
    const stage = cache + "." + randomUUID();
    try {
      writeFileSync(stage, JSON.stringify({ checkedAt, version }), { flag: "wx", mode: 0o600 });
      renameSync(stage, cache);
    } catch {
      try { rmSync(stage, { force: true }); } catch { /* Cache writes are optional. */ }
    }
  }

  function publish(state) {
    report(state, newerVersion(version, current) ? version : "");
  }

  async function check(manual = false) {
    if (pending) return pending;
    const time = now();
    if (!manual && checkedAt && time >= checkedAt && time - checkedAt < week) return;
    checkedAt = time;
    publish("checking");
    pending = githubVersion(request).then(next => {
      version = next;
      publish("checked");
    }, () => publish(manual ? "error" : "idle")).finally(() => {
      pending = undefined;
      save();
    });
    return pending;
  }

  publish("idle");
  return check;
}
