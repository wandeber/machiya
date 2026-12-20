import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActivityMonitor, projectKey } from "../src/activity/monitor.js";
import { piMessages } from "../src/activity/pi.js";
import { PermissionRequests } from "../src/core/permission-requests.js";
import { UserQuestions } from "../src/core/user-questions.js";
import { startControlServer } from "../src/control-server.js";
import Database from "../src/storage/database.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "local-activity-"));
  vi.stubEnv("AGENT_CONTROL_HOME", home);
  vi.stubEnv("AGENT_CONTROL_DB", join(home, "state.sqlite"));
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "sessions"));
  vi.stubEnv("AGENT_CONTROL_OPENCODE_DB", join(home, "opencode.db"));
  vi.stubEnv("AGENT_CONTROL_OPENCHAMBER_PORT", "0");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("combines desktop, CLI and managed children by identity without reviving abandoned turns", async () => {
  const index = new Database(join(home, "state_5.sqlite"));
  const turns = new Database(join(home, "thread_history_1.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    index.exec(`create table threads(id, source, originator, name, cwd, rollout_path, updated_at, archived);
      create table thread_spawn_edges(parent_thread_id, child_thread_id);
      insert into threads values ('desktop','exec','Codex Desktop','Project','/repo','',unixepoch(),0),
        ('child','subagent',null,null,'/repo','',unixepoch(),0),
        ('cli','exec','codex_exec',null,'/repo','',unixepoch()-3600,0);
      insert into thread_spawn_edges values ('desktop','child')`);
    turns.exec(`create table thread_turns(thread_id, status, started_at, completed_at, rollout_ordinal);
      insert into thread_turns values ('desktop','completed',1,2,1), ('desktop','inProgress',unixepoch(),null,2),
        ('child','interrupted',unixepoch()-40,unixepoch()-30,1), ('cli','inProgress',unixepoch()-3600,null,1)`);
    const runId = store.createRun({ title: "Test" }).run_id;
    const owner = store.createAgent({ runId, backend: "codex-thread", role: "orchestrator", title: "Owner",
      backendHandle: { thread_id: "desktop", definition_id: "configured-owner" }, status: "waiting_for_input" });
    const worker = store.createAgent({ runId, backend: "pi-rpc", title: "Managed", status: "running" });
    store.createAgentLink({ runId, sourceAgentId: owner.agent_id, targetAgentId: worker.agent_id, type: "parent_child" });
    const snapshot = await new ActivityMonitor(store).snapshot();
    expect(snapshot.items).toHaveLength(4);
    expect(snapshot.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: "codex", id: "codex:desktop", state: "working", agentId: owner.agent_id, definitionId: "configured-owner" }),
      expect.objectContaining({ id: "codex:child", state: "stopped", parentId: "codex:desktop" }),
      expect.objectContaining({ source: "codex-cli", state: "unknown" }),
      expect.objectContaining({ source: "pi", state: "working", parentId: "codex:desktop" })
    ]));
    expect(store.listAgents()).toHaveLength(2);
    const questions = new UserQuestions(store, () => {});
    const request = questions.ask(worker, { request_key: "style", title: "Style", questions: [{ id: "color", prompt: "Which color?" }] });
    const child = async () => (await new ActivityMonitor(store).snapshot()).items.find(item => item.agentId === worker.agent_id);
    expect(await child()).toMatchObject({ state: "waiting", questionPending: true });
    questions.answer(request.question_id, { color: { option_ids: [], text: "Blue" } });
    expect((await child())?.questionPending).toBeFalsy();
  } finally { index.close(); turns.close(); store.close(); }
});

it("observes configured Codex CLI homes independently and keeps the owning transcript", async () => {
  const softec = join(home, "softec-profile");
  const alias = join(home, "profile-alias");
  const unavailable = join(home, "unavailable-profile");
  const registry = join(home, "codex-cli-profiles.json");
  const configure = (id: string, label: string) => writeFileSync(registry, JSON.stringify({ version: 1, profiles: [
    { id, label, home: softec }, { id: "alias", home: alias }, { id: "broken", home: unavailable },
    { id: "missing", home: join(home, "missing-profile") }
  ] }));
  mkdirSync(join(home, "sessions"));
  mkdirSync(join(softec, "sessions"), { recursive: true });
  mkdirSync(unavailable);
  symlinkSync(softec, alias, process.platform === "win32" ? "junction" : "dir");
  writeFileSync(join(unavailable, "state_5.sqlite"), "Corrupt SQLite fixture");
  writeFileSync(join(softec, "auth.json"), '{"access_token":"synthetic-profile-secret"}');
  configure("softtek", "Softec");

  const thread = "01a00000-0000-7000-8000-000000000022";
  const primaryPath = join(home, "sessions", "primary.jsonl");
  const profilePath = join(softec, "sessions", "profile.jsonl");
  const writeRollout = (path: string, message: string, state: "task_started" | "task_complete") => writeFileSync(path, [
    { type: "session_meta", payload: { id: thread } },
    { type: "event_msg", payload: { type: state, turn_id: "current" } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: message }] } }
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  writeRollout(primaryPath, "Service home transcript", "task_complete");
  writeRollout(profilePath, "Softec transcript", "task_started");

  const primary = new Database(join(home, "state_5.sqlite"));
  const secondary = new Database(join(softec, "state_5.sqlite"));
  const goals = new Database(join(softec, "goals_1.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    for (const index of [primary, secondary]) index.exec("create table threads(id, source, name, cwd, rollout_path, updated_at, archived, originator)");
    primary.prepare("insert into threads values (?, 'cli', 'Local CLI', '/repo', ?, unixepoch(), 0, null)").run(thread, primaryPath);
    secondary.prepare("insert into threads values (?, 'cli', 'External CLI', '/repo', ?, unixepoch(), 0, null)").run(thread, profilePath);
    secondary.exec(`insert into threads values ('older','exec','Prior CLI','/repo','',unixepoch()-864000,0,'codex_exec'),
      ('archived','cli','Archived','/repo','',unixepoch(),1,null), ('editor','vscode','Editor','/repo','',unixepoch(),0,null),
      ('desktop-exec','exec','Desktop exec','/repo','',unixepoch(),0,'Codex Desktop')`);
    goals.exec("create table thread_goals(thread_id, status)");
    goals.prepare("insert into thread_goals values (?, 'active')").run(thread);
    const monitor = new ActivityMonitor(store);
    const active = await monitor.snapshot();
    expect(active.sources).toMatchObject({ codex: "local", "codex-cli": "local", control: "local" });
    expect(active.items).toHaveLength(3);
    expect(active.items).toContainEqual(expect.objectContaining({ id: `codex:${thread}`, state: "completed", source: "codex-cli" }));
    expect(active.items.find(item => item.id === `codex:${thread}`)?.goalActive).toBeUndefined();
    expect(active.items).toContainEqual(expect.objectContaining({ name: "Desktop exec", source: "codex", codexProfile: "Softec" }));
    const external = active.items.find(item => item.codexProfile === "Softec" && item.name === "External CLI")!;
    expect(external).toMatchObject({ source: "codex-cli", state: "working", hasTranscript: true, goalActive: true });
    expect(external.id).toMatch(new RegExp(`^codex:[a-f0-9]{32}:${thread}$`));
    expect(JSON.stringify(active)).not.toContain(softec);
    expect(JSON.stringify(active)).not.toMatch(/codexOwner|synthetic-profile-secret|Softec transcript/);
    expect(monitor.messages(`codex:${thread}`).messages.map(message => message.text)).toEqual(["Service home transcript"]);
    expect(monitor.messages(external.id).messages.map(message => message.text)).toEqual(["Softec transcript"]);

    configure("renamed", "Renamed Softec");
    const history = await monitor.snapshot(true);
    expect(history.items).toContainEqual(expect.objectContaining({ id: external.id, codexProfile: "Renamed Softec" }));
    expect(history.items.map(item => item.name).sort()).toEqual(["Desktop exec", "External CLI", "Local CLI", "Prior CLI"]);
    appendFileSync(profilePath, JSON.stringify({ type: "response_item", payload: {
      type: "function_call", name: "request_user_input", call_id: "fixture-question", arguments: JSON.stringify({
        questions: [{ question: "Which profile?", options: [{ label: "Softec" }] }]
      })
    } }) + "\n");
    const questions = await monitor.nativeQuestions(external.id);
    expect(questions).toMatchObject([{ activityId: external.id, questions: [{ prompt: "Which profile?" }] }]);
    expect(questions[0]?.questions[0]?.nativeId).toBeUndefined();
    appendFileSync(profilePath, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "current" } }) + "\n");
    expect((await monitor.snapshot()).items.find(item => item.id === external.id)?.state).toBe("completed");

    // A rollout path copied from another index cannot supply this profile's transcript.
    secondary.prepare("update threads set rollout_path=? where id=?").run(primaryPath, thread);
    await monitor.snapshot();
    expect(monitor.messages(external.id).messages).toEqual([]);
    writeFileSync(registry, '{"version":1,"profiles":[]}');
    expect((await monitor.snapshot()).items.map(item => item.id)).toEqual([`codex:${thread}`]);
    expect(monitor.find(external.id)).toBeUndefined();
  } finally { goals.close(); secondary.close(); primary.close(); store.close(); }
});

it("reports an available configured CLI home when the service index is absent", async () => {
  const external = join(home, "profile");
  mkdirSync(external);
  writeFileSync(join(home, "codex-cli-profiles.json"), JSON.stringify({
    version: 1, profiles: [{ id: "external", home: external }]
  }));
  const index = new Database(join(external, "state_5.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    index.exec(`create table threads(id, source, cwd, rollout_path, updated_at, archived);
      insert into threads values ('external','cli','/repo','',unixepoch(),0)`);
    const snapshot = await new ActivityMonitor(store).snapshot();
    expect(snapshot.sources).toMatchObject({ codex: "unavailable", "codex-cli": "local", control: "local" });
    expect(snapshot.items).toMatchObject([{ source: "codex-cli", codexProfile: "external" }]);
  } finally { index.close(); store.close(); }
});

it("keeps the Desktop index primary when launched from a separate CLI home", async () => {
  const cli = join(home, "inherited-cli");
  mkdirSync(cli);
  vi.stubEnv("AGENT_CONTROL_DESKTOP_CLI_HOME", cli);
  const desktop = new Database(join(home, "state_5.sqlite"));
  const inherited = new Database(join(cli, "state_5.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    for (const index of [desktop, inherited]) {
      index.exec("create table threads(id, source, cwd, rollout_path, updated_at, archived)");
    }
    desktop.exec("insert into threads values ('desktop','vscode','/repo','',unixepoch(),0)");
    inherited.exec("insert into threads values ('cli','cli','/repo','',unixepoch(),0)");
    const snapshot = await new ActivityMonitor(store).snapshot();
    expect(snapshot.items).toHaveLength(2);
    expect(snapshot.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "codex:desktop", source: "codex" }),
      expect.objectContaining({ id: expect.stringMatching(/^codex:[a-f0-9]{32}:cli$/), source: "codex-cli", codexProfile: "CLI environment" })
    ]));
  } finally { inherited.close(); desktop.close(); store.close(); }
});

it("keeps a working Codex thread flagged until all current questions are answered", async () => {
  const index = new Database(join(home, "state_5.sqlite"));
  const history = new Database(join(home, "thread_history_1.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    index.exec(`create table threads(id, source, cwd, rollout_path, updated_at, archived);
      insert into threads values ('desktop','vscode','/repo','',unixepoch(),0)`);
    history.exec(`create table thread_turns(thread_id, status, started_at, completed_at, rollout_ordinal);
      insert into thread_turns values ('desktop','inProgress',unixepoch(),null,10);
      create table thread_items(thread_id, item_type, item_id, item_json, rollout_ordinal);
      insert into thread_items values ('desktop','agentMessage','old','{"delivery":"async","questions":[{"title":"Previous turn"}]}',5),
        ('desktop','agentMessage','call-a','{"id":"call-a","delivery":"async","text":"Pick a color","questions":[{"title":"Already answered"},{"title":"Pick a color","options":["Blue","Gold"]}]}',11)`);
    const monitor = new ActivityMonitor(store);
    const reply = (index: number) => {
      const body = JSON.stringify([{ questionItemId: JSON.stringify(["request_user_input_async", "call-a", index]), answer: "private" }]);
      const text = "<send_user_message_question_reply>\n" + body + "\n</send_user_message_question_reply>\n";
      history.prepare("insert into thread_items values ('desktop','userMessage',?,?,?)")
        .run("reply-" + index, JSON.stringify({ content: [{ type: "text", text }] }), 12 + index);
    };
    reply(0);
    const partial = await monitor.snapshot();
    expect(partial.items[0]).toMatchObject({ state: "working", questionPending: true });
    expect(JSON.stringify(partial)).not.toMatch(/private|Pick a color|Gold/);
    expect(await monitor.nativeQuestions()).toMatchObject([{ activityId: "codex:desktop",
      questions: [{ prompt: "Pick a color", options: [{ label: "Blue" }, { label: "Gold" }] }] }]);
    expect(await monitor.nativeQuestions("codex:other")).toEqual([]);
    expect(monitor.messages("codex:desktop").messages.map(message => message.text)).toEqual(["private"]);
    reply(1);
    const [answered] = (await monitor.snapshot()).items;
    expect(answered.state).toBe("working");
    expect(answered.questionPending).toBeFalsy();
    expect(await monitor.nativeQuestions()).toEqual([]);
    expect(monitor.messages("codex:desktop").messages.map(message => message.text)).toEqual(["Pick a color", "private", "private"]);
  } finally { index.close(); history.close(); store.close(); }
});

it("keeps a newer Desktop turn active when the index still describes an interrupted turn", async () => {
  const index = new Database(join(home, "state_5.sqlite"));
  const history = new Database(join(home, "thread_history_1.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  const now = Math.floor(Date.now() / 1000) * 1000;
  mkdirSync(join(home, "sessions"));
  const path = join(home, "sessions", "rollout.jsonl");
  const append = (type: string, payload: object, offset: number) => appendFileSync(path,
    JSON.stringify({ type, timestamp: new Date(now + offset).toISOString(), payload }) + "\n");
  try {
    index.exec("create table threads(id, source, cwd, rollout_path, updated_at, archived)");
    index.prepare("insert into threads values ('desktop','vscode','/repo',?, ?,0)").run(path, now / 1000);
    history.exec("create table thread_turns(thread_id, turn_id, status, started_at, completed_at, rollout_ordinal)");
    history.prepare("insert into thread_turns values ('desktop','old','interrupted',?,?,15000)").run(now / 1000 - 360, now / 1000 - 350);
    append("session_meta", { id: "desktop" }, -600_000);
    append("event_msg", { type: "task_started", turn_id: "current" }, -330_000);
    append("response_item", { type: "custom_tool_call_output", call_id: "media", output: "x".repeat(128 * 1024) }, -250_000);
    append("event_msg", { type: "item_completed", thread_id: "desktop", turn_id: "current",
      started_at_ms: now - 121_000, item: { type: "McpToolCall", id: "tool" } }, -120_000);
    const monitor = new ActivityMonitor(store);
    const current = async () => (await monitor.snapshot()).items[0];
    expect(await current()).toMatchObject({ state: "working" });

    append("event_msg", { type: "item_completed", thread_id: "desktop", turn_id: "current", started_at_ms: now - 110_000,
      item: { type: "AgentMessage", delivery: "async", id: "card", questions: [{ title: "Which mix?" }] } }, -110_000);
    expect(await current()).toMatchObject({ state: "working", questionPending: true });
    expect(await monitor.nativeQuestions()).toMatchObject([{ questions: [{ prompt: "Which mix?" }] }]);

    append("response_item", { type: "message", role: "user", internal_chat_message_metadata_passthrough: { turn_id: "current" },
      content: [{ type: "input_text", text: `<send_user_message_question_reply>\n${JSON.stringify([
        { questionItemId: JSON.stringify(["request_user_input_async", "card", 0]), answer: "Dry" }
      ])}\n</send_user_message_question_reply>` }] }, -100_000);
    append("response_item", { type: "function_call", name: "wait_agent", namespace: "collaboration", call_id: "wait" }, -90_000);
    expect(await current()).toMatchObject({ state: "working" });
    expect((await current()).questionPending).toBeFalsy();

    append("response_item", { type: "function_call", name: "request_user_input", call_id: "ask",
      internal_chat_message_metadata_passthrough: { turn_id: "current" }, arguments: JSON.stringify({ questions: [{ id: "color", question: "Which color?" }] }) }, -80_000);
    expect(await current()).toMatchObject({ state: "waiting", questionPending: true });
    append("event_msg", { type: "task_complete", turn_id: "current" }, -70_000);
    append("event_msg", { type: "item_completed", thread_id: "desktop", turn_id: "current",
      started_at_ms: now - 90_000, item: { type: "McpToolCall", id: "late" } }, -60_000);
    expect(await current()).toMatchObject({ state: "completed", updatedAt: now - 70_000 });
    expect(await monitor.nativeQuestions()).toEqual([]);
  } finally { index.close(); history.close(); store.close(); }
});

it("keeps a project selection distinct and stable when full history contains another folder with the same name", async () => {
  const index = new Database(join(home, "state_5.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    index.exec(`create table threads(id, source, cwd, rollout_path, updated_at, archived);
      insert into threads values ('a','exec','/private/one/web','',unixepoch(),0),
        ('b','exec','/private/one/web/','',unixepoch(),0),
        ('c','exec','/private/two/web','',unixepoch()-864000,0)`);
    const monitor = new ActivityMonitor(store);
    const { items } = await monitor.snapshot();
    expect(items.map(item => item.project)).toEqual(["web", "web"]);
    const projectId = items[0].projectId;
    expect(projectId).toBeTruthy();
    const history = await monitor.snapshot(true);
    expect(history.items.filter(item => item.projectId === projectId).map(item => item.project)).toEqual(["one/web", "one/web"]);
    expect(history.items.find(item => item.projectId !== projectId)?.project).toBe("two/web");
    expect(JSON.stringify(history)).not.toContain("/private/");
  } finally { index.close(); store.close(); }
});

it("groups a moved project without rewriting session paths or losing its cache key", async () => {
  const from = join(home, "previous"), to = join(home, "current"), other = join(home, "unrelated");
  mkdirSync(to);
  mkdirSync(other);
  mkdirSync(join(home, "blocked"));
  symlinkSync(to, from, "junction");
  vi.stubEnv("AGENT_CONTROL_HOME", other);
  const originalId = projectKey(from);
  writeFileSync(join(home, "project-moves.json"), JSON.stringify([{ from, to }, { from: other, to: join(home, "blocked") }]));
  vi.stubEnv("AGENT_CONTROL_HOME", home);
  const index = new Database(join(home, "state_5.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    index.exec("create table threads(id, source, cwd, rollout_path, updated_at, archived)");
    const add = index.prepare("insert into threads values (?, 'exec', ?, '', unixepoch(), 0)");
    add.run("before", from);
    add.run("after", to);
    const monitor = new ActivityMonitor(store);
    const { items } = await monitor.snapshot();
    expect(items).toHaveLength(2);
    expect(items.every(item => item.project === "current" && item.projectId === originalId)).toBe(true);
    expect(new Set(monitor.directories())).toEqual(new Set([to]));
    expect(items.map(item => monitor.find(item.id)?.directory).sort()).toEqual([from, to].sort());
    expect(projectKey(to)).toBe(originalId);
    expect(projectKey(other)).not.toBe(projectKey(join(home, "blocked")));
    expect(JSON.stringify(items)).not.toContain(home);
  } finally { index.close(); store.close(); }
});

it("keeps a standalone invocation of an office definition in the common company", async () => {
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    const office = store.createRun({ title: "Office assignment" });
    const standalone = store.createRun({ title: "Independent task" });
    const worker = { title: "Painter", backend: "pi-rpc", backendHandle: { definition_id: "paint" }, status: "running" } as const;
    store.createAgent({ ...worker, runId: office.run_id, role: "office_member" });
    store.createAgent({ ...worker, runId: standalone.run_id });
    const { items } = await new ActivityMonitor(store).snapshot();
    expect(items.filter(item => !item.inOffice).map(item => item.runId)).toEqual([standalone.run_id]);
  } finally { store.close(); }
});

it("pages through public Codex messages in order without revealing tools or duplicating the boundary", async () => {
  const index = new Database(join(home, "state_5.sqlite"));
  const history = new Database(join(home, "thread_history_1.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    index.exec(`create table threads(id, source, cwd, rollout_path, updated_at, archived);
      insert into threads values ('desktop','vscode','/repo','',unixepoch(),0)`);
    history.exec(`create table thread_items(thread_id, item_type, rollout_ordinal, item_json)`);
    const insert = history.prepare("insert into thread_items values ('desktop',?,?,?)");
    const entries = [
      ["userMessage", { content: [{ type: "text", text: "hello" }] }],
      ["commandExecution", { id: "exec-1", command: "printf hello", status: "completed", aggregatedOutput: "hello", exitCode: 0 }],
      ["reasoning", { summary: ["private reasoning"], content: ["secret chain"] }],
      ["fileChange", { id: "edit-1", changes: [{ path: "test.txt", diff: "+hello" }], status: "completed" }],
      ["mcpToolCall", { id: "mcp-1", tool: "read", status: "completed", arguments: { path: "test.txt", apiKey: "fixture-secret" },
        result: { content: [{ type: "text", text: `Bearer fixture-token ${"x".repeat(4700)}` }], _meta: { hidden: "private metadata" } } }],
      ["dynamicToolCall", { id: "dynamic-1", tool: "list", status: "failed", error: { message: "unavailable" } }],
      ["webSearch", { id: "web-1", query: "hello world" }],
      ["plan", { id: "plan-1", text: "Work plan" }]
    ] as const;
    entries.forEach(([type, value], n) => insert.run(type, n + 1, JSON.stringify(value)));
    for (let n = 1; n <= 40; n++) insert.run("agentMessage", n + entries.length, JSON.stringify({ text: String(n),
      phase: n === 40 ? "final_answer" : "commentary" }));
    const monitor = new ActivityMonitor(store);
    await monitor.snapshot();
    const latest = monitor.messages("codex:desktop");
    const earlier = monitor.messages("codex:desktop", latest.before);
    expect(earlier).toEqual({ messages: [{ role: "user", text: "hello" }] });
    expect(latest.messages.map(row => row.text)).toEqual(Array.from({ length: 40 }, (_, n) => String(n + 1)));
    expect(latest.messages.at(-1)).toMatchObject({ role: "assistant", text: "40", phase: "final" });

    const latestWithTools = monitor.messages("codex:desktop", undefined, true);
    const withTools = monitor.messages("codex:desktop", latestWithTools.before, true).messages;
    expect(withTools.map(row => row.text)).toEqual(["hello", "Command", "File changes", "read", "list", "Web search", "Plan"]);
    expect(withTools[1]).toMatchObject({ role: "tool", metadata: { tool_activity: {
      call_id: "exec-1", status: "completed", command: "printf hello", output: "hello", exit_code: 0
    } } });
    expect(withTools[3]?.metadata?.tool_activity).toMatchObject({ status: "completed", input: { path: "test.txt", apiKey: "[REDACTED]" } });
    expect(JSON.stringify(withTools)).not.toMatch(/private reasoning|secret chain|fixture-secret|fixture-token|private metadata/);
    expect(JSON.stringify(withTools[3]?.metadata?.tool_activity).length).toBeLessThan(4500);
    expect(withTools[4]?.metadata?.tool_activity).toMatchObject({ status: "failed", error: { message: "unavailable" } });
  } finally { index.close(); history.close(); store.close(); }
});

it("distinguishes a CLI question from a subsequent wait for a tool", async () => {
  const index = new Database(join(home, "state_5.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    mkdirSync(join(home, "sessions"));
    const path = join(home, "sessions", "rollout.jsonl");
    index.exec("create table threads(id, source, cwd, rollout_path, updated_at, archived)");
    index.prepare("insert into threads values ('cli','exec','/repo',?,unixepoch(),0)").run(path);
    writeFileSync(path, [
      { type: "session_meta", payload: { id: "cli" } },
      { type: "event_msg", payload: { type: "task_started", turn_id: "current" } }
    ].map(row => JSON.stringify(row) + "\n").join(""));
    const append = (payload: object) => appendFileSync(path, JSON.stringify({ type: "response_item", payload }) + "\n");
    const monitor = new ActivityMonitor(store);
    append({ type: "function_call", name: "request_user_input", call_id: "one" });
    expect((await monitor.snapshot()).items[0]).toMatchObject({ state: "waiting", questionPending: true });
    expect(await monitor.nativeQuestions()).toMatchObject([{ source: "codex-cli", questions: [{}] }]);
    append({ type: "function_call_output", call_id: "one" });
    append({ type: "function_call", name: "wait", call_id: "two" });
    const [item] = (await monitor.snapshot()).items;
    expect(item.state).toBe("working");
    expect(item.questionPending).toBeFalsy();
  } finally { index.close(); store.close(); }
});

it("offers only public pending Codex choices to the local UI and clears them when the turn ends", async () => {
  const index = new Database(join(home, "state_5.sqlite"));
  const path = join(home, "sessions", "rollout.jsonl");
  mkdirSync(join(home, "sessions"));
  index.exec("create table threads(id, source, cwd, rollout_path, updated_at, archived)");
  index.prepare("insert into threads values ('desktop','vscode','/repo',?,unixepoch(),0)").run(path);
  index.close();
  const questions = [
    { question: "Which mix?", options: [{ label: "Dry", description: "Original" }, { label: "Wet" }] },
    { question: "Hidden", isSecret: true, options: [{ label: "Secret" }] }
  ];
  writeFileSync(path, [
    { type: "session_meta", payload: { id: "desktop" } },
    { type: "event_msg", payload: { type: "task_started", turn_id: "current" } },
    { type: "response_item", payload: { type: "function_call", name: "request_user_input", call_id: "ask", arguments: JSON.stringify({ questions }) } }
  ].map(row => JSON.stringify(row) + "\n").join(""));
  const origin = "http://localhost:3766";
  const server = await startControlServer({ host: "localhost", port: 0, uiOrigin: origin });
  try {
    const url = `http://localhost:${(server.server.address() as AddressInfo).port}/api/control/questions/native?activity_id=codex:desktop`;
    expect((await fetch(url)).status).toBe(403);
    const read = async () => (await fetch(url, { headers: { origin } })).json();
    expect(await read()).toMatchObject({ questions: [{ source: "codex", questions: [
      { prompt: "Which mix?", options: [{ label: "Dry", description: "Original" }, { label: "Wet" }] }, {}
    ] }] });
    expect(JSON.stringify(await read())).not.toMatch(/Hidden|Secret/);
    appendFileSync(path, JSON.stringify({ type: "event_msg", payload: { type: "turn_aborted", turn_id: "current" } }) + "\n");
    expect(await read()).toEqual({ questions: [] });
  } finally { await server.close(); }
});

it("interleaves CLI rollout calls with public text and hides internal context", async () => {
  const index = new Database(join(home, "state_5.sqlite"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  mkdirSync(join(home, "sessions"));
  const path = join(home, "sessions", "rollout.jsonl");
  const payloads = [
    { type: "message", role: "user", content: [{ type: "input_text", text: "synthetic context" }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ["environments.environment_context"] } },
    { type: "message", role: "user", content: [{ type: "input_text", text: "please run" }] },
    { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "running" }] },
    { type: "function_call", name: "exec_command", call_id: "cli-call", arguments: '{"cmd":"printf hi"}' },
    { type: "message", role: "assistant", phase: "analysis", content: [{ type: "output_text", text: "private analysis" }] },
    { type: "function_call_output", call_id: "cli-call", output: "hi" },
    { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "done" }] }
  ];
  writeFileSync(path, [{ type: "session_meta", payload: { id: "cli" } }, ...payloads.map(payload => ({ type: "response_item", payload }))]
    .map(row => JSON.stringify(row)).join("\n") + "\n");
  try {
    index.exec("create table threads(id, source, cwd, rollout_path, updated_at, archived)");
    index.prepare("insert into threads values ('cli','exec','/repo',?,unixepoch(),0)").run(path);
    const monitor = new ActivityMonitor(store);
    expect((await monitor.snapshot()).items).toContainEqual(expect.objectContaining({ id: "codex:cli", source: "codex-cli" }));
    expect(monitor.messages("codex:cli").messages.map(row => row.text)).toEqual(["please run", "running", "done"]);
    const { messages } = monitor.messages("codex:cli", undefined, true);
    expect(messages.map(row => [row.role, row.text, row.phase])).toEqual([
      ["user", "please run", undefined], ["assistant", "running", "commentary"],
      ["tool", "exec_command", undefined], ["assistant", "done", "final"]
    ]);
    expect(messages[2]?.metadata?.tool_activity).toMatchObject({ call_id: "cli-call", status: "completed", command: "printf hi", output: "hi" });
  } finally { index.close(); store.close(); }
});

