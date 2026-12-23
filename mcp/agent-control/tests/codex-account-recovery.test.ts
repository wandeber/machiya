import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityMonitor } from "../src/activity/monitor.js";
import { cliQueueState } from "../src/adapters/attached-cli-bridge.js";
import { CodexAppServerClient } from "../src/adapters/codex-thread-adapter.js";
import { verifyCodexAccount } from "../src/adapters/codex-account.js";
import { readCodexSession } from "../src/adapters/codex-session.js";
import { createDefaultAdapterRegistry } from "../src/adapters/registry.js";
import { AgentController } from "../src/core/controller.js";
import { supervisorState } from "../src/core/agent-conversation-identity.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";
import { attachWorkerTool } from "../src/tools/attach.js";
import { handleTool } from "../src/tools/handlers.js";
import { workerLaunchSchema } from "../src/tools/schemas.js";
import { CodexQuotaRecovery, hasRecoveredQuota } from "../src/usage/codex-recovery.js";
import { resolveQuotaAlias, codexQuotaAccountPolicy, disableCodexQuotaPolicy, setCodexQuotaPolicy } from "../src/usage/codex-quota-policy.js";
import { startControlServer } from "../src/control-server.js";
import { relocatePhysicalHome } from "../src/core/physical-home-migration.js";

const id = "11111111-1234-4234-8989-000000000001";
const turn = "turn-out-of-quota";
const error = { codex_error_info: "usage_limit_exceeded" };
const indexError = { codexErrorInfo: "usageLimitExceeded" };
const now = Date.now();
const window = (usedPercent: number) => ({ usedPercent, resetsAt: Math.floor(now / 1000) + 3600 });
const quota = (used: number) => ({ ordinaryUsageAllowed: used < 100, rateLimitsByLimitId: { codex: { primary: window(used), secondary: window(23),
  credits: { hasCredits: false, unlimited: false } } } });

it("requires fresh positive capacity for the exhausted bucket, including the team credit fallback", () => {
  const failure = { at: now, turn, bucket: "premium", exhaustedWindows: ["codex/primary"] };
  expect(hasRecoveredQuota(quota(34), failure)).toBe(true);
  expect(hasRecoveredQuota(quota(100), failure)).toBe(false);
  expect(hasRecoveredQuota(quota(1), failure, now + 7200_000)).toBe(false);
  expect(hasRecoveredQuota({ ...quota(1), ordinaryUsageAllowed: false }, failure)).toBe(false);
  expect(hasRecoveredQuota({ ...quota(1), ordinaryUsageAllowed: null }, failure)).toBe(false);
  const { ordinaryUsageAllowed: _, ...legacy } = quota(1);
  expect(hasRecoveredQuota(legacy, failure)).toBe(false);
  expect(hasRecoveredQuota({}, failure)).toBe(false);
  expect(hasRecoveredQuota({ ordinaryUsageAllowed: true, rateLimits: { primary: window(1), secondary: window(100) } }, failure)).toBe(false);
  expect(hasRecoveredQuota({ ordinaryUsageAllowed: true, rateLimits: { primary: window(1), spendControlReached: true } }, failure)).toBe(false);
  expect(hasRecoveredQuota({ ordinaryUsageAllowed: true, rateLimits: { primary: window(1), rateLimitReachedType: "blocked" } }, failure)).toBe(false);
});

it("keeps every exhausted window in scope unless the provider confirms a changed plan", () => {
  const failure = { at: now, turn, bucket: "codex", plan: "team", exhaustedWindows: ["codex/primary", "codex/secondary"] };
  const reading = { ordinaryUsageAllowed: true, rateLimits: { primary: window(5) } };
  expect(hasRecoveredQuota(reading, failure)).toBe(false);
  expect(hasRecoveredQuota({ ...reading, rateLimits: { primary: window(5), secondary: { usedPercent: 0 } } }, failure)).toBe(false);
  expect(hasRecoveredQuota(reading, failure, now, false, "pro")).toBe(true);
});

