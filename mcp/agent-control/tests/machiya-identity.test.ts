import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ensureMachiyaHomeAlias, installationHome, installationHomes, normalizeMachiyaEnvironment } from "../src/core/machiya-identity.js";
import { credentialsRoot, defaultControlHome, defaultStatePath } from "../src/core/paths.js";
import { createController } from "../src/core/factory.js";
import { LocalCredentialStore } from "../src/core/local-credential-store.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";
import { startSharedMcpService } from "../src/mcp-service.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "machiya-identity-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  for (const key of ["MACHIYA_HOME", "MACHIYA_USER_DIR", "MACHIYA_DB", "AGENT_CONTROL_HOME", "AGENT_CONTROL_USER_DIR", "AGENT_CONTROL_DB", "CODEX_THREAD_ID"]) vi.stubEnv(key, undefined);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

test("uses the canonical home for a new installation and preserves an explicitly configured home", () => {
  expect(defaultControlHome()).toBe(join(home, ".machiya"));
  expect(ensureMachiyaHomeAlias(home)).toBe("fresh");
  expect(installationHome({ MACHIYA_HOME: "/custom/new", AGENT_CONTROL_HOME: "/custom/old" }, home)).toBe("/custom/new");
  expect(installationHome({ AGENT_CONTROL_HOME: "/custom/old" }, home)).toBe("/custom/old");
});

test("refuses an ambiguous installation instead of silently constructing a second database", () => {
  const { legacy, canonical } = installationHomes(home);
  mkdirSync(legacy); mkdirSync(canonical);
  expect(() => installationHome({}, home)).toThrow("Both Machiya and legacy state directories exist");
  expect(() => ensureMachiyaHomeAlias(home)).toThrow("state directories differ");
  expect(installationHome({ MACHIYA_HOME: legacy }, home)).toBe(legacy);
});

test("consumes canonical environment aliases, including credentials, before legacy child filtering", () => {
  const env = { AGENT_CONTROL_HOME: "/old", AGENT_CONTROL_TOKEN: "old", MACHIYA_USER_DIR: "/new", MACHIYA_TOKEN: "fixture", MACHIYA_ADMIN_KEY: "fixture-admin", unrelated: "preserved" };
  normalizeMachiyaEnvironment(env);
  expect(env).toEqual({ AGENT_CONTROL_HOME: "/new", AGENT_CONTROL_USER_DIR: "/new", AGENT_CONTROL_TOKEN: "fixture", AGENT_CONTROL_ADMIN_KEY: "fixture-admin", unrelated: "preserved" });
});