it("follows OpenChamber permissions, work and completion with a single managed session and its native child", async () => {
  const db = new Database(join(home, "opencode.db"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  let active = true, permission = true, form = true;
  const chamber = createServer((request, response) => {
    const data = request.url === "/api/session/active" ? active ? { ses_child: { type: "running" } } : {}
      : request.url === "/api/session/ses_child/form" && form ? [{ id: "question" }]
      : request.url === "/api/session/ses_child/permission" && permission ? [{ id: "approval" }] : [];
    response.end(JSON.stringify({ data }));
  });
  await new Promise<void>(resolve => chamber.listen(0, "localhost", resolve));
  vi.stubEnv("AGENT_CONTROL_OPENCHAMBER_PORT", String((chamber.address() as AddressInfo).port));
  try {
    const runId = store.createRun({ title: "Launch" }).run_id;
    const worker = store.createAgent({ runId, backend: "opencode-server", title: "Review", backendHandle: { sessionId: "ses_root" } });
    const monitor = new ActivityMonitor(store);
    expect((await monitor.snapshot()).items).toContainEqual(expect.objectContaining({ id: "openchamber:ses_child", state: "waiting", questionPending: true }));
    db.exec(`create table session_v2(id, parent_id, title, directory, time_updated, time_archived, model, time_idle, time_busy, time_suspended, idle_outcome, metadata);
      create table session_message(id, session_id, type, data, time_updated, seq);
      create table session_part(message_id, ordinal, type, data);
      insert into session_message values ('m1','ses_child','assistant','{"content":[{"type":"reasoning","text":"private"},{"type":"text","text":"first"},{"type":"tool","id":"inline","name":"read","state":{"status":"completed","input":{"path":"first.txt"},"content":[{"type":"text","text":"inline result"}]}}]}',1,1),
        ('m2','ses_child','assistant','{}',2,2), ('m3','ses_child','synthetic','{"text":"internal user context"}',1,3);
      insert into session_part values ('m2',3,'text','{"text":"third"}'),
        ('m2',2,'tool','{"id":"stored","name":"read","state":{"status":"error","input":{"path":"second.txt"},"error":{"message":"missing"}}}'),
        ('m2',1,'text','{"text":"second"}'), ('m2',4,'text','{"text":"synthetic text","synthetic":true}');
      insert into session_v2 values ('ses_root',null,'Root','/repo',unixepoch()*1000,null,null,2,1,null,'succeeded',null),
        ('ses_child','ses_root','Child','/repo',unixepoch()*1000,null,null,null,3,null,null,null)`);
    const first = await monitor.snapshot();
    expect(first.sources.openchamber).toBe("connected");
    expect(first.items).toHaveLength(2);
    expect(first.items).toContainEqual(expect.objectContaining({ id: "openchamber:ses_root", agentId: worker.agent_id }));
    expect(first.items).toContainEqual(expect.objectContaining({ parentId: "openchamber:ses_root", state: "waiting", questionPending: true }));
    expect(await monitor.nativeQuestions()).toMatchObject([{ activityId: "openchamber:ses_child", source: "openchamber", questions: [{}] }]);
    expect(monitor.messages("openchamber:ses_child").messages.map(row => row.text)).toEqual(["first", "second\nthird"]);
    const { messages } = monitor.messages("openchamber:ses_child", undefined, true);
    expect(messages.map(row => row.text)).toEqual(["first", "read", "second", "read", "third"]);
    expect(messages[1]?.metadata?.tool_activity).toMatchObject({ call_id: "inline", status: "completed",
      input: { path: "first.txt" }, output: [{ type: "text", text: "inline result" }] });
    expect(messages[3]?.metadata?.tool_activity).toMatchObject({ call_id: "stored", status: "failed", error: { message: "missing" } });
    form = false;
    const approval = (await monitor.snapshot()).items.find(row => row.parentId);
    expect(approval?.state).toBe("waiting");
    expect(approval?.questionPending).toBeFalsy();
    expect(await monitor.nativeQuestions()).toEqual([]);
    permission = false;
    expect((await monitor.snapshot()).items.find(row => row.parentId)?.state).toBe("working");
    active = false;
    db.exec("update session_v2 set idle_outcome='succeeded',time_idle=4 where id='ses_child'");
    expect((await monitor.snapshot()).items.find(row => row.parentId)?.state).toBe("completed");
  } finally { chamber.close(); db.close(); store.close(); }
});

it("matches a local OpenCode question to its project and session and clears it on rejection", async () => {
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  let pending = true;
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    const match = url.pathname === "/question" && url.searchParams.get("directory") === home;
    response.end(JSON.stringify(match && pending ? [{ sessionID: "ses_a", questions: [{}] }] : []));
  });
  await new Promise<void>(resolve => server.listen(0, "localhost", resolve));
  try {
    const runId = store.createRun({ title: "Test" }).run_id;
    for (const sessionId of ["ses_a", "ses_b"]) {
      store.createAgent({ runId, backend: "opencode-server", title: sessionId, status: "running", repoDir: home,
        backendHandle: { server: "http://localhost:" + (server.address() as AddressInfo).port, repoDir: home, sessionId } });
    }
    const monitor = new ActivityMonitor(store);
    const flagged = async () => (await monitor.snapshot()).items.filter(item => item.questionPending).map(item => item.id);
    expect(await flagged()).toEqual(["openchamber:ses_a"]);
    expect(await monitor.nativeQuestions()).toMatchObject([{ activityId: "openchamber:ses_a", questions: [{}] }]);
    pending = false;
    expect(await flagged()).toEqual([]);
  } finally { server.close(); store.close(); }
});

