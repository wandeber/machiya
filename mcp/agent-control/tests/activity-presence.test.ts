import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActivityMonitor } from "../src/activity/monitor.js";
import { startControlServer } from "../src/control-server.js";
import { PermissionRequests } from "../src/core/permission-requests.js";
import Database from "../src/storage/database.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "activity-presence-"));
  vi.stubEnv("AGENT_CONTROL_HOME", home);
  vi.stubEnv("AGENT_CONTROL_DB", join(home, "state.sqlite"));
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "pi-sessions"));
  vi.stubEnv("AGENT_CONTROL_OPENCODE_DB", join(home, "opencode.db"));
  vi.stubEnv("AGENT_CONTROL_OPENCHAMBER_PORT", "0");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function nativeThreads() {
  const index = new Database(join(home, "state_5.sqlite"));
  const turns = new Database(join(home, "thread_history_1.sqlite"));
  index.exec(`create table threads(id, source, originator, name, cwd, rollout_path, updated_at, archived);
    create table thread_spawn_edges(parent_thread_id, child_thread_id);
    insert into threads values ('parent','exec','Codex Desktop','Owner','/repo','',unixepoch(),0),
      ('child','subagent',null,null,'/repo','',unixepoch(),0);
    insert into thread_spawn_edges values ('parent','child')`);
  turns.exec(`create table thread_turns(thread_id, status, started_at, completed_at, rollout_ordinal);
    insert into thread_turns values ('parent','completed',1,2,1),
      ('child','interrupted',unixepoch()-40,unixepoch()-30,1)`);
  return { index, turns };
}

it("persists explicit presence without hiding active descendants and reveals real later work", async () => {
  const { index, turns } = nativeThreads();
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    const monitor = new ActivityMonitor(store);
    expect((await monitor.snapshot()).items.find(item => item.id === "codex:child")).toMatchObject({
      state: "paused", parentId: "codex:parent"
    });

    const first = await monitor.withdraw("codex:child");
    expect(first).toMatchObject({ conversationId: "codex:child", alreadyWithdrawn: false });
    expect(await monitor.withdraw("codex:child")).toMatchObject({ alreadyWithdrawn: true });
    expect((await monitor.snapshot()).items.find(item => item.id === "codex:child")).toMatchObject({ withdrawnAt: expect.any(Number) });
    expect((await monitor.snapshot(true)).items.find(item => item.id === "codex:child")).toMatchObject({
      state: "paused", parentId: "codex:parent", withdrawnAt: expect.any(Number)
    });
    await expect(new ActivityMonitor(store).withdraw("codex:child")).resolves.toMatchObject({ alreadyWithdrawn: true });

    turns.prepare("insert into thread_turns values ('child','inProgress',unixepoch(),null,2)").run();
    expect((await monitor.snapshot()).items.find(item => item.id === "codex:child")).toMatchObject({ state: "working" });
    expect(store.getActivityPresence("codex:child")).toBeNull();

    await expect(monitor.withdraw("codex:child")).rejects.toMatchObject({ code: "active" });
    expect(store.getActivityPresence("codex:child")).toBeNull();

    await monitor.withdraw("codex:parent");
    const active = await monitor.snapshot();
    expect(active.items.map(item => item.id)).toContain("codex:child");
    expect(active.items.find(item => item.id === "codex:parent")).toMatchObject({ withdrawnAt: expect.any(Number) });
    expect((await monitor.snapshot(true)).items.map(item => item.id)).toEqual(expect.arrayContaining(["codex:parent", "codex:child"]));
  } finally { index.close(); turns.close(); store.close(); }
});

