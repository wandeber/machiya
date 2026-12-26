import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startControlServer } from "../src/control-server.js";
import Database from "../src/storage/database.js";

const origin = "http://localhost:3766";
let home: string, url: string, app: Awaited<ReturnType<typeof startControlServer>>;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "chat-"));
  vi.stubEnv("AGENT_CONTROL_HOME", home);
  vi.stubEnv("AGENT_CONTROL_DB", join(home, "state.sqlite"));
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", home);
  vi.stubEnv("AGENT_CONTROL_OPENCODE_DB", join(home, "opencode.db"));
  vi.stubEnv("AGENT_CONTROL_OPENCHAMBER_PORT", "0");
  const executable = join(home, "codex");
  vi.stubEnv("AGENT_CONTROL_CODEX_CLI_BIN", executable);
  writeFileSync(executable, `#!/usr/bin/env node
const print = row => console.log(JSON.stringify(row));
if (process.argv[2] === "app-server") {
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line);
    if (id == null) return;
    const result = method === "config/read" ? { config: { model: "one", model_provider: "openai" } }
      : method === "model/list" ? { data: ["one", "two"].map(model => ({
        model, displayName: "Model " + model, supportedReasoningEfforts: [{reasoningEffort: "high"}]
      })) } : {};
    print({ id, result });
  });
} else {
  const args = process.argv.slice(2);
  const model = args[args.indexOf("--model") + 1];
  const session = "11111111-1111-1111-1111-111111111111";
  const resumed = args.includes("resume") && args[args.indexOf("resume") + 1] === session;
  const message = require("node:fs").readFileSync(0, "utf8").trim();
  print({type: "thread.started", thread_id: session});
  print({type: "item.completed", item: {type: "agent_message", id: "result", text: JSON.stringify({ model, resumed, message }) }});
  print({type: "turn.completed"});
}`, { mode: 0o700 });
  app = await startControlServer({ host: "localhost", port: 0, uiOrigin: origin });
  url = `http://localhost:${(app.server.address() as AddressInfo).port}/api/control`;
});

afterEach(async () => {
  await app.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const post = (body: object) => fetch(url + "/chat/send", {
  method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body)
});

it("limits local conversation and dictation requests to the configured browser console", async () => {
  for (const route of ["projects", "options", "send", "transcribe"]) {
    const response = await fetch(url + "/chat/" + route, {
      method: route === "send" || route === "transcribe" ? "POST" : "GET",
      headers: { origin: "http://localhost:9999" }
    });
    expect(response.status).toBe(403);
  }
});

it("rejects a fabricated model before starting a session", async () => {
  const response = await post({ target: { harness: "codex-cli", directory: home }, model: "openai/invalid", text: "Hello" });
  expect(response.status).toBe(400);
  const snapshot = await (await fetch(url + "/activity", { headers: { origin } })).json();
  expect(snapshot.items).toHaveLength(0);
});

it("queues the exact public Desktop question and answer only once while leaving its sibling open", async () => {
  const thread = "01a00000-0000-7000-8000-000000000001";
  const id = "codex:" + thread;
  const path = join(home, "sessions", "desktop.jsonl");
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id: thread, source: "vscode", originator: "Codex Desktop" } }) + "\n");
  const index = new Database(join(home, "state_5.sqlite"));
  const history = new Database(join(home, "thread_history_1.sqlite"));
  try {
    index.exec("create table threads(id, source, originator, cwd, rollout_path, updated_at, archived)");
    index.prepare("insert into threads values (?, 'vscode', 'Codex Desktop', ?, ?, unixepoch(), 0)").run(thread, home, path);
    history.exec(`create table thread_turns(thread_id, turn_id, status, started_at, completed_at, rollout_ordinal);
      create table thread_items(thread_id, turn_id, item_type, item_id, item_json, rollout_ordinal)`);
    history.prepare("insert into thread_turns values (?, 'turn', 'inProgress', unixepoch(), null, 1)").run(thread);
    history.prepare("insert into thread_items values (?, 'turn', 'agentMessage', 'card', ?, 2)").run(thread,
      JSON.stringify({ delivery: "async", questions: [{ title: "Which mix?\nPick one." }, { title: "And the intro?" }] }));
    const meta = { id: thread, path, cwd: home, source: "vscode", originator: "Codex Desktop",
      status: { type: "notLoaded" }, canAcceptDirectInput: null, modelProvider: "openai" };
    const queue = join(home, "captured.jsonl");
    writeFileSync(join(home, "codex"), `#!/usr/bin/env node
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  if (method === "thread/queue/add") require("node:fs").appendFileSync(${JSON.stringify(queue)}, JSON.stringify(params) + "\\n");
  const result = method === "thread/read" ? { thread: ${JSON.stringify(meta)} } :
    method === "thread/queue/list" ? { data: [] } : { queuedSubmission: { ...params, id: "submission" } };
  console.log(JSON.stringify({ id, result }));
});`, { mode: 0o700 });
    const questions = async () => (await (await fetch(url + "/questions/native", { headers: { origin } })).json()).questions[0]?.questions;
    const [first, sibling] = await questions();
    expect(first.messageReply).toBe("available");
    const body = { target: { id }, text: "Dry", replyTo: first.nativeId };
    const receipt = await post(body);
    expect(receipt.status).toBe(202);
    const { messageId, queued } = await receipt.json();
    expect(queued).toBe(true);
    expect(await questions()).toEqual([sibling]);
    expect((await post(body)).ok).toBe(false);
    history.exec("update thread_turns set status='completed', completed_at=unixepoch()");
    expect((await post({ ...body, replyTo: sibling.nativeId })).ok).toBe(false);
    expect(JSON.parse(readFileSync(queue, "utf8"))).toEqual({ threadId: thread, clientUserMessageId: messageId,
      input: [{ type: "text", text: "> Which mix?\n> Pick one.\n\nDry", text_elements: [] }] });
  } finally { history.close(); index.close(); }
});

it("continues the same CLI chat with a newly selected model and only the user's text", async () => {
  const first = await post({ target: { harness: "codex-cli", directory: home }, model: "openai/one", text: "Hello" });
  const receipt = await first.json();
  expect(first.status, receipt.error).toBe(202);
  const snapshot = await (await fetch(url + "/activity", { headers: { origin } })).json();
  const chat = snapshot.items.find((item: { agentId?: string }) => item.agentId === receipt.agentId);
  expect(chat.name).toMatch(/^\p{Lu}\p{Ll}+$/u);
  expect(chat.name).not.toBe("Hello");
  const target = { agentId: receipt.agentId };
  const reply = await post({ target, model: "openai/two", text: "Continue", effort: "high" });
  expect(reply.status, await reply.text()).toBe(202);
  await vi.waitFor(async () => {
    const messages = await (await fetch(url + "/agents/" + receipt.agentId + "/messages")).json();
    expect(messages.map((row: { text: string }) => row.text)).toEqual([
      "Hello", JSON.stringify({ model: "one", resumed: false, message: "Hello" }),
      "Continue", JSON.stringify({ model: "two", resumed: true, message: "Continue" })
    ]);
  }, { timeout: 5000 });
  const settings = await (await fetch(url + "/chat/options?agentId=" + receipt.agentId, { headers: { origin } })).json();
  expect(settings).toMatchObject({ model: "openai/two", effort: "high" });
}, 12_000);
