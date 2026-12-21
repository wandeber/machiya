import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request } from "node:http";
import { json as readJson } from "node:stream/consumers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { AgentController } from "../src/core/controller.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";
import { createDefaultAdapterRegistry } from "../src/adapters/registry.js";
import { startSharedMcpService } from "../src/mcp-service.js";

let directory: string, runtime: Awaited<ReturnType<typeof startSharedMcpService>>, controller: AgentController;
const clients: Array<{ client: Client; transport: StreamableHTTPClientTransport }> = [];
const token = "a".repeat(64), headers = { Authorization: `Bearer ${token}` };
let url: URL;
beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "ac-shared-http-"));
  vi.stubEnv("AGENT_CONTROL_HOME", directory); vi.stubEnv("AGENT_CONTROL_ADMIN_KEY", "fixture-admin");
  vi.stubEnv("CODEX_THREAD_ID", "");
  runtime = await startSharedMcpService({ port: 0, token, createRuntime: () => {
    const store = new SqliteStore(join(directory, "state.sqlite"));
    controller = new AgentController(store, createDefaultAdapterRegistry()); return { controller, store };
  } });
  url = new URL(`http://localhost:${(runtime.server.address() as { port: number }).port}/mcp`);
});
afterEach(async () => {
  for (const { client, transport } of clients.splice(0)) { await transport.terminateSession().catch(() => {}); await client.close(); }
  await runtime.close(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(directory, { recursive: true, force: true });
});
async function connect() {
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
  const client = new Client({ name: "shared-http-fixture", version: "1" });
  clients.push({ client, transport }); await client.connect(transport); return { client, transport };
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!check()) { if (Date.now() > deadline) throw new Error("Condition not reached"); await new Promise(resolve => setTimeout(resolve, 10)); }
}
it("exports safe backend query annotations through the shared MCP SDK transport", async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  expect(tools.find(tool => tool.name === "backend_list")?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
  expect(tools.find(tool => tool.name === "worker_launch")?.annotations).toBeUndefined();
  expect((await client.callTool({ name: "backend_list", arguments: {} })).isError).not.toBe(true);
});
it("launches and continues an OpenChamber worker through MCP, tracking V2 execution and transcript", async () => {
  let session: any;
  let active = false;
  let outcome: string | undefined;
  const messages: any[] = [];
  const chamber = createServer(async (req, res) => {
    const path = new URL(req.url!, "http://localhost").pathname;
    const json = (data: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
    if (path === "/session/status") return res.writeHead(200, { "content-type": "text/html" }).end("<!doctype html>");
    if (path === "/api/session/active") return json(active ? { [session.id]: { type: "running" } } : {});
    if (path === `/api/session/${session?.id}`) return json({ ...session, outcome });
    if (path === `/api/session/${session?.id}/message`) return json([...messages].reverse());
    if (path === `/api/session/${session?.id}/interrupt`) {
      active = false; outcome = "interrupted";
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ interrupted: true }));
    }
    if (req.method === "POST") {
      const body = await readJson(req) as any;
      if (path === "/api/session") { session = body; return json(session); }
      if (path === `/api/session/${session?.id}/prompt`) {
        active = true;
        messages.push({ type: "user", id: body.id, text: body.text, time: { created: 1 } });
        return json({ id: body.id, sessionID: session.id, type: "user" });
      }
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => chamber.listen(0, "localhost", resolve));
  try {
    const server = `http://localhost:${(chamber.address() as { port: number }).port}`;
    const { client } = await connect();
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const content = (result.content as Array<{ type: string; text?: string }>).find(item => item.type === "text");
      return result.structuredContent ?? JSON.parse(content!.text!);
    };
    const launch = await call("worker_launch", { backend: "opencode-server", server, model: "softec-ai-lab/yoda", reasoning_effort: "high",
      title: "Yoda test", repo_dir: realpathSync(directory), prompt: "First request", requester_thread_id: "chat-test", watch: false });
    const agent_id = launch.agent_id;
    expect(session).toMatchObject({ title: "Yoda test", model: { providerID: "softec-ai-lab", id: "yoda", variant: "high" },
      location: { directory: realpathSync(directory) }, metadata: { agentControlAgentId: agent_id, agentControlRunId: launch.run_id } });
    expect(messages[0].text).toContain("First request");
    expect(await call("agent_status", { agent_id })).toMatchObject({ status: "running" });
    messages.push({ type: "assistant", id: "msg_response", time: { created: 2, completed: 3 }, content: [{ type: "text", text: "First answer" }] },
      { type: "idle", id: "msg_idle", outcome: "succeeded", time: { created: 3 } });
    active = false; outcome = "succeeded";
    expect(await call("agent_status", { agent_id })).toMatchObject({ status: "completed" });
    const transcript = await call("agent_read_latest", { agent_id, limit: 10 });
    expect(transcript).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "user", text: expect.stringContaining("First request") }),
      expect.objectContaining({ role: "assistant", text: "First answer" })
    ]));
    await call("agent_send_message", { agent_id, message: "Second request" });
    expect(messages.at(-1)?.text).toBe("Second request");
    expect(await call("agent_status", { agent_id })).toMatchObject({ status: "running" });
    await call("agent_stop", { agent_id });
    expect(active).toBe(false);
  } finally {
    await new Promise<void>(resolve => { chamber.close(() => resolve()); chamber.closeAllConnections(); });
  }
});
it("serves three chats with overlapping request IDs and isolated console ownership", async () => {
  const group = await Promise.all([connect(), connect(), connect()]);
  expect(runtime.sessionCount).toBe(3);
  const results = await Promise.all(group.map(({ client }) => client.callTool({ name: "backend_list", arguments: {} })));
  expect(results.every(result => !result.isError)).toBe(true);
  const opened = await group[0].client.callTool({ name: "open_agent_control_console", arguments: { screen: "flows" }, _meta: { threadId: "chat-a" } });
  const panel = (opened.structuredContent as any).console.panel_id;
  for (const meta of [{ threadId: "chat-b" }, undefined]) {
    const stolen = await group[1].client.callTool({ name: "agent_control_console_flows", arguments: { panel_id: panel }, ...(meta ? { _meta: meta } : {}) });
    expect(stolen.isError).toBe(true);
  }
  for (const { transport } of group) await transport.terminateSession();
  expect(runtime.sessionCount).toBe(0);
  const next = await connect(); expect((await next.client.listTools()).tools.length).toBeGreaterThan(80);
  expect(runtime.sessionCount).toBe(1);
});
it.each(["POST disconnect", "session close"])("handles %s without disposing another chat or the shared controller", async ending => {
  const first = await connect(), second = await connect();
  const run = controller.createRun({ title: "Long wait", adminKey: "fixture-admin" });
  controller.registerAgent({ runId: run.run_id, title: "Worker", backend: "manual", status: "running", backendHandle: { status: "running" } });
  const observer = controller.observeRun({ runId: run.run_id, threadId: "chat-a", adminKey: "fixture-admin" });
  const post = (session: string, signal: AbortSignal) => fetch(url, { method: "POST", signal,
    headers: { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "mcp-session-id": session },
    body: JSON.stringify({ jsonrpc: "2.0", id: 100, method: "tools/call", params: { name: "run_wait", arguments: observer.wait_contract.arguments } })
  }).then(response => response.text());
  const a = new AbortController(), b = new AbortController();
  const pendingA = post(first.transport.sessionId!, a.signal).catch(error => error.name);
  const pendingB = post(second.transport.sessionId!, b.signal).catch(error => error.name);
  await until(() => runtime.activeCalls === 2);
  if (ending === "POST disconnect") { a.abort(); expect(await pendingA).toBe("AbortError"); }
  else { await first.transport.terminateSession(); await pendingA; }
  await until(() => runtime.activeCalls === 1);
  expect((await second.client.callTool({ name: "backend_list", arguments: {} })).isError).not.toBe(true);
  expect(controller.getRun(run.run_id).title).toBe("Long wait");
  b.abort(); await pendingB; await until(() => runtime.activeCalls === 0);
});
it("rejects invalid credentials and browser/rebinding requests before creating a session", async () => {
  expect((await fetch(url)).status).toBe(401);
  expect((await fetch(url, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
  expect((await fetch(url, { headers: { ...headers, Origin: "https://other.example" } })).status).toBe(403);
  const rebinding = await new Promise<number | undefined>((resolve, reject) => {
    // Undici normalizes Host; send the actual hostile header through Node HTTP.
    const outgoing = request(url, { headers: { ...headers, Host: "other.example" } }, response => { response.resume(); resolve(response.statusCode); });
    outgoing.on("error", reject); outgoing.end();
  });
  expect(rebinding).toBe(403);
  expect(runtime.sessionCount).toBe(0);
});
it("fails a duplicate start before initializing a second controller", async () => {
  const createRuntime = vi.fn();
  await expect(startSharedMcpService({ port: Number(url.port), token, createRuntime })).rejects.toMatchObject({ code: "EADDRINUSE" });
  expect(createRuntime).not.toHaveBeenCalled();
});
it("keeps serving foreground chats when Codex retains background connections", async () => {
  await Promise.all(Array.from({ length: 17 }, () => connect()));
  const foreground = await connect();
  expect(runtime.sessionCount).toBe(18);
  expect((await foreground.client.callTool({ name: "backend_list", arguments: {} })).isError).not.toBe(true);
});
it("preserves connected idle chats and reaps only abandoned sessions", async () => {
  await runtime.close();
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  runtime = await startSharedMcpService({ port: 0, token, createRuntime: () => {
    const store = new SqliteStore(join(directory, "idle.sqlite"));
    controller = new AgentController(store, createDefaultAdapterRegistry()); return { controller, store };
  } });
  url = new URL(`http://localhost:${(runtime.server.address() as { port: number }).port}/mcp`);
  const active = await connect(); await until(() => runtime.streamCount === 1);
  await vi.advanceTimersByTimeAsync(31 * 60_000);
  expect(runtime.sessionCount).toBe(1);
  expect((await active.client.callTool({ name: "backend_list", arguments: {} })).isError).not.toBe(true);
  await active.client.close(); await until(() => runtime.streamCount === 0);
  await vi.advanceTimersByTimeAsync(31 * 60_000);
  expect(runtime.sessionCount).toBe(0);
});
it("drains a retiring session before closing the shared store", async () => {
  const { client, transport } = await connect();
  let release!: (messages: []) => void;
  vi.spyOn(controller, "readLatest").mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const dispose = vi.spyOn(controller, "dispose");
  const pending = client.callTool({ name: "agent_read_latest", arguments: { agent_id: "fixture" } }).catch(() => undefined);
  await until(() => runtime.activeCalls === 1);
  await transport.terminateSession(); expect(runtime.sessionCount).toBe(0);
  let closed = false; const closing = runtime.close().then(() => { closed = true; });
  await new Promise(resolve => setImmediate(resolve));
  expect(closed).toBe(false); expect(dispose).not.toHaveBeenCalled();
  release([]); await closing; await client.close(); await pending;
  expect(dispose).toHaveBeenCalledTimes(1);
});