it("keeps managed conversations and their records when presence is withdrawn", async () => {
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    const run = store.createRun({ title: "Archive only" });
    const waiting = store.createAgent({ runId: run.run_id, backend: "manual", title: "Generic waiter", role: "worker", status: "waiting_for_input" });
    const monitor = new ActivityMonitor(store);
    expect((await monitor.snapshot()).items.find(item => item.agentId === waiting.agent_id)?.state).toBe("waiting");
    await expect(monitor.withdraw(`control:${waiting.agent_id}`)).rejects.toMatchObject({ code: "pending" });
    const flagged = store.createAgent({ runId: run.run_id, backend: "manual", title: "Flagged waiter", role: "worker", status: "waiting_for_input",
      backendHandle: { recoverable_interrupt: true } });
    expect((await monitor.snapshot()).items.find(item => item.agentId === flagged.agent_id)?.state).toBe("waiting");
    const agent = store.createAgent({ runId: run.run_id, backend: "codex-session", title: "Stopped worker", role: "worker", status: "stopped" });
    await monitor.withdraw(`control:${agent.agent_id}`);
    expect(store.getAgent(agent.agent_id)).toMatchObject({ agent_id: agent.agent_id, unregistered_at: null });
    expect((await monitor.snapshot()).items.find(item => item.agentId === agent.agent_id)).toMatchObject({ withdrawnAt: expect.any(Number) });
    expect((await monitor.snapshot(true)).items.find(item => item.agentId === agent.agent_id)?.withdrawnAt).toEqual(expect.any(Number));
    store.updateAgent(agent.agent_id, { backendHandle: { thread_id: "stable-native-conversation" } });
    expect((await monitor.snapshot()).items.find(item => item.agentId === agent.agent_id)).toMatchObject({ withdrawnAt: expect.any(Number) });
    expect((await monitor.snapshot(true)).items.find(item => item.agentId === agent.agent_id)?.withdrawnAt).toEqual(expect.any(Number));
    store.db.prepare("update agents set status='running', work_revision=work_revision+1 where agent_id=?").run(agent.agent_id);
    expect((await monitor.snapshot()).items.find(item => item.agentId === agent.agent_id)).toMatchObject({ state: "working" });
    expect(store.getActivityPresence(`control:${agent.agent_id}`)).toBeNull();
  } finally { store.close(); }
});

it("requires the configured console origin and exposes idempotent native withdrawal without deleting history", async () => {
  const { index, turns } = nativeThreads();
  index.close();
  turns.close();
  const origin = "http://localhost:3766";
  const server = await startControlServer({ host: "localhost", port: 0, uiOrigin: origin });
  const endpoint = `http://localhost:${(server.server.address() as AddressInfo).port}/api/control/activity/presence`;
  const dismiss = (headers: Record<string, string> = {}) => fetch(endpoint, {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ action: "dismiss", conversation_id: "codex:child" })
  });
  try {
    expect((await dismiss()).status).toBe(403);
    const first = await dismiss({ origin });
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ conversationId: "codex:child", alreadyWithdrawn: false });
    expect(await (await dismiss({ origin })).json()).toMatchObject({ conversationId: "codex:child", alreadyWithdrawn: true });
    const base = endpoint.slice(0, -"/presence".length);
    expect((await (await fetch(base, { headers: { origin } })).json()).items)
      .toContainEqual(expect.objectContaining({ id: "codex:child", withdrawnAt: expect.any(Number) }));
    expect((await (await fetch(`${base}?history=all`, { headers: { origin } })).json()).items)
      .toContainEqual(expect.objectContaining({ id: "codex:child", withdrawnAt: expect.any(Number) }));
    const turnWriter = new Database(join(home, "thread_history_1.sqlite"));
    try { turnWriter.prepare("insert into thread_turns values ('child','inProgress',unixepoch(),null,2)").run(); }
    finally { turnWriter.close(); }
    const active = await dismiss({ origin });
    expect(active.status).toBe(409);
    expect(await active.json()).toMatchObject({ code: "active" });
    expect((await (await fetch(base, { headers: { origin } })).json()).items)
      .toContainEqual(expect.objectContaining({ id: "codex:child", state: "working" }));
    const check = new Database(join(home, "state_5.sqlite"), { readonly: true });
    try { expect(check.prepare("select count(*) as count from threads where id = 'child'").get()).toMatchObject({ count: 1 }); }
    finally { check.close(); }
  } finally { await server.close(); }
});
