import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UriTemplate } from "@modelcontextprotocol/sdk/shared/uriTemplate.js";
import Database from "../src/storage/database.js";
import { assertPiToolApproval, authorizePiControlCall, brokerResourceUri, brokerToolFingerprint, startPiMcpBroker, type BrokerTool, type PiWorkerPrincipal } from "../src/adapters/pi-mcp-broker.js";

let root: string, principal: PiWorkerPrincipal;
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-broker-"));
  principal = { agent_id: "worker", run_id: "own-run", db_path: join(root, "state.sqlite"), token: "private-worker-token", flow_instance_id: "own-flow", step_instance_id: "own-step" };
  const db = new Database(principal.db_path);
  db.exec("create table agents(agent_id text,run_id text,unregistered_at text);create table user_questions(question_id text,agent_id text,run_id text);create table flow_instances(flow_instance_id text,run_id text);create table flow_step_instances(step_instance_id text,flow_instance_id text,agent_id text);");
  db.prepare("insert into agents values (?,?,NULL)").run("worker", "own-run");
  db.prepare("insert into user_questions values (?,?,?)").run("own-question", "worker", "own-run");
  db.prepare("insert into user_questions values (?,?,?)").run("other-question", "other-worker", "other-run");
  db.prepare("insert into flow_instances values (?,?)").run("own-flow", "own-run");
  db.prepare("insert into flow_step_instances values (?,?,?)").run("own-step", "own-flow", "worker");
  db.close();
});
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); rmSync(root, { recursive: true, force: true }); });
function tool(name = "safe_probe", config = {}, annotations = { readOnlyHint: true }): BrokerTool {
  return { name, original_name: name, server: "selected", definition: { name, inputSchema: { type: "object", properties: {} }, annotations }, config };
}

it.each(["prompt", "reject", "deny", "unknown"])("never dispatches a raw tool protected by %s approval", mode => {
  expect(() => assertPiToolApproval(tool("protected", { approval_mode: mode }))).toThrow(/approval|policy/);
});
it("requires explicit approval for writes and preserves disabled/destructive policies", () => {
  expect(() => assertPiToolApproval(tool("write", {}, { readOnlyHint: false }))).toThrow(/approval/);
  expect(() => assertPiToolApproval(tool("write", { approval_mode: "approve" }, { readOnlyHint: false }))).not.toThrow();
  expect(() => assertPiToolApproval(tool("write", { approval_mode: "approve", enabled: false }))).toThrow(/disabled/);
  expect(() => assertPiToolApproval(tool("write", { approval_mode: "approve", destructive_enabled: false }, { readOnlyHint: false }))).toThrow(/destructive/);
});
it("binds question/run/flow/step scope and rejects model-supplied authority", () => {
  expect(authorizePiControlCall(principal, "question_get", { question_id: "own-question" })).toEqual({ question_id: "own-question", agent_token: principal.token });
  for (const args of [{ question_id: "other-question" }, { question_id: "own-question", agent_token: principal.token }, { question_id: "own-question", _meta: { threadId: "operator" } }]) expect(() => authorizePiControlCall(principal, "question_get", args)).toThrow();
  expect(() => authorizePiControlCall(principal, "question_list", { run_id: "other-run" })).toThrow(/another run/);
  expect(() => authorizePiControlCall(principal, "flow_step_report", { step_instance_id: "another-step" })).toThrow(/assigned flow step/);
  expect(() => authorizePiControlCall(principal, "worker_launch", {})).toThrow(/not available/);
  expect(() => authorizePiControlCall(principal, "permission_decide", {})).toThrow(/not available/);
  expect(() => authorizePiControlCall(principal, "question_answer", {})).toThrow(/not available/);
  expect(authorizePiControlCall(principal, "inbox_send", { text: "Which cut?" })).toMatchObject({ agent_token: principal.token });
  const followUp = { conversation_id: "openchamber:ses_review", request_key: "review", message: "Ready?" };
  expect(authorizePiControlCall(principal, "conversation_send", followUp)).toEqual(followUp);
  expect(() => authorizePiControlCall(principal, "conversation_send", { ...followUp, threadId: "operator" })).toThrow();
  expect(() => authorizePiControlCall(principal, "office_department_configure", {})).toThrow(/not available/);
  for (const name of ["inbox_list", "inbox_reply"]) expect(() => authorizePiControlCall(principal, name, {})).toThrow(/not available/);
});
it.each(["validation_run", "snapshot_artifact", "prepare_plan"])("blocks flow_evidence.%s outside the Pi process sandbox", operation => {
  expect(() => authorizePiControlCall(principal, "flow_evidence", { flow_instance_id: "own-flow", request: { operation, path: "secret" } })).toThrow(/outside its process sandbox/);
});

