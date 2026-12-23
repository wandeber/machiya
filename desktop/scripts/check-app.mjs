// Exercise the installed application, including the native webview's acknowledgements.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const windows = process.platform === "win32";
// Tauri rejects a macOS executable path containing a symlink, including /tmp.
const root = await realpath(process.argv[2]);
const bin = windows ? root : join(root, "Contents/MacOS");
const resources = windows ? root : join(root, "Contents/Resources");
const helper = join(resources, "control/skills/agent-office/scripts/office.mjs");
const execute = promisify(execFile);
const home = await mkdtemp(join(tmpdir(), "Machiya test "));
const telegramScope = createHash("sha256").update(join(home, "credentials")).digest("hex");
const telegramFixture = { apiId: "12345", apiHash: "a".repeat(32) };
const servers = [createServer(), createServer()];
const [web, api] = await Promise.all(servers.map(async server => {
  server.listen(0, "localhost");
  await once(server, "listening");
  return server.address().port;
}));
await Promise.all(servers.map(server => new Promise(done => server.close(done))));

// Keep test state, indexes and MCP registration separate from any developer session.
const inherited = ["PATH", "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)",
  "ProgramW6432", "ProgramData", "CommonProgramFiles", "CommonProgramFiles(x86)", "ALLUSERSPROFILE", "PUBLIC",
  "COMPUTERNAME", "USERDOMAIN", "PROCESSOR_ARCHITECTURE", "TEMP", "TMP", "TMPDIR", "LANG", "USER", "USERNAME", "LOGNAME",
  "PSModulePath", "HOMEDRIVE", "HOMEPATH", "NUMBER_OF_PROCESSORS", "OS"];
const env = {
  ...Object.fromEntries(inherited.filter(key => process.env[key]).map(key => [key, process.env[key]])),
  MACHIYA_DISABLE_UPDATE_CHECK: "1",
  AGENT_CONTROL_DESKTOP_PORT: String(web), AGENT_CONTROL_DESKTOP_API_PORT: String(api), AGENT_CONTROL_DESKTOP_TRACE: "1",
  APPDATA: join(home, "Roaming"),
  HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "Local"), XDG_DATA_HOME: join(home, "data"),
  AGENT_CONTROL_HOME: home, AGENT_CONTROL_DB: join(home, "state.sqlite"), AGENT_CONTROL_DESKTOP_CODEX_HOME: join(home, ".codex"),
  AGENT_CONTROL_CODEX_CLI_BIN: join(home, "no-codex"), AGENT_CONTROL_PI_BIN: join(home, "no-pi"),
  PI_CODING_AGENT_DIR: join(home, "agent"), PI_CODING_AGENT_SESSION_DIR: join(home, "pi"),
  XDG_CONFIG_HOME: join(home, "config"), AGENT_CONTROL_OPENCODE_DB: join(home, "opencode.db"),
  AGENT_CONTROL_OPENCHAMBER_PORT: "0", CODEX_THREAD_ID: randomUUID()
};
// A CLI-launched app must keep Desktop primary, even when both homes have an index.
const cliHome = join(home, "inherited-cli");
const desktopHome = join(home, ".codex");
env.CODEX_HOME = cliHome;
if (!windows) delete env.AGENT_CONTROL_DESKTOP_CODEX_HOME;
const firstDesktop = randomUUID(), externalCli = randomUUID(), nextDesktop = randomUUID();
async function indexThread(directory, id, source) {
  await mkdir(directory, { recursive: true });
  await execute(join(bin, windows ? "node.exe" : "node"), ["-e", `
    const [database, id, source] = process.argv.slice(1);
    const db = new (require("better-sqlite3"))(database);
    db.exec("create table if not exists threads (id,source,cwd,rollout_path,updated_at,archived)");
    db.prepare("insert into threads values (?,?,?,'',unixepoch(),0)").run(id,source,process.cwd());
    db.close();
  `, join(directory, "state_5.sqlite"), id, source], { env, cwd: join(resources, "control/mcp/agent-control") });
}
await indexThread(desktopHome, firstDesktop, "vscode");
await indexThread(cliHome, externalCli, "exec");

