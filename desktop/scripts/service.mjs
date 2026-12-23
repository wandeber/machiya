import { createUpdateChecker } from "./updates.mjs";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { startStaticWebServer } from "./mcp/agent-control/dist/cli/web.js";
import { startControlServer } from "./mcp/agent-control/dist/control-server.js";
import { defaultControlHome, credentialsRoot } from "./mcp/agent-control/dist/core/paths.js";
import { TelegramKeychainAccessError } from "./mcp/agent-control/dist/rooms/telegram-room.js";
import { createWindowsTelegramStorage } from "./mcp/agent-control/dist/rooms/telegram-windows.js";
import { credentialIdentityPath, ensureMachiyaHomeAlias, normalizeMachiyaEnvironment } from "./mcp/agent-control/dist/core/machiya-identity.js";

normalizeMachiyaEnvironment();
const automaticUpgrade = process.platform === "darwin" && process.env.AGENT_CONTROL_DESKTOP_BUNDLE_ID === "com.wandeber.machiya" &&
  !process.env.AGENT_CONTROL_HOME && !process.env.AGENT_CONTROL_USER_DIR && !process.env.AGENT_CONTROL_DB;
if (automaticUpgrade) ensureMachiyaHomeAlias();
// Windows retains its installer ID and DPAPI scope. Prepare the state junction
// and WAL-consistent backup before opening the controller on that platform.
if (process.platform === "win32") {
  await import("./prepare-data-upgrade.mjs");
  if (process.exitCode) process.exit(process.exitCode);
}
// Rust owns this child and its stdin. Losing the parent must not orphan a console.
const [port, apiPort] = process.argv.slice(2).map(Number);
const host = "localhost";
const telegramKeychain = process.platform === "darwin" && process.env.AGENT_CONTROL_TELEGRAM_KEYCHAIN === "1";
delete process.env.AGENT_CONTROL_TELEGRAM_KEYCHAIN;
delete process.env.AGENT_CONTROL_TELEGRAM_API_ID;
delete process.env.AGENT_CONTROL_TELEGRAM_API_HASH;
let web, api, checkUpdates, stopping = false;

// Retry an upgrade postponed by active clients without blocking the workspace.
// The helper owns its migration lock and can finish an atomic step even if the
// user closes the desktop app while it is running.
function advanceInstallation() {
  if (!automaticUpgrade || stopping) return;
  const child = spawn(process.execPath, [join(import.meta.dirname, "identity-upgrade.mjs")], { stdio: "ignore" });
  child.unref();
  child.once("exit", code => { if (code !== 0 && !stopping) setTimeout(advanceInstallation, 60_000).unref(); });
  child.once("error", () => { if (!stopping) setTimeout(advanceInstallation, 60_000).unref(); });
}

// Only the parent app can service EventKit requests. IDs let a timed-out
// permission dialog finish without being mistaken for a later refresh.
const nativeRequests = new Map();
let requestId = 0;
const input = createInterface({ input: process.stdin });
input.on("line", line => {
  if (line === "check-updates") return void checkUpdates?.(true);
  const end = line.indexOf(":");
  const pending = nativeRequests.get(line.slice(0, end));
  if (pending) pending(line.slice(end + 1));
});
async function requestNative(kind, query, timeout) {
  if (nativeRequests.size >= 8) throw new Error("Too many native requests.");
  const id = String(++requestId);
  let timer;
  try {
    const data = await new Promise((resolve, reject) => {
      if (timeout !== undefined) timer = setTimeout(() => reject(new Error("The native service did not respond.")), timeout);
      nativeRequests.set(id, resolve);
      process.stdout.write(kind + ":" + id + ":" + JSON.stringify(query) + "\n");
    });
    return JSON.parse(data);
  } finally {
    clearTimeout(timer);
    nativeRequests.delete(id);
  }
}
function localCalendar(query) {
  return requestNative("calendar", query, query.requestAccess ? 65000 : 15000);
}
const telegramAccount = createHash("sha256").update(credentialIdentityPath(credentialsRoot())).digest("hex");
const windowsTelegram = createWindowsTelegramStorage(telegramAccount);
async function telegramRegistration(operation, project) {
  // Keep the explicit authorization in flight until macOS answers, even if the user takes a while.
  const result = await requestNative("telegram-registration", { account: telegramAccount, operation, project }, operation === "authorize" ? undefined : 5000);
  if (result?.authorizationRequired === true) throw new TelegramKeychainAccessError();
  if (result?.ok !== true) throw new Error("The Telegram registration is unavailable in Keychain.");
  return result.project ?? undefined;
}

async function stop() {
  if (stopping) return;
  stopping = true;
  process.stdin.pause();
  const fallback = setTimeout(() => process.exit(1), 8000);
  fallback.unref();
  await Promise.all([api?.close(), new Promise(done => {
    if (!web) return done();
    web.close(done);
    web.closeAllConnections();
  })]);
  process.exit(0);
}

try {
  web = await startStaticWebServer({ host, port, rootDir: join(import.meta.dirname, "web-runtime") });
  api = await startControlServer({ host, port: apiPort, uiOrigin: "http://localhost:" + port, desktop: true,
    telegramRegistration: telegramKeychain ? {
      read: () => telegramRegistration("read"),
      authorize: () => telegramRegistration("authorize"),
      write: project => telegramRegistration("write", project),
      remove: () => telegramRegistration("remove")
    } : windowsTelegram?.registration,
    telegramState: windowsTelegram?.state,
    localCalendar: process.platform === "darwin" ? localCalendar : undefined });
  if (process.env.AGENT_CONTROL_DESKTOP_TRACE) {
    web.once("request", () => console.error("Desktop received the first web request."));
    const observe = (request, response) => {
      if (request.url !== "/api/control/office-console/poll" || request.method !== "POST") return;
      api.server.off("request", observe);
      response.once("finish", () => console.error("Desktop console poll status", response.statusCode));
    };
    api.server.on("request", observe);
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdin.once("end", stop).resume();
  process.stdout.write("ready\n");
  advanceInstallation();
  checkUpdates = createUpdateChecker({
    current: process.env.AGENT_CONTROL_DESKTOP_VERSION,
    cache: join(defaultControlHome(), "desktop-updates.json"),
    report: (phase, version) => process.stdout.write("updates:" + phase + ":" + version + "\n")
  });
  if (process.env.AGENT_CONTROL_DISABLE_UPDATE_CHECK !== "1") {
    void checkUpdates();
    setInterval(checkUpdates, 60 * 60 * 1000).unref();
  }
} catch (error) {
  if (process.env.AGENT_CONTROL_DESKTOP_TRACE) console.error("Service startup failed", error.code ?? error.name);
  process.stdout.write(error.code === "EADDRINUSE" ? "busy\n" : "failed\n");
  await stop();
}