it("reads legacy OpenCode text and tools in part order", async () => {
  const db = new Database(join(home, "opencode.db"));
  const store = new SqliteStore();
  new PermissionRequests(store.db);
  try {
    db.exec(`create table session(id, parent_id, title, directory, time_updated, time_archived, model);
      insert into session values ('legacy',null,'Legacy','/repo',unixepoch()*1000,null,null);
      create table message(id, session_id, data, time_created, time_updated);
      insert into message values ('m','legacy','{"role":"assistant","finish":"stop"}',1,1);
      create table part(id, message_id, data);
      insert into part values ('c','m','{"type":"text","text":"done"}'),
        ('b','m','{"type":"tool","callID":"legacy-call","tool":"read","state":{"status":"completed","output":"cached"}}'),
        ('a','m','{"type":"text","text":"checking"}')`);
    const monitor = new ActivityMonitor(store);
    await monitor.snapshot();
    expect(monitor.messages("openchamber:legacy").messages.map(row => row.text)).toEqual(["checking\ndone"]);
    const { messages } = monitor.messages("openchamber:legacy", undefined, true);
    expect(messages.map(row => row.text)).toEqual(["checking", "read", "done"]);
    expect(messages[1]?.metadata?.tool_activity).toMatchObject({ call_id: "legacy-call", output: "cached" });
  } finally { db.close(); store.close(); }
});

