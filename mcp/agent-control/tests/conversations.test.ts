import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createController } from "../src/core/factory.js";
import { CodexAppServerClient } from "../src/adapters/codex-thread-adapter.js";
import { attachWorkerTool } from "../src/tools/attach.js";
import { withMcpCaller } from "../src/core/caller-context.js";
import { callCoordination } from "../src/coordination-client.js";
import { startSharedMcpService } from "../src/mcp-service.js";
import Database from "../src/storage/database.js";

let home: string, db: Database.Database, chamber: Server;
let mcp: Awaited<ReturnType<typeof startSharedMcpService>>, runtime: ReturnType<typeof createController>;
const token = randomBytes(32).toString("hex"), worker = randomUUID(), id = "openchamber:ses_review";
const request = { conversation_id: id, message: "Review the changes", request_key: "release/1:review" };
const clients: Client[] = [];
const deliveries: { id: string; text: string }[] = [];
let loseReceipt: boolean, busy: boolean;

async function start() {
  mcp = await startSharedMcpService({ port: 0, token, createRuntime: () => runtime = createController() });
  writeFileSync(join(home, "mcp-service.json"), JSON.stringify({ port: (mcp.server.address() as AddressInfo).port, token }));
}

async function connect(threadId?: string) {
  const client = new Client({ name: "coordination-client", version: "1" });
  clients.push(client);
  const url = new URL(`http://localhost:${(mcp.server.address() as AddressInfo).port}/mcp`);
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: "Bearer " + token } } }));
  return async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args, ...(threadId ? { _meta: { threadId } } : {}) });
    return JSON.parse((result.content as { text: string }[])[0].text);
  };
}

function addMessage(seq: number, role: "user" | "assistant", text: string, messageId = "msg" + seq) {
  const data = role === "user" ? { text } : { content: [{ type: "text", text }, { type: "tool", text: "hidden" }], finish: "stop" };
  db.prepare("insert into session_message values (?, 'ses_review', ?, ?, ?, ?)").run(messageId, JSON.stringify(data), Date.now(), seq, role);
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "machiya-conversations-"));
  vi.stubEnv("AGENT_CONTROL_HOME", home);
  vi.stubEnv("AGENT_CONTROL_DB", join(home, "state.sqlite"));
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "pi"));
  vi.stubEnv("AGENT_CONTROL_OPENCODE_DB", join(home, "opencode.db"));
  vi.stubEnv("CODEX_THREAD_ID", "");
  db = new Database(join(home, "opencode.db"));
  db.exec(`create table session_v2 (id text primary key, parent_id, title, directory, model, metadata, time_updated,
    time_idle, time_busy, time_suspended, idle_outcome, time_archived);
    create table session_message (id text primary key, session_id, data, time_updated, seq, type)`);
  const model = { providerID: "test", id: "original", variant: "high" };
  for (const session of ["ses_review", "ses_other"]) {
    db.prepare("insert into session_v2 (id, title, directory, model, time_updated) values (?,'Reviewer',?,?,?)")
      .run(session, home, JSON.stringify(model), Date.now() - 10 * 86400_000);
  }
  addMessage(1, "assistant", "Previous answer");
  loseReceipt = false;
  busy = false;
  deliveries.length = 0;
  chamber = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    const ok = (data: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
    if (path === "/api/session/active") return ok(busy ? { ses_review: { type: "running" } } : {});
    if (path === "/api/session/ses_review") return ok({ id: "ses_review", location: { directory: home }, model });
    if (path === "/api/session/ses_review/prompt") {
      const body = await json(req) as typeof deliveries[number];
      deliveries.push(body);
      addMessage(deliveries.length + 1, "user", body.text, body.id);
      if (loseReceipt) return res.destroy();
      return ok({ id: body.id, sessionID: "ses_review", type: "user" });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => chamber.listen(0, "localhost", resolve));
  vi.stubEnv("AGENT_CONTROL_OPENCHAMBER_PORT", String((chamber.address() as AddressInfo).port));
  await start();
});

