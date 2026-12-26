import { spawn, type ChildProcess } from "node:child_process";
import { SqliteStore } from "../src/storage/sqlite-store.js";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codexOwnerKey } from "../src/adapters/codex-account.js";
import { CodexCliAdapter } from "../src/adapters/codex-cli-adapter.js";
import { enqueueCliJob, recoverCliSupervisor, writeState, type CliJob, type CliState } from "../src/adapters/codex-cli-runner.js";

const requireFromTest = createRequire(import.meta.url);
const sqliteModule = requireFromTest.resolve("better-sqlite3");
const threadId = "11111111-2222-4333-8444-555555555555";
const dispatchId = "1798245755459-000000000003543531382000-11111111-2222-4333-8444-666666666666";
const runtimeTurn = "tttttttt-2222-4333-8444-777777777777";
const model = "gpt-6.3-astra";

describe.skipIf(process.platform === "win32")("managed Codex CLI supervisor recovery", () => {
  let root = "", accountHome = "", dir = "";
  const children: ChildProcess[] = [];

  function row(type: string, payload: unknown) {
    return JSON.stringify({ type, payload, timestamp: new Date().toISOString() }) + "\n";
  }

  function sessionPath() {
    return join(accountHome, "sessions", `rollout-${threadId}.jsonl`);
  }

  function writeRollout(terminalTurn = runtimeTurn) {
    writeFileSync(sessionPath(), row("session_meta", {
      id: threadId, source: "exec", originator: "Codex Desktop", thread_source: "user", cwd: root,
      creator_user_id: "owner", creator_account_id: "work", model_provider: "openai"
    }) + row("event_msg", { type: "task_started", turn_id: terminalTurn }) +
      row("turn_context", { model, effort: "high", approval_policy: "never", sandbox_policy: { type: "read-only" } }) +
      row("event_msg", { type: "task_complete", turn_id: terminalTurn }));
  }

  function account() {
    return { id: "default", home: accountHome, owner: codexOwnerKey("work", "owner")! };
  }

  function cliJob(prompt: string): CliJob {
    const binding = account();
    return {
      codex_account: binding,
      executable: join(root, "codex"),
      args: [],
      cwd: root,
      prompt,
      interactive: { agent_id: "agent_test", db_path: join(root, "state.sqlite"), model, model_provider: "openai", reasoning_effort: "high", sandbox: "read_only" }
    };
  }

  function setupDispatched() {
    writeRollout();
    writeState(dir, {
      status: "running", thread_id: threadId, turn_id: dispatchId, runtime_turn_id: runtimeTurn,
      transport: "app-server", updated_at: new Date(Date.now() - 60_000).toISOString()
    });
    writeFileSync(join(dir, "queue", `${dispatchId}.json`), JSON.stringify({
      id: dispatchId, job: cliJob("original prompt"), initial: false, status: "dispatched"
    }));
  }

  function readState(): CliState {
    return JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
  }

  function queueEntries(): Array<{ id: string; status: string; job: { prompt: string } }> {
    return readdirSync(join(dir, "queue")).filter(name => name.endsWith(".json")).sort()
      .map(name => JSON.parse(readFileSync(join(dir, "queue", name), "utf8")));
  }

  async function spawnHolder(script: string, env: Record<string, string>) {
    const child = spawn(process.execPath, ["-e", script], {
      cwd: process.cwd(), env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"]
    });
    children.push(child);
    await Promise.race([once(child.stdout!, "data"), once(child, "exit").then(() => { throw new Error("Holder exited before ready"); })]);
    return child;
  }

  async function stopChild(child: ChildProcess) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }

  function holdLock(lockPath: string) {
    return spawnHolder(
      `const Database = require(process.env.SQLITE_MODULE); const db = new Database(process.env.LOCK_PATH); db.pragma("busy_timeout = 0"); db.exec("BEGIN IMMEDIATE"); process.stdout.write("locked\\n"); process.stdin.resume();`,
      { SQLITE_MODULE: sqliteModule, LOCK_PATH: lockPath }
    );
  }

  function holdWriter(rolloutPath: string) {
    return spawnHolder(
      `const fs = require("node:fs"); fs.openSync(process.env.ROLLOUT_PATH, "a"); process.stdout.write("open\\n"); process.stdin.resume();`,
      { ROLLOUT_PATH: rolloutPath }
    );
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "machiya-cli-recovery-")));
    mkdirSync(join(root, ".codex", "sessions"), { recursive: true });
    accountHome = realpathSync(join(root, ".codex"));
    dir = join(root, "runs", "run_test", "agents", "agent_test", "codex-cli");
    mkdirSync(join(dir, "queue"), { recursive: true });
    vi.stubEnv("HOME", root);
    vi.stubEnv("CODEX_HOME", undefined);
    vi.stubEnv("MACHIYA_HOME", root);
    vi.stubEnv("MACHIYA_DB", join(root, "state.sqlite"));
    vi.stubEnv("AGENT_CONTROL_DB", join(root, "state.sqlite"));
    vi.stubEnv("AGENT_CONTROL_DESKTOP_CLI_HOME", undefined);
    vi.stubEnv("AGENT_CONTROL_CODEX_CLI_BIN", join(root, "codex"));
  });

  afterEach(async () => {
    for (const child of children) await stopChild(child);
    children.length = 0;
    vi.unstubAllEnvs();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function appServerFixture() {
    new SqliteStore(join(root, "state.sqlite")).close();
    writeFileSync(join(root, "codex"), `#!/usr/bin/env node
const fs = require("node:fs");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  let result = {};
  if (method === "account/read") result = { account: { type: "chatgpt", planType: "team" }, userId: "owner",
    workspaceRouting: { chatgptAccountId: "work", backendOrigin: "https://chatgpt.com" } };
  if (method === "thread/resume") result = { thread: { id: params.threadId }, model: "${model}",
    modelProvider: "openai", sandbox: { type: "readOnly" }, approvalPolicy: "never" };
  if (method === "turn/start") {
    fs.appendFileSync("delivered", JSON.stringify({ ...params, home: process.env.CODEX_HOME }) + "\\n");
    result = { turn: { id: "next", status: "completed" } };
  }
  console.log(JSON.stringify({ id, result }));
});
`, { mode: 0o700 });
    const data = { dir, cwd: root, model, model_provider: "openai", reasoning_effort: "high", sandbox: "read-only",
      executable: join(root, "codex"), codex_account: account(), access_db_path: join(root, "state.sqlite"), access_agent_id: "agent_test" };
    return { backend: "codex-cli" as const, id: "agent_test", data };
  }

  it("delivers a single app-server turn after the supervisor crashes, including concurrent retries", async () => {
    setupDispatched();
    const handle = appServerFixture();
    const owner = await holdLock(join(dir, "supervisor-lock.sqlite"));
    expect(recoverCliSupervisor(dir)).toBeUndefined();
    await stopChild(owner);
    const send = () => new CodexCliAdapter().sendMessageWithReceipt(handle, { message: "follow-up" });
    const [first, retry] = await Promise.all([send(), send()]);
    expect(first).toMatchObject({ queued: true, delivered: false });
    expect(retry.message_id).toBe(first.message_id);
    await vi.waitFor(() => expect(readState().status).toBe("completed"), { timeout: 8000 });
    expect(readState()).toMatchObject({ transport: "app-server", thread_id: threadId });
    const delivered = readFileSync(join(root, "delivered"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(delivered).toEqual([expect.objectContaining({ threadId, home: accountHome, effort: "high",
      input: [{ type: "text", text: "follow-up" }], sandboxPolicy: { type: "readOnly" }, approvalPolicy: "never" })]);
    expect(queueEntries().map(entry => entry.status)).toEqual(["completed", "completed"]);
  }, 12000);

  it("restarts an accepted follow-up when the previous outcome was saved before the crash", async () => {
    setupDispatched();
    const handle = appServerFixture();
    writeFileSync(join(dir, "queue", dispatchId + ".json"), JSON.stringify({
      id: dispatchId, job: cliJob(""), initial: false, status: "completed"
    }));
    writeFileSync(join(dir, "queue", "waiting.json"), JSON.stringify({
      id: "waiting", job: cliJob("already accepted"), initial: false, status: "pending"
    }));
    expect((await new CodexCliAdapter().getStatus(handle)).status).toBe("queued");
    await vi.waitFor(() => expect(readState().status).toBe("completed"), { timeout: 8000 });
    expect(JSON.parse(readFileSync(join(root, "delivered"), "utf8"))).toMatchObject({
      threadId, input: [{ type: "text", text: "already accepted" }]
    });
  }, 12000);

  it("issues a fresh receipt after a failed preflight without sending twice", async () => {
    setupDispatched();
    const handle = appServerFixture();
    const adapter = new CodexCliAdapter();
    expect((await adapter.getStatus(handle)).status).toBe("completed");
    rmSync(sessionPath());
    const failed = await adapter.sendMessageWithReceipt(handle, { message: "retry" });
    await vi.waitFor(() => expect(readState().status).toBe("blocked"), { timeout: 8000 });
    expect(existsSync(join(root, "delivered"))).toBe(false);
    writeRollout();
    const retry = await adapter.sendMessageWithReceipt(handle, { message: "retry" });
    expect(retry.message_id).not.toBe(failed.message_id);
    await vi.waitFor(() => expect(readState().status).toBe("completed"), { timeout: 8000 });
    expect(JSON.parse(readFileSync(join(root, "delivered"), "utf8"))).toMatchObject({ threadId, input: [{ type: "text", text: "retry" }] });
  }, 20000);

  it("reuses a receipt accepted before the crash when the sender retries after recovery", () => {
    setupDispatched();
    const job = cliJob("already pending");
    const intervening = join(dir, "queue", "second.json");
    writeFileSync(intervening, JSON.stringify({
      id: "second", job: cliJob("second"), initial: false, status: "pending"
    }));
    writeFileSync(join(dir, "queue", "waiting.json"), JSON.stringify({
      id: "waiting", job, initial: false, status: "pending"
    }));
    expect(recoverCliSupervisor(dir)?.status).toBe("queued");
    // Lose the next supervisor while the same message is still waiting.
    writeFileSync(intervening, JSON.stringify({ ...JSON.parse(readFileSync(intervening, "utf8")), status: "dispatched" }));
    writeRollout("next-turn");
    writeState(dir, { ...readState(), status: "running", turn_id: "second", runtime_turn_id: "next-turn" });
    expect(enqueueCliJob(dir, job, false)).toBe("waiting");
    expect(queueEntries().map(entry => entry.status)).toEqual(["completed", "completed", "pending"]);
  });

  it("restarts a queued supervisor lost after publishing the previous turn", async () => {
    setupDispatched();
    const handle = appServerFixture();
    writeState(dir, { status: "queued", updated_at: new Date(0).toISOString(), thread_id: threadId, transport: "app-server" });
    writeFileSync(join(dir, "queue", dispatchId + ".json"), JSON.stringify({
      id: dispatchId, job: cliJob("queued"), initial: false, status: "pending"
    }));
    await new CodexCliAdapter().getStatus(handle);
    await vi.waitFor(() => expect(readState().status).toBe("completed"), { timeout: 8000 });
    expect(JSON.parse(readFileSync(join(root, "delivered"), "utf8"))).toMatchObject({ threadId, input: [{ type: "text", text: "queued" }] });
  }, 12000);

  it("honors durable cancellation even if a terminal event appears later", () => {
    setupDispatched();
    writeFileSync(join(dir, "cancelled"), "kill");
    expect(recoverCliSupervisor(dir)?.status).toBe("stopped");
    expect(queueEntries()[0]).toMatchObject({ status: "cancelled", job: { prompt: "" } });
    expect(() => enqueueCliJob(dir, cliJob("must not run"), false)).toThrow(/cancelled/);
  });

  it("keeps a mismatched terminal uncertain, rejects extra messages, and retries once evidence matches", () => {
    setupDispatched();
    writeRollout("different-turn");

    const blocked = recoverCliSupervisor(dir);
    expect(blocked).toMatchObject({ status: "blocked", turn_id: dispatchId, runtime_turn_id: runtimeTurn });
    expect(JSON.stringify(blocked?.error)).toContain("terminal rollout evidence");
    expect(queueEntries()[0].status).toBe("dispatched");
    const diagnostic = readState().error;
    expect(() => enqueueCliJob(dir, cliJob("must-not-insert"), false)).toThrow(/terminal rollout evidence/);
    expect(queueEntries()).toHaveLength(1);
    expect(readState()).toMatchObject({ status: "blocked", error: diagnostic });

    writeRollout();
    const recovered = recoverCliSupervisor(dir);
    expect(recovered).toMatchObject({ status: "completed", transport: "app-server", thread_id: threadId });
    expect(queueEntries()[0].status).toBe("completed");
  });

  it("does not accept completion while a rollout writer is active", async () => {
    setupDispatched();
    const writer = await holdWriter(sessionPath());

    const blocked = recoverCliSupervisor(dir);
    expect(blocked).toMatchObject({ status: "blocked", turn_id: dispatchId, runtime_turn_id: runtimeTurn });
    expect(queueEntries()[0].status).toBe("dispatched");
    expect(existsSync(join(dir, "state.json"))).toBe(true);
    await stopChild(writer);

    const recovered = recoverCliSupervisor(dir);
    expect(recovered).toMatchObject({ status: "completed", transport: "app-server", thread_id: threadId });
    expect(queueEntries()[0].status).toBe("completed");
  });
});