it("only resumes on confirmed spendable credits when the account opted into their use", () => {
  const failure = { at: now, turn, bucket: "codex", exhaustedWindows: ["codex/primary"] };
  const reading = quota(100);
  reading.rateLimitsByLimitId.codex.credits.hasCredits = true;
  expect(hasRecoveredQuota(reading, failure)).toBe(false);
  expect(hasRecoveredQuota(reading, failure, now, true)).toBe(true);
  const multiple = { ...failure, exhaustedWindows: ["codex/primary", "extra/secondary"] };
  for (const extra of [{ spendControlReached: true, secondary: window(0) }, { secondary: window(100) }, {}]) {
    expect(hasRecoveredQuota({ ...reading, rateLimitsByLimitId: { ...reading.rateLimitsByLimitId, extra } }, multiple, now, true)).toBe(false);
  }
  expect(hasRecoveredQuota({ ...reading, ordinaryUsageAllowed: null }, failure, now, true)).toBe(false);
});

describe.skipIf(process.platform === "win32")("local Codex accounts and quota recovery", () => {
  let root: string, secondary: string, path: string, store: SqliteStore, controller: AgentController;
  let index: Database.Database, history: Database.Database;
  const row = (type: string, payload: unknown) => JSON.stringify({ type, payload, timestamp: new Date().toISOString() }) + "\n";
  const setAccount = (used: number, user = "owner", workspace = "work") =>
    writeFileSync(join(secondary, "account"), JSON.stringify({ user, workspace, quota: quota(used) }));
  const calls = () => existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  const watcher = () => new CodexQuotaRecovery(store, controller);

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "codex-accounts-")));
    secondary = join(root, "work");
    mkdirSync(join(root, ".codex"));
    mkdirSync(join(secondary, "sessions"), { recursive: true });
    vi.stubEnv("HOME", root); vi.stubEnv("CODEX_HOME", undefined);
    vi.stubEnv("AGENT_CONTROL_DESKTOP_CLI_HOME", undefined);
    vi.stubEnv("AGENT_CONTROL_HOME", root); vi.stubEnv("AGENT_CONTROL_DB", join(root, "controller.sqlite"));
    vi.stubEnv("AGENT_CONTROL_ADMIN_KEY", "test"); vi.stubEnv("CODEX_INTERNAL_ORIGINATOR_OVERRIDE", "Codex Desktop");
    vi.stubEnv("OPENAI_API_KEY", "must-not-be-inherited"); vi.stubEnv("CODEX_THREAD_ID", undefined);
    vi.stubEnv("AGENT_CONTROL_CODEX_CLI_BIN", join(root, "codex"));
    writeFileSync(join(root, "codex-cli-profiles.json"), JSON.stringify({ version: 1, profiles: [{ id: "team", home: secondary, label: "Office" }] }));
    setAccount(100);
    path = join(secondary, "sessions", "rollout-" + id + ".jsonl");
    writeFileSync(path, row("session_meta", { id, source: "exec", originator: "Codex Desktop", thread_source: "user", cwd: root,
      creator_user_id: "owner", creator_account_id: "work", model_provider: "openai" }) +
      row("event_msg", { type: "task_started", turn_id: turn }) +
      row("turn_context", { model: "original", effort: "high", approval_policy: "never", sandbox_policy: { type: "read-only" } }) +
      row("event_msg", { type: "token_count", rate_limits: { limit_id: "codex", primary: { used_percent: 100, resets_at: window(100).resetsAt } } }) +
      row("event_msg", { type: "token_count", rate_limits: { limit_id: "premium", rate_limit_reached_type: "workspace_member_credits_depleted" } }) +
      row("event_msg", { type: "task_complete", turn_id: turn, error }));
    index = new Database(join(secondary, "state_5.sqlite"));
    index.exec("create table threads(id,source,originator,thread_source,model,cwd,rollout_path,updated_at,archived)");
    index.prepare("insert into threads values (?,'exec','Codex Desktop','user','original',?,?,unixepoch(),0)").run(id, root, path);
    history = new Database(join(secondary, "thread_history_1.sqlite"));
    history.exec("create table thread_turns(thread_id,turn_id,rollout_ordinal,status,error_json,started_at,completed_at)");
    history.prepare("insert into thread_turns values (?,?,1,'failed',?,unixepoch(),unixepoch())").run(id, turn, JSON.stringify(indexError));
    writeFileSync(join(root, "codex"), `#!/usr/bin/env node
const fs = require("node:fs"), {join} = require("node:path"), env = process.env;
const print = row => console.log(JSON.stringify(row));
const home = env.CODEX_HOME;
const read = () => JSON.parse(fs.readFileSync(join(home, "account"), "utf8"));
if (process.argv[2] === "app-server") {
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const {id, method} = JSON.parse(line);
    if (id == null) return;
    const owner = read();
    print({id,result:method === "account/read" ? { account:{type:"chatgpt",planType:"team"},userId:owner.user,
      workspaceRouting:{chatgptAccountId:owner.workspace,backendOrigin:"https://chatgpt.com"} }
      : method === "account/rateLimits/read" ? owner.quota : {}});
  });
} else {
  const args = process.argv.slice(2);
  const thread_id = "${id}";
  const text = fs.readFileSync(0, "utf8");
  fs.appendFileSync(join(env.HOME, "calls"), JSON.stringify({ args, home, inherited: !!(env.OPENAI_API_KEY || env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE) })+"\\n");
  print({type:"thread.started", thread_id});
  if (!args.includes("resume")) { print({type:"turn.failed", error:{message:"limit"}}); process.exitCode = 1; }
  else {
    fs.appendFileSync(join(home, "sessions", "rollout-"+thread_id+".jsonl"),
      JSON.stringify({type:"event_msg",payload:{type:"task_started",turn_id:"next"}})+"\\n"+
      JSON.stringify({type:"event_msg",payload:{type:"task_complete",turn_id:"next"}})+"\\n");
    print({type:"turn.completed"});
  }
}`, { mode: 0o700 });
    store = new SqliteStore(join(root, "controller.sqlite"));
    controller = new AgentController(store, createDefaultAdapterRegistry());
  });
  afterEach(async () => {
    await controller.dispose(); store.close(); history.close(); index.close();
    vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { force: true, recursive: true });
  });

  it("locates a Desktop-tagged user exec, scopes observation, and refuses the other account", async () => {
    const list = await handleTool(controller, "codex_accounts", {});
    expect(list).toMatchObject({ accounts: [{ id: "team", label: "Office" }, { id: "default" }] });
    expect(JSON.stringify(list)).not.toContain(root);
    expect(readCodexSession(id)).toBeNull();
    await expect(attachWorkerTool(controller, { thread_id: id, codex_account: "default" })).rejects.toThrow("does not contain");
    const result = await attachWorkerTool(controller, { thread_id: id });
    expect(result).toMatchObject({ agent: { status: "failed", model: "original" },
      control: { codex_account: "team", state: "cli_bridge" }, capabilities: { resume: true } });
    expect(JSON.stringify(result)).not.toContain("must-not-be-inherited");
    const items = (await new ActivityMonitor(store).snapshot()).items.filter(item => item.id.endsWith(id));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ source: "codex-cli", codexProfile: "Office", state: "failed" });
    await expect(attachWorkerTool(controller, { run_id: result.run_id, thread_id: id, codex_account: "default" })).rejects.toThrow("cannot change");
    expect(calls()).toEqual([]);
  });

  it("sets the recovery policy from the local console and disables it even if the account is offline", async () => {
    const origin = "http://localhost:3811";
    const desktop = await startControlServer({ host: "localhost", port: 0, uiOrigin: origin, desktop: true });
    const address = desktop.server.address();
    if (!address || typeof address === "string") throw new Error("Missing console port");
    const url = `http://localhost:${address.port}/api/control/usage/codex-recovery`;
    const settings = { accountId: "team", enabled: true, allowCredits: true };
    const post = (body: typeof settings, from = origin) => fetch(url, {
      method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify(body)
    });
    try {
      expect((await post(settings, "http://localhost:3812")).status).toBe(403);
      expect(await (await post(settings)).json()).toEqual({ enabled: true, allowCredits: true });
      expect(await (await fetch(url, { headers: { origin } })).json()).toContainEqual({
        id: "team", label: "Office", enabled: true, allowCredits: true
      });
      rmSync(join(secondary, "account"));
      expect(await (await post({ ...settings, enabled: false })).json()).toEqual({ enabled: false, allowCredits: false });
    } finally { await desktop.close(); }
  });

  it("uses the verified owner across aliases and can revoke offline", async () => {
    const binding = await verifyCodexAccount("team");
    setCodexQuotaPolicy(store.db, { ...binding, id: "another" }, true, true);
    await resolveQuotaAlias(store.db, "team");
    expect(codexQuotaAccountPolicy(store.db, "team").allowCredits).toBe(true);
    rmSync(join(secondary, "account"));
    await resolveQuotaAlias(store.db, "team");
    disableCodexQuotaPolicy(store.db, "team");
    expect(codexQuotaAccountPolicy(store.db, "another").enabled).toBe(false);
  });

  const enableExternal = async () => {
    setCodexQuotaPolicy(store.db, await verifyCodexAccount("team"), true, false, true);
    store.db.prepare("update codex_quota_external set since=?").run(now - 60_000);
  };

  it("honours a previous version's reservation and revokes older stops on re-enable", async () => {
    await enableExternal();
    setAccount(2);
    store.db.prepare("insert into codex_quota_resumes values (?,?,?)").run(id, turn, now);
    await watcher().check();
    store.db.prepare("delete from codex_quota_resumes").run();
    disableCodexQuotaPolicy(store.db, "team");
    setCodexQuotaPolicy(store.db, await verifyCodexAccount("team"), true, false, true);
    await watcher().check();
    expect(cliQueueState(id).pending).toBe(0);
    expect(calls()).toEqual([]);
  });

  it("continues an externally started exec exactly once after a restart without switching owner, model or permissions", async () => {
    await enableExternal();
    await watcher().check();
    setAccount(1, "other");
    await watcher().check();
    setAccount(1, "owner", "other-workspace");
    await watcher().check();
    expect(cliQueueState(id).pending).toBe(0);
    setAccount(15);
    await Promise.all([watcher().check(), watcher().check()]);
    await vi.waitFor(() => {
      expect(cliQueueState(id).pending).toBe(0);
      expect(calls()).toHaveLength(1);
    }, { timeout: 5000 });
    expect(calls()[0]).toMatchObject({ home: secondary, inherited: false,
      args: expect.arrayContaining(["--model", "original", "resume", id, "read-only", 'model_reasoning_effort="high"']) });
    await watcher().check();
    expect(calls()).toHaveLength(1);
    expect(readCodexSession(id, secondary)?.status).toBe("completed");
  }, 12_000);

  it("recovers an attached session through the original queue, including its cancellation fence", async () => {
    await enableExternal();
    const attached = await attachWorkerTool(controller, { thread_id: id });
    setAccount(2);
    await watcher().check();
    await vi.waitFor(() => {
      expect(cliQueueState(id).pending).toBe(0);
      expect(calls()).toHaveLength(1);
    }, { timeout: 5000 });
    expect((await controller.refreshAgentStatus(attached.agent.agent_id)).status).toBe("completed");
    expect(calls()[0].args).toEqual(expect.arrayContaining(["--model", "original", "resume", id]));
  }, 10_000);

  it("checks the live Desktop socket owner and latest failed turn before continuing without a CLI writer", async () => {
    await enableExternal();
    vi.stubEnv("CODEX_HOME", secondary);
    index.prepare("update threads set source='vscode'").run();
    writeFileSync(path, readFileSync(path, "utf8").replace('"source":"exec"', '"source":"vscode"'));
    let latest = "another-turn", reads = 0, changed = true;
    vi.spyOn(CodexAppServerClient.prototype, "initialize").mockResolvedValue();
    const rpc = vi.spyOn(CodexAppServerClient.prototype, "requestConnected").mockImplementation(async method => {
      if (method === "account/read") {
        reads++;
        return { account: { type: "chatgpt", planType: "team" }, userId: changed && reads === 3 ? "switched" : "owner",
          workspaceRouting: { chatgptAccountId: "work", backendOrigin: "https://chatgpt.com" } };
      }
      if (method === "account/rateLimits/read") return quota(0);
      if (method === "thread/read") return { thread: { id, source: "vscode", cwd: root, path,
        modelProvider: "openai", model: "original", status: { type: "idle" }, canAcceptDirectInput: true } };
      if (method === "thread/turns/list") return { data: [{ id: latest, status: "failed" }] };
      if (method === "turn/start") return { turn: { id: "accepted" } };
      throw new Error("Unexpected RPC");
    });
    const dispatches = () => rpc.mock.calls.filter(([method]) => method === "turn/start");
    await watcher().check();
    expect(reads).toBe(3);
    changed = false;
    await watcher().check();
    expect(dispatches()).toHaveLength(0);
    latest = turn;
    await watcher().check();
    await watcher().check();
    expect(dispatches()).toEqual([["turn/start", expect.objectContaining({ threadId: id, model: "original", effort: "high" })]]);
    expect(calls()).toEqual([]);
  });

  it("leaves an external CLI thread alone even on an opted-in account", async () => {
    setCodexQuotaPolicy(store.db, await verifyCodexAccount("team"), true, false);
    setAccount(15);
    await watcher().check();
    expect(cliQueueState(id).pending).toBe(0);
    expect(calls()).toEqual([]);
    expect(readCodexSession(id, secondary)?.status).toBe("failed");
  });

  it.each([false, true])("keeps the original observer across a quota wait and same-thread recovery (physical migration: %s)", async migrate => {
    const legacy = join(root, ".agent-control"), canonical = join(root, ".machiya");
    if (migrate) {
      await controller.dispose(); store.close();
      mkdirSync(legacy, { mode: 0o700 });
      copyFileSync(join(root, "codex-cli-profiles.json"), join(legacy, "codex-cli-profiles.json"));
      vi.stubEnv("AGENT_CONTROL_HOME", legacy); vi.stubEnv("AGENT_CONTROL_DB", join(legacy, "state.sqlite"));
      store = new SqliteStore(join(legacy, "state.sqlite"));
      controller = new AgentController(store, createDefaultAdapterRegistry());
    }
    const account = await verifyCodexAccount("team");
    setCodexQuotaPolicy(store.db, account, true, false);
    expect(codexQuotaAccountPolicy(store.db, "default").enabled).toBe(false);
    const input = workerLaunchSchema.parse({ codex_account: "team", title: "Work", repo_dir: root, model: "original",
      sandbox: "read_only", reasoning_effort: "high", prompt: "test", watch: false });
    const result = await handleTool(controller, "worker_launch", input) as { agent_id: string; backend: string; run_id: string };
    expect(result.backend).toBe("codex-cli");
    const agent = () => controller.getAgent(result.agent_id);
    await vi.waitFor(() => expect(supervisorState(agent())?.status).toBe("failed"), { timeout: 4000 });
    expect((await controller.refreshAgentStatus(result.agent_id)).status).toBe("waiting_for_quota");
    const observer = controller.observeRun({ runId: result.run_id, threadId: "quota-test", adminKey: "test", eventTypes: ["agent.failed", "agent.completed"] });
    const snapshot = await controller.waitForRun({ runId: result.run_id, observerAgentId: observer.observer_agent_id,
      timeoutMs: 200, intervalMs: 5 });
    expect(snapshot.completion).toBeNull();
    expect(snapshot.events).toContainEqual(expect.objectContaining({ reason: "codex_quota_exhausted", status: "waiting_for_quota",
      estimated_reset_at: new Date(window(100).resetsAt * 1000).toISOString() }));
    controller.acknowledgeRunEvents({ runId: result.run_id, observerAgentId: observer.observer_agent_id,
      cursor: snapshot.cursor, adminKey: "test" });
    expect(store.listEvents({ runId: result.run_id }).some(event => event.type === "agent.failed")).toBe(false);
    await watcher().check();
    expect(calls()).toHaveLength(1);
    await controller.dispose(); store.close();
    if (migrate) {
      relocatePhysicalHome(root, "migrate", () => {});
      vi.stubEnv("AGENT_CONTROL_HOME", canonical); vi.stubEnv("AGENT_CONTROL_DB", join(canonical, "state.sqlite"));
    }
    store = new SqliteStore(migrate ? join(canonical, "state.sqlite") : join(root, "controller.sqlite"));
    controller = new AgentController(store, createDefaultAdapterRegistry());
    setAccount(8, "other");
    await watcher().check();
    expect(calls()).toHaveLength(1);
    setAccount(13);
    await Promise.all([watcher().check(), watcher().check()]);
    await vi.waitFor(() => expect(supervisorState(agent())?.status).toBe("completed"), { timeout: 5000 });
    const completed = await controller.waitForRun({ runId: result.run_id, observerAgentId: observer.observer_agent_id,
      timeoutMs: 1000, intervalMs: 10 });
    expect(completed.completion?.outcome).toBe("completed");
    expect(calls()).toHaveLength(2);
    expect(calls().every(call => !call.inherited && call.home === secondary)).toBe(true);
    expect(calls()[1].args).toEqual(expect.arrayContaining(["--model", "original", "resume", id, "read-only", 'model_reasoning_effort="high"']));
  }, 12_000);

  it("does not automatically send a message to an attached session", async () => {
    setCodexQuotaPolicy(store.db, await verifyCodexAccount("team"), true, false);
    const attached = await attachWorkerTool(controller, { thread_id: id });
    setAccount(2);
    await watcher().check();
    expect(cliQueueState(id).pending).toBe(0);
    expect(calls()).toEqual([]);
    expect((await controller.refreshAgentStatus(attached.agent.agent_id)).status).toBe("failed");
  });

  it("pauses a managed wait when recovery is disabled, including after re-enabling", async () => {
    const account = await verifyCodexAccount("team");
    setCodexQuotaPolicy(store.db, account, true, false);
    const result = await handleTool(controller, "worker_launch", workerLaunchSchema.parse({
      codex_account: "team", title: "Work", repo_dir: root, model: "original", prompt: "test", watch: false
    })) as { agent_id: string; run_id: string };
    await vi.waitFor(() => expect(supervisorState(controller.getAgent(result.agent_id))?.status).toBe("failed"), { timeout: 4000 });
    expect((await controller.refreshAgentStatus(result.agent_id)).status).toBe("waiting_for_quota");
    disableCodexQuotaPolicy(store.db, "team");
    setAccount(0);
    await watcher().check();
    setCodexQuotaPolicy(store.db, account, true, false);
    await watcher().check();
    expect(calls()).toHaveLength(1);
    expect(controller.getAgent(result.agent_id).status).toBe("waiting_for_quota");
    expect(store.listEvents({ runId: result.run_id })).toContainEqual(expect.objectContaining({ payload: expect.objectContaining({ reason: "codex_quota_paused" }) }));
    expect((await controller.stopAgent(result.agent_id)).status).toBe("stopped");
    await watcher().check();
    expect(calls()).toHaveLength(1);
  });

  it("does not take control of a Desktop session", async () => {
    setCodexQuotaPolicy(store.db, await verifyCodexAccount("team"), true, false);
    vi.stubEnv("CODEX_HOME", secondary);
    index.prepare("update threads set source='vscode'").run();
    writeFileSync(path, readFileSync(path, "utf8").replace('"source":"exec"', '"source":"vscode"'));
    setAccount(0);
    const rpc = vi.spyOn(CodexAppServerClient.prototype, "requestConnected");
    await watcher().check();
    expect(rpc).not.toHaveBeenCalled();
    expect(calls()).toEqual([]);
  });

  it("rejects ambiguous local UUIDs, removed account bindings, and arbitrary paths", async () => {
    const duplicate = join(root, "duplicate");
    mkdirSync(join(duplicate, "sessions"), { recursive: true });
    writeFileSync(join(duplicate, "sessions", "rollout-" + id + ".jsonl"), readFileSync(path));
    writeFileSync(join(root, "codex-cli-profiles.json"), JSON.stringify({ version: 1, profiles: [{ id: "team", home: secondary }, { id: "copy", home: duplicate }] }));
    await expect(attachWorkerTool(controller, { thread_id: id })).rejects.toThrow("Multiple local accounts");
    const a = await attachWorkerTool(controller, { thread_id: id, codex_account: "team" });
    writeFileSync(join(root, "codex-cli-profiles.json"), JSON.stringify({ version: 1, profiles: [] }));
    await expect(attachWorkerTool(controller, { thread_id: id, run_id: a.run_id })).rejects.toThrow("Unknown or unavailable");
    expect(workerLaunchSchema.safeParse({ title: "Work", prompt: "test", codex_account: secondary }).success).toBe(false);
  });

  it.each(["turn_aborted", "task_started", "task_complete", "other_failure"])("ignores quota history after %s", async kind => {
    const event = kind === "other_failure" ? { type: "task_complete", error: { codex_error_info: "other", message: "usage limit exceeded" } } : { type: kind };
    appendFileSync(path, row("event_msg", { ...event, turn_id: turn }));
    expect(readCodexSession(id, secondary)?.quotaFailure).toBeUndefined();
  });

  it("leaves already failed historical tasks alone on first activation", async () => {
    setAccount(0);
    await watcher().check();
    expect(cliQueueState(id).pending).toBe(0);
  });

  it("honours manual pauses even when quota has recovered", async () => {
    const attached = await attachWorkerTool(controller, { thread_id: id, codex_account: "team" });
    await controller.stopAgent(attached.agent.agent_id, "interrupt");
    setAccount(0);
    await watcher().check();
    expect(cliQueueState(id).pending).toBe(0);
    expect(calls()).toEqual([]);
  });
});