it("merges Pi tool results into their calls without exposing thinking or synthetic messages", () => {
  const root = join(home, "sessions");
  mkdirSync(root);
  const path = join(root, "session.jsonl");
  writeFileSync(path, [
    { type: "session", id: "pi-session" },
    { type: "message", message: { role: "user", content: "synthetic", synthetic: true } },
    { type: "message", message: { role: "assistant", content: [
      { type: "text", text: "checking" }, { type: "thinking", thinking: "private" },
      { type: "toolCall", id: "pi-call", name: "read", arguments: { path: "example.txt" } },
      { type: "text", text: "continuing" }
    ] } },
    { type: "message", message: { role: "toolResult", toolCallId: "pi-call", toolName: "read",
      content: [{ type: "text", text: "example" }], isError: false } },
    { type: "message", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }
  ].map(row => JSON.stringify(row)).join("\n"));
  expect(piMessages(root, path, "pi-session").messages.map(row => row.text)).toEqual(["checking\ncontinuing", "done"]);
  const { messages } = piMessages(root, path, "pi-session", undefined, true);
  expect(messages.map(row => row.text)).toEqual(["checking", "read", "continuing", "done"]);
  expect(messages[1]?.metadata?.tool_activity).toMatchObject({ call_id: "pi-call", status: "completed",
    input: { path: "example.txt" }, output: [{ type: "text", text: "example" }] });
});