async function disconnect() {
  await Promise.all(clients.splice(0).map(client => client.close()));
  await mcp.close();
}

afterEach(async () => {
  await disconnect();
  vi.restoreAllMocks();
  chamber.closeAllConnections();
  await new Promise<void>(resolve => chamber.close(() => resolve()));
  db.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function localDesktop(thread: string) {
  const index = new Database(join(home, "state_5.sqlite"));
  index.exec("create table threads(id, source, originator, cwd, rollout_path, updated_at, archived)");
  index.prepare("insert into threads values (?, 'vscode', 'Codex Desktop', ?, '', unixepoch(), 0)").run(thread, home);
  index.close();
  const history = new Database(join(home, "thread_history_1.sqlite"));
  history.exec(`create table thread_turns(thread_id, turn_id, status, started_at, completed_at, rollout_ordinal);
    create table thread_items(thread_id, turn_id, item_type, item_json, rollout_ordinal)`);
  history.prepare("insert into thread_turns values (?, 'turn', 'completed', unixepoch()-2, unixepoch(), 1)").run(thread);
  return history;
}

it("hands off once to Desktop and accepts only its delegated input and matching public reply", async () => {
  const thread = randomUUID(), history = localDesktop(thread);
  try {
    const call = await connect();
    const input = { ...request, conversation_id: "codex:" + thread };
    const prepared = await call("conversation_prepare", input);
    expect(prepared).toMatchObject({ status: "prepared", reused: false, handoff: { threadId: thread } });
    expect(Object.keys(prepared.handoff).sort()).toEqual(["prompt", "threadId"]);
    for (const method of ["conversation_prepare", "conversation_send"]) {
      const reused = await call(method, input);
      expect(reused).toMatchObject({ reused: true, request_id: prepared.request_id });
      expect(reused.handoff).toBeUndefined();
    }
    const wait = () => call("conversation_wait", { request_key: request.request_key, timeout_ms: 0 });
    const add = history.prepare("insert into thread_items values (?,?,?,?,?)");
    const prompt = prepared.handoff.prompt;
    add.run(thread, "copy", "userMessage", JSON.stringify({ content: [{ type: "text", text: prompt }] }), 1);
    add.run(thread, "copy", "agentMessage", JSON.stringify({ text: "Wrong answer", phase: "final_answer" }), 2);
    expect((await wait()).status).toBe("prepared");
    const output = `<codex_delegation>\n  <source_thread_id>${randomUUID()}</source_thread_id>\n  <input>${prompt}</input>\n</codex_delegation>`;
    add.run(thread, "turn", "functionCallOutput", JSON.stringify({ namespace: "codex_app", name: "send_message_to_thread", output }), 3);
    add.run(thread, "other", "agentMessage", JSON.stringify({ text: "Unrelated" }), 4);
    expect(await wait()).toMatchObject({ status: "delivered", turn_id: "turn" });
    add.run(thread, "turn", "agentMessage", JSON.stringify({ text: "Verified", phase: "final_answer" }), 5);
    expect(await wait()).toMatchObject({ status: "completed", reply: "Verified" });
    const read = await call("conversation_read", { conversation_id: input.conversation_id });
    expect(JSON.stringify(read.messages)).not.toContain("codex_delegation");
  } finally { history.close(); }
});

it("keeps a remote attachment separate from a local thread with the same UUID, even when disconnected", async () => {
  const thread = randomUUID(), history = localDesktop(thread);
  history.prepare("insert into thread_items values (?, 'turn', 'agentMessage', ?, 1)").run(thread, JSON.stringify({ text: "Local" }));
  history.close();
  const call = await connect();
  vi.stubEnv("AGENT_CONTROL_ADMIN_KEY", "test-admin");
  mkdirSync(join(home, "sessions"));
  writeFileSync(join(home, "sessions", `rollout-${thread}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: thread, source: "vscode", cwd: home } }) + "\n");
  vi.spyOn(CodexAppServerClient.prototype, "initialize").mockResolvedValue();
  const owner = vi.spyOn(CodexAppServerClient.prototype, "request").mockResolvedValue({ thread: {
    id: thread, status: { type: "idle" }, turns: [{ id: "remote-turn", status: "completed", items: [
      { type: "agentMessage", text: "Remote" }, { type: "agentMessage", text: "Private", private: true },
      { type: "commandExecution", text: "Command output" }
    ] }]
  } });
  const attached = await withMcpCaller({ threadId: worker }, () => attachWorkerTool(runtime.controller, {
    thread_id: thread, title: "Remote", server: "ws://localhost:57124" }));
  expect(attached.agent.backend_handle?.remote_session).toBe(true);
  const page = await call("conversation_list", { query: thread });
  expect(page.total).toBe(2);
  const remote = page.conversations.find((item: { name: string }) => item.name === "Remote");
  expect(remote.conversation_id).not.toContain("localhost");
  const read = (conversation_id: string) => call("conversation_read", { conversation_id });
  expect((await read("codex:" + thread)).messages).toEqual([{ role: "assistant", text: "Local" }]);
  expect((await read(remote.conversation_id)).messages).toEqual([{ role: "assistant", text: "Remote" }]);
  owner.mockRejectedValue(new Error("Disconnected"));
  expect(await read(remote.conversation_id)).toMatchObject({ has_transcript: false, messages: [] });
});

it("keeps profiles on one endpoint separate and never reports a failed remote turn's partial text as a reply", async () => {
  const call = await connect(), thread = randomUUID();
  const { store } = runtime;
  const runId = store.createRun({ title: "Test" }).run_id;
  for (const title of ["First", "Second"]) {
    store.createAgent({ runId, backend: "codex-session", title, status: "completed",
      backendHandle: { thread_id: thread, remote_session: true, app_server_url: "wss://remote.invalid", auth_token_file: join(home, title) } });
    writeFileSync(join(home, title), "synthetic");
  }
  const page = await call("conversation_list", { query: thread });
  expect(page.total).toBe(2);
  const target = page.conversations[0].conversation_id;
  expect(target).not.toContain(home);
  let prompt: string | undefined;
  vi.spyOn(CodexAppServerClient.prototype, "initialize").mockResolvedValue();
  vi.spyOn(CodexAppServerClient.prototype, "request").mockImplementation(async (method, params) => {
    if (method === "turn/start") {
      prompt = (params as { input: { text: string }[] }).input[0].text;
      return { turn: { id: "latest" } };
    }
    return { thread: { id: thread, status: { type: "idle" }, turns: prompt ? [{ id: "latest", status: "failed", items: [
      { type: "userMessage", content: [{ type: "text", text: prompt }] }, { type: "agentMessage", text: "Incomplete" }
    ] }] : [{ id: "old", status: "completed" }] } };
  });
  const receipt = await call("conversation_send", { ...request, conversation_id: target });
  expect(receipt.status).toBe("accepted");
  const result = await call("conversation_wait", { request_key: request.request_key, timeout_ms: 0 });
  expect(result).toMatchObject({ status: "failed", turn_id: "latest" });
  expect(result.reply).toBeUndefined();
});

it("finds historical namesakes in either office without a Codex identity and reads only public text", async () => {
  const call = await connect();
  expect(await call("office_company_list")).toEqual({ companies: [] });
  await call("conversation_list");
  for (const [name, chat] of [["North", id], ["South", "openchamber:ses_other"]]) {
    const company = { id: randomUUID(), name, repo: home, departments: [{ id: randomUUID(), name: "QA" }] };
    runtime.store.db.prepare("insert into office_companies values (?,1,?)").run(company.id, JSON.stringify(company));
    runtime.store.db.prepare("insert into chat_locations values (?,?,?)").run(chat, company.id, company.departments[0].id);
  }
  const both = await call("conversation_list", { query: "reviewer", limit: 1 });
  expect(both).toMatchObject({ total: 2, next_offset: 1 });
  expect(await call("conversation_list", { company: "north", department: "QA" })).toMatchObject({
    total: 1, conversations: [{ conversation_id: id, company: "North", department: "QA", harness: "openchamber" }]
  });
  expect(await call("conversation_read", { conversation_id: id, check_delivery: true })).toMatchObject({
    messages: [{ role: "assistant", text: "Previous answer" }], delivery: { available: true }
  });
  expect(await call("conversation_send", { ...request, conversation_id: "Reviewer" })).toMatchObject({ reason: "not_found" });
  expect(deliveries).toEqual([]);
});

it("lets a former worker coordinate alongside another client without granting operator powers or dispatching twice", async () => {
  const run = runtime.controller.createRun({ title: "Worker run", repoDir: home });
  const agent = runtime.controller.registerAgent({ runId: run.run_id, backend: "codex-thread", role: "worker", title: "Worker",
    status: "completed", backendHandle: { thread_id: worker } });
  const first = await connect(worker), second = await connect();
  expect(await first("office_company_list")).toEqual({ companies: [] });
  expect(await first("office_company_create")).toMatchObject({ reason: "auth_required" });
  expect(await first("widget_actions_list")).toMatchObject({ reason: "auth_required" });
  const results = await Promise.all([first("conversation_send", request), second("conversation_send", request)]);
  expect(results.map(r => r.reused).sort()).toEqual([false, true]);
  expect(results[0].request_id).toBe(results[1].request_id);
  expect(deliveries).toHaveLength(1);
  expect(deliveries[0].text).toContain(request.message);
  expect(runtime.controller.getAgent(agent.agent_id)).toMatchObject({ role: "worker", status: "completed", run_id: run.run_id });
  expect(await first("conversation_wait", { request_key: request.request_key, timeout_ms: 0 })).toMatchObject({ status: "delivered" });
  addMessage(3, "assistant", "Review ready");
  addMessage(4, "user", "Another conversation");
  addMessage(5, "assistant", "Other result");
  for (const call of [first, second]) {
    expect(await call("conversation_wait", { request_key: request.request_key, timeout_ms: 0 }))
      .toMatchObject({ status: "completed", reply: "Review ready" });
  }
});

it("reconciles an unconfirmed dispatch after service restart without replay or substituting a later reply", async () => {
  loseReceipt = true;
  const call = await connect();
  const receipt = await call("conversation_send", request);
  expect(receipt).toMatchObject({ status: "uncertain", reused: false });
  await disconnect();
  await start();
  const other = await connect();
  expect(await other("conversation_send", request)).toMatchObject({ request_id: receipt.request_id, reused: true });
  expect(await other("conversation_send", { ...request, message: "Different" })).toMatchObject({ reason: "conflict" });
  expect(deliveries).toHaveLength(1);
  addMessage(3, "user", "New request");
  addMessage(4, "assistant", "Unrelated reply");
  const result = await other("conversation_wait", { request_key: request.request_key, timeout_ms: 0 });
  expect(result).toMatchObject({ status: "superseded" });
  expect(result.reply).toBeUndefined();
});

it("rejects overrides and busy targets before reserving a request", async () => {
  const call = await connect();
  expect(await call("conversation_send", { ...request, model: "different" })).toHaveProperty("error");
  busy = true;
  expect(await call("conversation_send", request)).toMatchObject({ reason: "backend_unavailable" });
  expect(await call("conversation_wait", { request_key: request.request_key, timeout_ms: 0 })).toMatchObject({ reason: "not_found" });
  expect(deliveries).toEqual([]);
});

it("binds the local client to the selected installation before posting a message", async () => {
  expect(await callCoordination("office_company_list", {})).toEqual({ companies: [] });
  vi.stubEnv("MACHIYA_DB", join(home, "another.sqlite"));
  await expect(callCoordination("conversation_send", request)).rejects.toMatchObject({ reason: "conflict" });
  expect(deliveries).toEqual([]);
});