it("enforces scoped authority and approval at the actual HTTP call boundary", async () => {
  const downstream = vi.fn(async () => ({ content: [{ type: "text", text: "ok" }] }));
  const question = { ...tool("question_get"), server: "agent_control", control: true };
  const protectedTool = tool("needs_confirmation", { approval_mode: "prompt" });
  const broker = await startPiMcpBroker({ tools: [question, protectedTool], principal, call: downstream });
  cleanups.push(() => broker.close());
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(broker.url), { requestInit: { headers: { Authorization: `Bearer ${broker.token}` } } }));
  cleanups.push(() => client.close());
  expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["question_get", "needs_confirmation"]);
  expect((await client.callTool({ name: "needs_confirmation", arguments: {} })).isError).toBe(true);
  expect((await client.callTool({ name: "question_get", arguments: { question_id: "other-question" } })).isError).toBe(true);
  expect((await client.callTool({ name: "question_get", arguments: { question_id: "own-question" }, _meta: { threadId: "spoofed" } })).isError).toBe(true);
  expect(downstream).not.toHaveBeenCalled();
  expect((await client.callTool({ name: "question_get", arguments: { question_id: "own-question" } })).isError).not.toBe(true);
  expect(downstream).toHaveBeenCalledWith(question, { question_id: "own-question", agent_token: principal.token });
  expect((await fetch(broker.url, { method: "POST", body: "{}" })).status).toBe(401);
});

it("round-trips resource template query operators and encoded path values", async () => {
  const read = vi.fn(async (_server: string, uri: string) => ({ contents: [{ uri, text: "resource" }] }));
  const broker = await startPiMcpBroker({ tools: [], principal, call: vi.fn(), resources: [{ server: "docs", definition: { uri: "ui://panel", name: "UI", mimeType: "text/html" } }],
    templates: ["docs://items/{id}", "docs://search{?name}"].map(uriTemplate => ({ server: "docs", definition: { uriTemplate, name: uriTemplate } })), readResource: read });
  cleanups.push(() => broker.close());
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(broker.url), { requestInit: { headers: { Authorization: `Bearer ${broker.token}` } } }));
  cleanups.push(() => client.close());
  const templates = (await client.listResourceTemplates()).resourceTemplates;
  for (const [template, values, expected] of [[templates[0]!.uriTemplate, { id: "a/b" }, "docs://items/a%2Fb"], [templates[1]!.uriTemplate, { name: "hello world" }, "docs://search?name=hello%20world"]] as const) {
    const uri = new UriTemplate(template).expand(values);
    await client.readResource({ uri });
    expect(read).toHaveBeenLastCalledWith("docs", expected);
  }
  await expect(client.readResource({ uri: brokerResourceUri("docs", "ui://panel") })).rejects.toThrow(/UI/);
  await expect(client.readResource({ uri: brokerResourceUri("docs", "docs://items/one/other") })).rejects.toThrow(/not selected/);
  await expect(client.readResource({ uri: brokerResourceUri("other", "docs://search?name=bad") })).rejects.toThrow(/not selected/);
});

it("canonicalizes catalog order and object keys while retaining schema and policy changes", () => {
  const a = tool("first", { enabled: true, approval_mode: "auto" });
  const b = tool("second", { approval_mode: "approve", enabled: true });
  const permuted = { ...a, config: { approval_mode: "auto", enabled: true }, definition: { annotations: a.definition.annotations, inputSchema: a.definition.inputSchema, name: a.definition.name } };
  expect(brokerToolFingerprint([a, b])).toBe(brokerToolFingerprint([b, permuted]));
  expect(brokerToolFingerprint([a, b])).not.toBe(brokerToolFingerprint([a, { ...b, config: { ...b.config, approval_mode: "prompt" } }]));
  expect(brokerToolFingerprint([a, b])).not.toBe(brokerToolFingerprint([a, { ...b, definition: { ...b.definition, inputSchema: { type: "object", required: ["new"] } } }]));
});