if (windows) {
  // PowerShell and DPAPI need the Windows account's profile. Keep the console
  // registry, WebView2 and all harness data in the test directories instead.
  env.USERPROFILE = process.env.USERPROFILE;
  env.APPDATA = process.env.APPDATA;
  await mkdir(env.LOCALAPPDATA);
  env.WEBVIEW2_USER_DATA_FOLDER = join(home, "WebView2");
  // Surface loader and database errors directly, before launching the GUI subsystem.
  await execute(join(bin, "node.exe"), ["--input-type=module", "-e", `
    import { startControlServer } from "./mcp/agent-control/dist/control-server.js";
    import { startStaticWebServer } from "./mcp/agent-control/dist/cli/web.js";
    const host = "localhost";
    const web = await startStaticWebServer({ host, port: 0, rootDir: "web-runtime" });
    const api = await startControlServer({ host, port: 0, desktop: true, uiOrigin: "http://localhost:" + web.address().port });
    const { readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const files = readdirSync(join(process.env.LOCALAPPDATA, "AgentControl-OfficeIPC"));
    if (!files.some(file => file.endsWith(".dpapi"))) throw new Error("Missing Windows IPC registration during startup.");
    web.close();
    await api.close();
  `], { env: { ...env, AGENT_CONTROL_DB: join(home, "probe.sqlite") }, cwd: join(resources, "control"), timeout: 30000 });
  console.log("The installed Windows service registered its private IPC endpoint.");
  await execute(join(bin, "node.exe"), ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { dirname, join } from "node:path";
    import { readFile } from "node:fs/promises";
    import { createWindowsTelegramStorage } from "./dist/rooms/telegram-windows.js";
    import { configure, init } from "tdl";
    import { getTdjson } from "prebuilt-tdlib";
    configure({ tdjson: getTdjson(), verbosityLevel: 0 });
    init();
    const [scope] = process.argv.slice(1);
    const first = createWindowsTelegramStorage(scope);
    const key = await first.state.encryptionKey();
    assert.equal(Buffer.from(key, "base64").length, 32);
    await first.state.connected();
    const second = createWindowsTelegramStorage(scope);
    assert.equal(await second.state.wasConnected(), true);
    assert.equal(await second.state.encryptionKey(), key);
    const ciphertext = await readFile(join(dirname(second.state.directory), "session-key.dpapi"));
    assert(!ciphertext.includes(Buffer.from(key, "base64")));
    assert(!ciphertext.includes(Buffer.from(key)));
    await second.state.disconnected();
    assert.equal(await first.state.wasConnected(), false);
  `, telegramScope], { env, cwd: join(resources, "control/mcp/agent-control"), timeout: 35000 });
  console.log("The installed Windows runtime loaded TDLib and reopened its DPAPI-protected session key.");
}
// A test instance must not restore windows from a previous macOS app session.
const args = windows ? [] : ["-ApplePersistenceIgnoreState", "YES"];
const app = spawn(join(bin, windows ? "machiya-desktop.exe" : "machiya-desktop"), args, {
  env, cwd: home, stdio: ["ignore", "inherit", "pipe"]
});
app.stderr.pipe(process.stderr);
const exited = once(app, "exit");
const origin = "http://localhost:" + web;
const control = "http://localhost:" + api + "/api/control";
async function office(...args) {
  const { stdout } = await execute(join(bin, windows ? "node.exe" : "node"), [helper, ...args, "--console", "desktop"],
    { env, cwd: home, timeout: 35_000, windowsHide: true });
  return JSON.parse(stdout);
}
async function waitForReady(check, timeout = windows ? 90_000 : 60_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    assert.equal(app.exitCode ?? app.signalCode, null, "Desktop exited before the smoke test completed.");
    if (await check()) return;
    await delay(500);
  }
  if (windows) {
    console.error("WebView2 profile created:", (await readdir(env.WEBVIEW2_USER_DATA_FOLDER).catch(() => [])).length > 0);
    console.error("Service database created:", (await readdir(home)).includes("state.sqlite"));
    const report = await execute(join(env.SystemRoot, "System32/tasklist.exe"),
      ["/FI", "PID eq " + app.pid, "/FO", "LIST"], { timeout: 10000 }).catch(() => null);
    if (report) console.error(report.stdout);
  }
  throw new Error("The packaged desktop app did not become ready.");
}

try {
  await waitForReady(async () => {
    const response = await fetch(control + "/office", { headers: { origin }, signal: AbortSignal.timeout(2000) }).catch(() => null);
    if (!response) return false;
    assert.equal(response.status, 200, "The installed office API rejected its own console.");
    return true;
  });
  assert.equal((await fetch(control + "/office", { headers: { origin: "http://localhost:1" } })).status, 403);
  if (windows) {
    const telegram = (path = "", method = "GET", registration) => fetch(control + "/rooms/telegram" + path, {
      method, headers: { origin, ...(registration ? { "content-type": "application/json" } : {}) },
      body: registration && JSON.stringify(registration), signal: AbortSignal.timeout(25000)
    });
    const setup = await telegram();
    assert.equal(setup.status, 200);
    assert.equal((await setup.json()).status, "setup");
    const saved = await telegram("/registration", "POST", telegramFixture);
    assert.equal(saved.status, 200);
    assert.deepEqual(await saved.json(), { status: "disconnected" });
    // A separate process must be able to read it without the room's in-memory cache.
    await execute(join(bin, "node.exe"), ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { dirname, join } from "node:path";
      import { readFile } from "node:fs/promises";
      import { createWindowsTelegramStorage } from "./dist/rooms/telegram-windows.js";
      const [scope, fixture] = process.argv.slice(1);
      const { registration, state } = createWindowsTelegramStorage(scope);
      const project = JSON.parse(fixture);
      assert.deepEqual(await registration.read(), project);
      const ciphertext = await readFile(join(dirname(state.directory), "registration.dpapi"));
      assert(!ciphertext.includes(Buffer.from(project.apiHash)));
    `, telegramScope, JSON.stringify(telegramFixture)], { env, cwd: join(resources, "control/mcp/agent-control"), timeout: 30000 });
    const removed = await telegram("/registration", "DELETE");
    assert.equal(removed.status, 200);
    assert.deepEqual(await removed.json(), { status: "setup" });
    console.log("The installed Windows app saved, reopened and removed a Telegram registration.");
  }
  const activity = async () => (await fetch(control + "/activity", { headers: { origin } })).json();
  const baseline = await activity();
  assert.equal(baseline.sources.codex, "local");
  assert(baseline.items.some(item => item.id === "codex:" + firstDesktop));
  assert(baseline.items.some(item => item.id.endsWith(":" + externalCli) && item.source === "codex-cli"));
  await indexThread(desktopHome, nextDesktop, "vscode");
  await waitForReady(async () => (await activity()).items.some(item => item.id === "codex:" + nextDesktop), 15_000);
  console.log("The installed app detected both Codex homes and a new Desktop thread after startup.");
  const dictation = await (await fetch(control + "/chat/transcribe", { headers: { origin } })).json();
  assert.equal(dictation.localModel, windows ? "whisper-base" : process.arch === "arm64" ? "qwen3-asr" : null);
  await waitForReady(async () => {
    const result = await office("navigate", "building", "--company", "General");
    if (result.status === "no_console") return false;
    assert.equal(result.status, "applied");
    return true;
  });
  assert.equal((await office("navigate", "company_chat", "--company", "General")).status, "applied");
  assert.equal((await office("reload")).status, "applied");
  console.log("The installed app acknowledged Building, Conversations and reload.");
} finally {
  app.kill();
  await exited;
  // Closing the native window process releases the service's stdin.
  await rm(home, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
}
