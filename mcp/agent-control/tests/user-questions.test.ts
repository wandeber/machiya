import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Database from "../src/storage/database.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";
import { AgentController } from "../src/core/controller.js";
import { CodexThreadAdapter } from "../src/adapters/codex-thread-adapter.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { withMcpCaller } from "../src/core/caller-context.js";
import { handleTool } from "../src/tools/handlers.js";
import { inboxReplySchema, inboxSendSchema, QUESTION_TOOLS } from "../src/tools/questions.js";
import { startControlServer } from "../src/control-server.js";
import { UserQuestions } from "../src/core/user-questions.js";
import { inboxOperationSchema, inboxViewSchema } from "../src/office-inbox-protocol.js";

let root: string, store: SqliteStore, controller: AgentController;
const auth = { adminKey: "question-test-admin" };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ac-questions-"));
  vi.stubEnv("AGENT_CONTROL_ADMIN_KEY", auth.adminKey); vi.stubEnv("AGENT_CONTROL_HOME", root);
  vi.stubEnv("AGENT_CONTROL_DB", join(root, "state.sqlite")); vi.stubEnv("AGENT_CONTROL_POLL_INTERVAL_MS", "0");
  store = new SqliteStore(join(root, "state.sqlite")); const adapters = new AdapterRegistry(); adapters.register(new CodexThreadAdapter()); controller = new AgentController(store, adapters);
});
afterEach(async () => { await controller.dispose(); store.close(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
function worker(title = "Design", run = controller.createRun({ title, ...auth })) {
  const agent = controller.registerAgent({ runId: run.run_id, backend: "codex-thread", title, ...auth });
  return { run, agent, input: { agent_id: agent.agent_id, agent_token: agent.agent_token, title: "Choose the style", request_key: "style", wait: false,
    questions: [{ id: "style", prompt: "Which visual direction?", options: [{ id: "light", label: "Light" }, { id: "dark", label: "Dark" }] }] } };
}
const answers = { style: { option_ids: ["light"], text: "Keep the typography calm." } };

describe("personal inbox", () => {
  beforeEach(() => {
    vi.stubEnv("CODEX_HOME", root);
    vi.stubEnv("AGENT_CONTROL_OPENCODE_DB", join(root, "missing.db"));
    vi.stubEnv("AGENT_CONTROL_OPENCHAMBER_PORT", "0");
    vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", root);
    const db = new Database(join(root, "state_5.sqlite"));
    db.exec("create table threads(id, name, cwd, source, archived, rollout_path, updated_at, attached_thread_parent_id)");
    const add = db.prepare("insert into threads values (?,?,?,'vscode',0,'',unixepoch(),?)");
    add.run("design", "Ada", root, null);
    add.run("voice", "Jarvis", root, null);
    add.run("child", "Intern", root, "design");
    db.close();
  });
  const input = { request_key: "cover", title: "Illustration", text: "Which version?", options: [{ id: "blue", label: "Blue" }] };
  const voice = { threadId: "voice" };
  const sender = { threadId: "design" };

  it("preserves exact delivery text and accepts only an explicit acknowledgment of that item", async () => {
    const text = "  https://example.com/a%20b?x=1&y=two#cover\n";
    const delivery = inboxSendSchema.parse({ title: "Link", request_key: "link", text, notice: true });
    const { question } = await withMcpCaller(sender, () => controller.sendInbox(delivery));
    const { question: other } = await withMcpCaller(sender, () => controller.sendInbox(input));
    const { question_id } = question;
    expect(question.questions[0].prompt).toBe(text);
    expect(() => withMcpCaller(voice, () => controller.replyInbox({ question_id, text: "ok" }))).toThrow("acknowledgment");
    withMcpCaller(voice, () => controller.replyInbox({ question_id, option_id: "seen" }));
    expect(controller.pendingConsoleQuestions()).toEqual([other]);
    expect((await withMcpCaller(sender, () => controller.sendInbox(delivery))).question).toMatchObject({ question_id, state: "answered" });
  });

  it("preserves custom replies literally while rejecting empty text and keeping option annotations", async () => {
    const exact = "  First line\nSecond line \t\n";
    expect(inboxReplySchema.parse({ question_id: `question_${"a".repeat(20)}`, text: exact }).text).toBe(exact);
    expect(inboxReplySchema.safeParse({ question_id: `question_${"a".repeat(20)}`, text: " \n" }).success).toBe(false);
    const nativeSchema = QUESTION_TOOLS.find(tool => tool.name === "inbox_native_record")!.schema;
    const nativeInput = { activity_id: "codex:operator", native_id: `native_${"b".repeat(64)}` };
    expect(nativeSchema.parse({ ...nativeInput, text: exact }).text).toBe(exact);
    expect(nativeSchema.safeParse({ ...nativeInput, text: " \n" }).success).toBe(false);
    expect(nativeSchema.safeParse({ ...nativeInput, text: exact, option_id: "1" }).success).toBe(false);

    const { question } = await withMcpCaller(sender, () => controller.sendInbox({ ...input, request_key: "literal-custom" }));
    expect(() => withMcpCaller(voice, () => controller.replyInbox({ question_id: question.question_id, text: " \n" })))
      .toThrow("valid option or provide");
    withMcpCaller(voice, () => controller.replyInbox({ question_id: question.question_id, text: exact }));
    expect(withMcpCaller(sender, () => controller.getUserQuestion(question.question_id, {})).answers?.reply).toEqual({ option_ids: [], text: exact });

    const annotated = (await withMcpCaller(sender, () => controller.sendInbox({ ...input, request_key: "literal-option" }))).question;
    const note = "  Keep the blue.\n";
    withMcpCaller(voice, () => controller.replyInbox({ question_id: annotated.question_id, option_id: "blue", text: note }));
    expect(withMcpCaller(sender, () => controller.getUserQuestion(annotated.question_id, {})).answers?.reply).toEqual({ option_ids: ["blue"], text: note });
  });

  it("bounds local dictation to an exact card item and never adds draft or audio fields to the protocol", async () => {
    const view_id = "00000000-0000-4000-8000-000000000001";
    const question_id = `question_${"a".repeat(20)}`;
    expect(inboxOperationSchema.parse({ op: "dictate", view_id, question_id, item_id: "reply" }))
      .toEqual({ op: "dictate", view_id, question_id, item_id: "reply" });
    expect(inboxOperationSchema.safeParse({ op: "dictate", view_id, question_id, item_id: "reply", text: "secret" }).success).toBe(false);
    expect(inboxViewSchema.safeParse({ view_id, question_id, items: [{ id: "reply", selected_option_ids: [] }], dictation_item_id: "reply", text: "secret" }).success).toBe(false);
    await expect(withMcpCaller(voice, () => handleTool(controller, "inbox_dictate", {
      console: "desktop", view_id, question_id: "codex:voice", item_id: `native_${"b".repeat(64)}`
    }))).resolves.toMatchObject({ status: "unavailable", message: expect.stringContaining("only for managed questions") });
  });

  it("delivers a worker's requested files as local snapshots, with unrecognized content download-only", async () => {
    const w = worker("Design", controller.createRun({ title: "Studio", repoDir: root, ...auth }));
    const payload = "<html>example</html>";
    writeFileSync(join(root, "page.html"), payload);
    writeFileSync(join(root, "poster.gif"), "GIF89a");
    const files = { request_key: "bundle", title: "Assets", agent_token: w.agent.agent_token, review_files: ["page.html", "poster.gif"] };
    expect(inboxSendSchema.safeParse(files).success).toBe(false);
    const delivery = inboxSendSchema.parse({ ...files, notice: true });
    await expect(controller.sendInbox({ ...delivery, review_files: ["../page.html"] })).rejects.toThrow("relative path");
    const { question } = await controller.sendInbox(delivery);
    expect(question).toMatchObject({ agent_title: "Design", questions: [{ prompt: "" }],
      attachments: [{ name: "page.html", mime: "application/octet-stream" }, { name: "poster.gif", mime: "image/gif" }] });
    writeFileSync(join(root, "page.html"), "changed");
    const origin = "http://localhost:3888";
    const api = await startControlServer({ host: "localhost", port: 0, uiOrigin: origin });
    try {
      const base = `http://localhost:${(api.server.address() as { port: number }).port}/api/control/questions`;
      const response = await fetch(`${base}/${question.question_id}/media/${question.attachments![0].id}`, { headers: { origin } });
      expect(response.headers.get("content-disposition")).toBe("attachment");
      expect(response.headers.get("content-type")).toBe("application/octet-stream");
      expect(await response.text()).toBe(payload);
    } finally { await api.close(); }
  });

  it("routes an operator answer to the waiting independent thread and advances to an unrelated worker", async () => {
    writeFileSync(join(root, "cover.gif"), "GIF89a");
    const request = { ...input, review_files: ["cover.gif"], wait: true, timeout_ms: 5000 };
    const waiting = withMcpCaller(sender, () => controller.sendInbox(request));
    const retry = await withMcpCaller(sender, () => controller.sendInbox({ ...request, wait: false }));
    const second = (await controller.askUserQuestion(worker("Audio").input)).question;
    const { questions } = await withMcpCaller(voice, () => controller.listInbox());
    const question_id = retry.question.question_id;
    expect(questions).toMatchObject([
      { agent_title: "Ada", question_id, attachments: [{ name: "cover.gif", mime: "image/gif" }] },
      { agent_title: "Audio", question_id: second.question_id }
    ]);
    const reply = { question_id, option_id: "blue", text: "Adjust the lighting." };
    withMcpCaller(voice, () => controller.replyInbox(reply));
    expect(await waiting).toMatchObject({ outcome: "answered", question: { question_id, answers: { reply: { option_ids: ["blue"], text: reply.text } } } });
    expect(controller.pendingConsoleQuestions()).toEqual([second]);
    expect(() => withMcpCaller(voice, () => controller.replyInbox({ question_id, text: "Changed" }))).toThrow("no longer pending");
    withMcpCaller(voice, () => controller.replyInbox({ question_id: second.question_id, answers }));
    expect(controller.pendingConsoleQuestions()).toEqual([]);
  });

  it("keeps the operator inbox and other threads' answers out of worker requests", async () => {
    const child = { threadId: "child" };
    const notice = await withMcpCaller(child, () => controller.sendInbox({ ...input, options: undefined, notice: true }));
    const question_id = notice.question.question_id;
    const w = worker();
    store.updateAgent(w.agent.agent_id, { backendHandle: { thread_id: sender.threadId } });
    for (const caller of [undefined, child, sender]) {
      await expect(withMcpCaller(caller, () => controller.listInbox())).rejects.toThrow("operator");
      expect(() => withMcpCaller(caller, () => controller.replyInbox({ question_id, option_id: "seen" }))).toThrow("operator");
      for (const name of ["inbox_view", "inbox_select", "inbox_dictate", "inbox_play", "inbox_native_record", "inbox_native_deliveries", "inbox_native_confirm"]) {
        await expect(withMcpCaller(caller, () => handleTool(controller, name, {}))).rejects.toThrow("operator");
      }
    }
    await expect(withMcpCaller(undefined, () => controller.sendInbox(input))).rejects.toThrow("indexed");
    expect(() => withMcpCaller(sender, () => controller.getUserQuestion(question_id))).toThrow("sending thread");
    withMcpCaller(voice, () => controller.replyInbox({ question_id, option_id: "seen" }));
    expect(withMcpCaller(child, () => controller.getUserQuestion(question_id)).answers?.reply.option_ids).toEqual(["seen"]);
  });
});

describe("durable user questions", () => {
  it("pins the originating phase and attempt across reused agents and retries", async () => {
    const w = worker();
    const definition = store.createFlow({ id: "questions", initial_step: "analysis", steps: { analysis: {}, review: {} } });
    const flow = store.createFlowInstance({ flowRecordId: definition.flow_record_id, runId: w.run.run_id });
    const analysis = store.createFlowStepInstance({ flowInstanceId: flow.flow_instance_id, stepId: "analysis", agentId: w.agent.agent_id });
    const first = (await controller.askUserQuestion(w.input)).question;
    expect(first.flow_context).toEqual({ flow_instance_id: flow.flow_instance_id, step_instance_id: analysis.step_instance_id, step_id: "analysis" });
    store.updateFlowStepInstance(analysis.step_instance_id, { status: "completed" });
    const review = store.createFlowStepInstance({ flowInstanceId: flow.flow_instance_id, stepId: "review", agentId: w.agent.agent_id });
    expect((await controller.askUserQuestion(w.input)).question.flow_context).toEqual(first.flow_context);
    const next = (await controller.askUserQuestion({ ...w.input, request_key: "review-choice" })).question;
    expect(next.flow_context?.step_instance_id).toBe(review.step_instance_id);
    expect(controller.getUserQuestion(first.question_id, auth).flow_context).toEqual(first.flow_context);
  });

  it("leaves questions without a unique active phase unbound", async () => {
    const w = worker();
    expect((await controller.askUserQuestion(w.input)).question.flow_context).toBeUndefined();
  });

  it("returns the actual answer to a waiting worker without starting another turn", async () => {
    const w = worker(), send = vi.spyOn(controller, "sendMessage");
    const wait = controller.askUserQuestion({ ...w.input, wait: true, timeout_ms: 2000 });
    const q = controller.listUserQuestions(w.run.run_id, auth).questions[0];
    controller.answerOperatorQuestion(q.question_id, answers, auth);
    expect(await wait).toMatchObject({ outcome: "answered", question: { answers, state: "answered" } });
    expect(send).not.toHaveBeenCalled();
    expect(controller.getAgent(w.agent.agent_id).work_generation).toBe(w.agent.work_generation);
  });
  it("recovers timeouts and cancelled transports without duplicating or discarding a question", async () => {
    const w = worker();
    const first = await controller.askUserQuestion({ ...w.input, wait: true, timeout_ms: 5 });
    expect(first).toMatchObject({ outcome: "timeout", wait_contract: { tool: "question_wait" } });
    const replay = await controller.askUserQuestion(w.input);
    expect(replay.question.question_id).toBe(first.question.question_id);
    await expect(controller.askUserQuestion({ ...w.input, title: "Different" })).rejects.toThrow("different question");
    const abort = new AbortController();
    const cancelled = controller.waitForUserQuestion(first.question.question_id, { agentToken: w.agent.agent_token }, abort.signal);
    abort.abort(); await expect(cancelled).rejects.toThrow();
    expect(controller.getUserQuestion(first.question.question_id, auth).state).toBe("pending");
    controller.answerOperatorQuestion(first.question.question_id, answers, auth);
    const reopened = new SqliteStore(join(root, "state.sqlite"));
    try { expect(new UserQuestions(reopened, () => {}).get(first.question.question_id).answers).toEqual(answers); } finally { reopened.close(); }
  });
  it("serializes competing answers, validates selections, and cancels stopped executions", async () => {
    const w = worker(), q = (await controller.askUserQuestion(w.input)).question;
    for (const invalid of [{}, { style: { option_ids: ["invented"], text: "" } }, { style: { option_ids: ["light", "dark"], text: "" } }]) {
      expect(() => controller.answerOperatorQuestion(q.question_id, invalid, auth)).toThrow();
    }
    controller.answerOperatorQuestion(q.question_id, answers, auth);
    expect(controller.answerOperatorQuestion(q.question_id, answers, auth).answers).toEqual(answers);
    expect(() => controller.answerOperatorQuestion(q.question_id, { style: { option_ids: ["dark"], text: "" } }, auth)).toThrow("no longer pending");
    const next = (await controller.askUserQuestion({ ...w.input, request_key: "next" })).question;
    store.updateAgent(w.agent.agent_id, { status: "stopped" });
    expect(controller.getUserQuestion(next.question_id, auth).state).toBe("cancelled");
    expect(() => controller.answerOperatorQuestion(next.question_id, answers, auth)).toThrow();
    await expect(controller.askUserQuestion({ ...w.input, questions: [{ id: "constructor", prompt: "Invalid key" }] })).rejects.toThrow();
  });
  it("keeps worker reads private and lets the verified requester list and receive every question", async () => {
    const w = worker(), other = worker("Second", w.run);
    const observer = controller.observeRun({ runId: w.run.run_id, threadId: "requester", ...auth });
    const q = (await controller.askUserQuestion(w.input)).question;
    await controller.askUserQuestion(other.input);
    expect(controller.listUserQuestions(w.run.run_id, { agentToken: w.agent.agent_token }).questions).toHaveLength(1);
    expect(() => controller.getUserQuestion(q.question_id, { agentToken: other.agent.agent_token })).toThrow();
    expect(() => controller.answerOperatorQuestion(q.question_id, answers, { agentToken: w.agent.agent_token })).toThrow();
    const listed = await withMcpCaller({ threadId: "requester" }, () => handleTool(controller, "question_list", { run_id: w.run.run_id })) as any;
    expect(listed.questions).toHaveLength(2);
    expect(() => withMcpCaller({ threadId: "requester" }, () => controller.listUserQuestions(w.run.run_id, { adminKey: "bad" }))).toThrow("Invalid administrator");
    const event = await controller.waitForRun({ runId: w.run.run_id, observerAgentId: observer.observer_agent_id, cursor: observer.cursor, timeoutMs: 100, intervalMs: 10 });
    expect(JSON.stringify(event)).toContain(q.question_id);
    expect(JSON.stringify(event)).not.toContain("Which visual direction?");
  });
  it("projects questions from every visible room independently of the selected room", async () => {
    const a = worker("A"), b = worker("B");
    await controller.askUserQuestion(a.input); await controller.askUserQuestion(b.input);
    controller.observeRun({ runId: a.run.run_id, threadId: "requester", ...auth });
    expect(controller.getDashboardSnapshot(a.run.run_id).user_questions).toHaveLength(2);
    expect(controller.getDashboardSnapshot(a.run.run_id, { threadId: "requester" }).user_questions).toHaveLength(1);
  });
  it("keeps an immutable review in the asking chat and serves only its attached media to the local UI", async () => {
    const w = worker("Design", controller.createRun({ title: "Studio", repoDir: root, ...auth }));
    const bytes = Buffer.from("RIFF\x18\0\0\0WAVEfmt ");
    writeFileSync(join(root, "preview.wav"), bytes);
    const input = { ...w.input, review_files: ["preview.wav"] };
    const q = (await controller.askUserQuestion(input)).question;
    writeFileSync(join(root, "preview.wav"), "a different file");
    expect((await controller.askUserQuestion(input)).question).toEqual(q);
    await expect(controller.askUserQuestion(w.input)).rejects.toThrow("different question");
    expect(q.attachments).toEqual([{ name: "preview.wav", id: expect.any(String), mime: "audio/wav", size: bytes.length }]);
    const origin = "http://localhost:3888";
    const api = await startControlServer({ host: "localhost", port: 0, uiOrigin: origin });
    const base = `http://localhost:${(api.server.address() as { port: number }).port}/api/control/questions`;
    const url = `${base}/${q.question_id}/media/${q.attachments![0]!.id}`;
    try {
      expect((await fetch(url)).status).toBe(403);
      expect((await fetch(url.replace(q.question_id, "another"), { headers: { origin } })).status).toBe(404);
      const part = await fetch(url, { headers: { origin, range: "bytes=0-1" } });
      expect(part.status).toBe(206);
      expect(part.headers.get("content-range")).toBe(`bytes 0-1/${bytes.length}`);
      expect(await part.text()).toBe("RI");
      expect((await fetch(url, { headers: { origin, range: "bytes=999-" } })).status).toBe(416);
      controller.answerConsoleQuestion(w.agent.agent_id, q.question_id, answers);
      const history = await fetch(`${base}/list?agent_id=${w.agent.agent_id}`, { headers: { origin } });
      expect(await history.json()).toMatchObject({ questions: [{ attachments: q.attachments, answers }] });
      expect(Buffer.from(await (await fetch(url, { headers: { origin } })).arrayBuffer())).toEqual(bytes);
    } finally { await api.close(); }
  });

  it("rejects links, escapes and disguised documents without leaving partial review questions", async () => {
    const w = worker("Design", controller.createRun({ title: "Studio", repoDir: root, ...auth }));
    writeFileSync(join(root, "demo.png"), "<html>not an image</html>");
    writeFileSync(join(root, "picture.gif"), "GIF89a");
    symlinkSync(root, join(root, "link"), "junction");
    for (const file of ["../picture.gif", "link/picture.gif", "demo.png", join(root, "picture.gif")]) {
      await expect(controller.askUserQuestion({ ...w.input, review_files: ["picture.gif", file] })).rejects.toThrow("supported media");
    }
    expect(controller.listUserQuestions(w.run.run_id, auth).questions).toEqual([]);
  });

  it("shares durable requests with the CLI and enforces browser origin and question capability", async () => {
    const w = worker(), q = (await controller.askUserQuestion(w.input)).question;
    const get = await promisify(execFile)(process.execPath, [resolve("dist/cli.js"), "question", "get", "--question", q.question_id], { env: process.env });
    expect(JSON.parse(get.stdout)).toMatchObject({ question_id: q.question_id, state: "pending" });
    const api = await startControlServer({ host: "localhost", port: 0, uiOrigin: "http://localhost:3888" });
    const base = `http://localhost:${(api.server.address() as { port: number }).port}/api/control/questions`;
    const body = JSON.stringify({ agent_id: w.agent.agent_id, question_id: q.question_id, answers });
    const call = (route: string, headers = {}) => fetch(`${base}/${route}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
    try {
      expect((await call("access", { origin: "https://unrelated.example" })).status).toBe(403);
      expect((await call("answer", { origin: "http://localhost:3888" })).status).toBe(403);
      const access = await call("access", { origin: "http://localhost:3888" });
      expect(access.status).toBe(200);
      const { token } = await access.json() as { token: string };
      expect((await call("answer", { origin: "http://localhost:3888", "X-Agent-Control-Permission": token })).status).toBe(200);
      expect(controller.getUserQuestion(q.question_id, auth).answers).toEqual(answers);
      expect((await call("answer", { origin: "http://localhost:3888", "X-Agent-Control-Permission": token })).status).toBe(403);
    } finally { await api.close(); }
  });
});