test.skipIf(process.platform === "win32")("updates stable CLI and skills links without modifying the previous plugin cache", () => {
  const cache = join(home, ".codex", "plugins", "cache");
  const legacy = join(cache, "agent-control", "agent-control", "0.3.0");
  const canonical = join(cache, "machiya", "machiya", "0.3.0");
  const legacySkills = join(legacy, "skills");
  const newSkills = join(canonical, "skills");
  const packageDir = join(canonical, "mcp", "agent-control");
  const binDir = join(home, "bin"), shareDir = join(home, "share");
  for (const dir of [legacySkills, newSkills, join(packageDir, "bin"), join(canonical, "scripts"), binDir, shareDir]) mkdirSync(dir, { recursive: true });
  const launcher = join(packageDir, "bin", "machiya");
  const mcpLauncher = join(packageDir, "run-machiya-mcp.sh");
  for (const path of [launcher, mcpLauncher]) writeFileSync(path, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  // The actual service restart belongs to the live activation window.
  writeFileSync(join(packageDir, "service.mjs"), "");
  const installer = join(canonical, "scripts", "install-machiya-link.sh");
  copyFileSync(new URL("../../../scripts/install-machiya-link.sh", import.meta.url), installer);
  writeFileSync(join(canonical, "scripts", "migrate-agent-catalog.mjs"), "");
  const project = join(home, "projects", "machiya"), oldProject = join(home, "projects", "agent-control");
  const codexHome = join(home, ".codex");
  mkdirSync(join(project, "skills", "agent-office"), { recursive: true });
  mkdirSync(join(codexHome, "skills"), { recursive: true });
  symlinkSync(project, oldProject);
  symlinkSync(join(oldProject, "skills", "agent-office"), join(codexHome, "skills", "agent-office"));
  symlinkSync(legacySkills, join(shareDir, "skills"));
  symlinkSync(join(legacy, "mcp", "agent-control", "bin", "agentctl"), join(binDir, "agentctl"));
  execFileSync("sh", [installer], { env: { ...process.env, CODEX_HOME: codexHome, MACHIYA_BIN_DIR: binDir, MACHIYA_SHARE_DIR: shareDir } });
  expect(readlinkSync(join(binDir, "machiya"))).toBe(launcher);
  expect(readlinkSync(join(binDir, "agentctl"))).toBe(launcher);
  expect(readlinkSync(join(binDir, "machiya-mcp"))).toBe(mcpLauncher);
  expect(readlinkSync(join(shareDir, "skills"))).toBe(newSkills);
  expect(readlinkSync(join(codexHome, "skills", "agent-office"))).toBe(join(realpathSync(project), "skills", "agent-office"));
  expect(readlinkSync(oldProject)).toBe(project);
  expect(readdirSync(legacySkills)).toEqual([]);
});

test("upgrades an open legacy database and its credentials without changing worker paths or MCP identity", async () => {
  const { legacy, canonical } = installationHomes(home);
  mkdirSync(legacy, { mode: 0o700 });
  const previous = new SqliteStore(join(legacy, "state.sqlite"));
  const credentials = new LocalCredentialStore(previous, credentialsRoot());
  const account = { id: "a".repeat(64), tenant: "common" as const, clientId: "11111111-1111-4111-8111-111111111111", userId: "fixture-user", label: "Fixture", refreshToken: "fixture-token" };
  const run = previous.createRun({ title: "Existing run", repoDir: home });
  const handle = { session_id: "existing-session", dir: join(legacy, "runs", run.run_id), db_path: join(legacy, "state.sqlite") };
  const worker = previous.createAgent({ runId: run.run_id, backend: "manual", title: "Existing worker", status: "running", backendHandle: handle });
  credentials.writeTeamsAccount(account);
  const scope = createHash("sha256").update(credentialsRoot()).digest("hex");
  const customRoot = credentialsRoot(join(legacy, "custom.sqlite"));
  let runtime: Awaited<ReturnType<typeof startSharedMcpService>> | undefined;
  let client: Client | undefined, transport: StreamableHTTPClientTransport | undefined;
  try {
    expect(ensureMachiyaHomeAlias(home)).toBe("created");
    expect(ensureMachiyaHomeAlias(home)).toBe("existing");
    expect(lstatSync(canonical).isSymbolicLink()).toBe(true);
    expect(statSync(join(canonical, "state.sqlite")).ino).toBe(statSync(join(legacy, "state.sqlite")).ino);
    vi.stubEnv("MACHIYA_HOME", canonical);
    vi.stubEnv("MACHIYA_DB", join(canonical, "state.sqlite"));
    expect(defaultControlHome()).toBe(legacy);
    expect(defaultStatePath()).toBe(join(legacy, "state.sqlite"));
    expect(credentialsRoot(join(canonical, "custom.sqlite"))).toBe(customRoot);
    expect(createHash("sha256").update(credentialsRoot()).digest("hex")).toBe(scope);
    runtime = await startSharedMcpService({ port: 0, token: "fixture", createRuntime: () => {
      const upgraded = createController();
      expect(upgraded.store.getAgent(worker.agent_id)).toMatchObject({ status: "running", backend_handle: handle });
      expect(upgraded.credentialStore.readTeamsAccount(account.id)).toEqual(account);
      return upgraded;
    } });
    const port = (runtime.server.address() as { port: number }).port;
    transport = new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/mcp`), { requestInit: { headers: { Authorization: "Bearer fixture" } } });
    client = new Client({ name: "machiya-upgrade-test", version: "1" });
    await client.connect(transport);
    const result = await client.callTool({ name: "agent_get", arguments: { agent_id: worker.agent_id } });
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result.content)).toContain("existing-session");
    expect(previous.getAgent(worker.agent_id)?.status).toBe("running");
  } finally {
    await transport?.terminateSession().catch(() => {});
    await client?.close();
    await runtime?.close();
    previous.close();
  }
});