it("serves Pi sessions only to the local UI and reads public text only on demand", async () => {
  const origin = "http://localhost:3766";
  const root = join(home, "sessions");
  mkdirSync(root);
  const parent = join(root, "parent.jsonl");
  writeFileSync(parent, JSON.stringify({ type: "session", id: "parent" }));
  writeFileSync(join(root, "child.jsonl"), [
    { type: "session", id: "child", parentSession: parent },
    { type: "message", message: { role: "toolResult", content: "private command" } },
    { type: "message", message: { role: "assistant", stopReason: "stop", content: [
      { type: "thinking", text: "hidden" }, { type: "text", text: "public result" }
    ] } }
  ].map(row => JSON.stringify(row)).join("\n"));
  const server = await startControlServer({ host: "localhost", port: 0, uiOrigin: origin });
  try {
    const url = `http://localhost:${(server.server.address() as AddressInfo).port}/api/control/activity`;
    const detail = `${url}/messages?id=pi:child`;
    expect((await fetch(url)).status).toBe(403);
    expect((await fetch(detail, { headers: { origin: "http://localhost:9999" } })).status).toBe(403);
    const response = await fetch(url, { headers: { origin } });
    expect(response.headers.get("cache-control")).toBe("no-store");
    const result = await response.text();
    expect(JSON.parse(result).items).toContainEqual(expect.objectContaining({ id: "pi:child", parentId: "pi:parent", state: "completed" }));
    expect(result).not.toMatch(/public result|hidden|private command/);
    expect(await (await fetch(detail, { headers: { origin } })).json()).toEqual({ messages: [{ role: "assistant", text: "public result" }] });
  } finally { await server.close(); }
});
