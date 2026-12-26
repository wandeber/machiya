import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ActivityMonitor } from "../src/activity/monitor.js";
import { NativeInbox } from "../src/core/native-inbox.js";
import { PermissionRequests } from "../src/core/permission-requests.js";
import { UserQuestions } from "../src/core/user-questions.js";
import Database from "../src/storage/database.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";

let home: string;
let index: Database.Database;
let store: SqliteStore;
const activity = "codex:operator";
const prompt = "Choose a mix";

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "native-inbox-"));
  vi.stubEnv("AGENT_CONTROL_HOME", home);
  vi.stubEnv("AGENT_CONTROL_DB", join(home, "control.sqlite"));
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "sessions"));
  vi.stubEnv("AGENT_CONTROL_OPENCODE_DB", join(home, "opencode.sqlite"));
  vi.stubEnv("AGENT_CONTROL_OPENCHAMBER_PORT", "0");
  index = new Database(join(home, "state_5.sqlite"));
  index.exec("create table threads(id, source, cwd, rollout_path, updated_at, archived)");
  store = new SqliteStore();
  new PermissionRequests(store.db);
});

afterEach(() => {
  store.close();
  index.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

it("persists one explicit answer by its public question identity and hides only that alert", async () => {
  index.exec("insert into threads values ('operator','vscode','/repo','',unixepoch(),0)");
  const history = new Database(join(home, "thread_history_1.sqlite"));
  try {
    history.exec(`create table thread_turns(thread_id, turn_id, status, started_at, completed_at, rollout_ordinal);
      insert into thread_turns values ('operator','turn-a','inProgress',unixepoch(),null,10);
      create table thread_items(thread_id, turn_id, item_type, item_id, item_json, rollout_ordinal)`);
    const projectQuestion = history.prepare("insert into thread_items values ('operator','turn-a','agentMessage',?,?,?)");
    const publicForm = JSON.stringify({ delivery: "async", questions: [
      { title: prompt, options: ["Dry", { label: "Private", isSecret: true }, "Wet"] }, { title: "Keep which take?" }
    ] });
    projectQuestion.run("call-a", publicForm, 11);
    const monitor = new ActivityMonitor(store);
    const inbox = new NativeInbox(store);
    const [[first, sibling]] = (await monitor.nativeQuestions()).map(group => group.questions);
    const id = first.nativeId!;
    expect(id).toMatch(/^native_[a-f0-9]{64}$/);
    expect(first.options).toEqual([{ id: "1", label: "Dry" }, { id: "3", label: "Wet" }]);
    expect(inbox.isPending(activity, id)).toBe(true);
    expect(inbox.isPending("codex:other", id)).toBe(false);
    expect(inbox.deliveries()).toEqual([]);
    const input = { activity_id: activity, native_id: id, option_id: "3" };
    expect(() => inbox.record({ ...input, option_id: "2" })).toThrow("Choose an option ID");
    expect(() => inbox.record({ ...input, text: "Conflicting inputs" })).toThrow("Provide one");
    const recorded = inbox.record(input);

    expect(recorded).toMatchObject({
      activity_id: activity, prompt, answer: { kind: "option", option_id: "3", label: "Wet" },
      target: { thread_id: "operator", turn_id: "turn-a", call_id: "call-a", question_index: 0, kind: "async" },
      delivery_state: "pending", confirmed_at: null, evidence: null, turn_acceptance: "unverified"
    });
    expect(inbox.isPending(activity, id)).toBe(false);
    expect(inbox.record(input)).toEqual(recorded);
    expect(() => inbox.record({ ...input, option_id: "1" })).toThrow("already recorded");
    expect((await monitor.nativeQuestions(undefined, 60_000))[0].questions).toEqual([sibling]);
    expect((await monitor.snapshot()).items[0]).toMatchObject({ state: "working", questionPending: true });
    expect(inbox.confirm({ native_id: id })).toEqual(recorded);

    const addReply = history.prepare("insert into thread_items values ('operator',?,'userMessage',?,?,?)");
    const body = (text: string) => JSON.stringify({ content: [{ type: "text", text }] });
    const envelope = (index: number, question: string) => "<send_user_message_question_reply>\n"
      + JSON.stringify([{ questionItemId: JSON.stringify(["request_user_input_async", "call-a", index]), question, answer: "Wet" }])
      + "\n</send_user_message_question_reply>";
    addReply.run("turn-a", "plain", body("Wet"), 12);
    addReply.run("turn-b", "wrong-turn", body(envelope(0, prompt)), 13);
    addReply.run("turn-a", "wrong-prompt", body(envelope(0, "A different prompt")), 14);
    expect(inbox.confirm({ native_id: id })).toEqual(recorded);

    const ownRequest = new UserQuestions(store, () => {}).askThread(
      { id: "operator", name: "Operator", project: "Test", directory: "/repo" },
      { title: "Managed request", request_key: "managed", questions: [{ id: "reply", prompt: "Keep this alert" }] }
    );
    const reopenedStore = new SqliteStore();
    try {
      const reopened = new NativeInbox(reopenedStore);
      expect(reopened.deliveries()).toEqual([recorded]);
      addReply.run("turn-a", "confirmed", body(envelope(0, prompt)), 15);
      projectQuestion.run("call-a", publicForm, 16);
      expect(reopened.confirm({ native_id: id })).toEqual(recorded);
      const remaining = (await monitor.nativeQuestions())[0].questions;
      expect(remaining).toEqual(expect.arrayContaining([{ prompt: "Keep which take?" }]));
      expect(remaining.every(question => question.nativeId === undefined)).toBe(true);
      history.prepare("delete from thread_items where rollout_ordinal=16").run();
      const confirmed = reopened.confirm({ native_id: id });
      expect(confirmed).toMatchObject({ delivery_state: "confirmed", evidence: "codex_native_reply", turn_acceptance: "unverified" });
      expect(confirmed.confirmed_at).toBeTruthy();
      expect(reopened.confirm({ native_id: id })).toEqual(confirmed);
      expect(reopened.deliveries()).toEqual([]);
      expect(reopened.deliveries({ native_id: id })).toEqual([confirmed]);
      expect(new UserQuestions(reopenedStore, () => {}).pending().map(item => item.question_id)).toEqual([ownRequest.question_id]);
    } finally { reopenedStore.close(); }
  } finally { history.close(); }
});

it("keeps an unacknowledged message visible across a restart without allowing a second dispatch", async () => {
  const thread = "01a00000-0000-7000-8000-000000000001";
  const id = "codex:" + thread;
  index.exec("alter table threads add column originator text");
  index.prepare("insert into threads values (?, 'vscode', '/repo', '', unixepoch(), 0, 'Codex Desktop')").run(thread);
  const history = new Database(join(home, "thread_history_1.sqlite"));
  history.exec(`create table thread_turns(thread_id, turn_id, status, started_at, completed_at, rollout_ordinal);
    create table thread_items(thread_id, turn_id, item_type, item_id, item_json, rollout_ordinal)`);
  history.prepare("insert into thread_turns values (?, 'turn', 'inProgress', unixepoch(), null, 1)").run(thread);
  history.prepare("insert into thread_items values (?, 'turn', 'agentMessage', 'card', ?, 2)").run(thread,
    JSON.stringify({ delivery: "async", questions: [{ title: prompt }] }));
  history.close();
  const question = (await new ActivityMonitor(store).nativeQuestions(id))[0].questions[0];
  const nativeId = question.nativeId!;
  const inbox = new NativeInbox(store);
  expect(() => inbox.reserveMessage(id, nativeId, "Dry", "wrong", "stale")).toThrow("changed");
  inbox.reserveMessage(id, nativeId, "Dry", "first", "turn");
  store.close();
  store = new SqliteStore();
  const reopened = new NativeInbox(store);
  expect((await new ActivityMonitor(store).nativeQuestions(id))[0].questions[0].messageReply).toBe("uncertain");
  expect(() => reopened.reserveMessage(id, nativeId, "Dry", "retry")).toThrow("already recorded or attempted");
  expect(() => reopened.record({ activity_id: id, native_id: nativeId, text: "Dry" })).toThrow("chat message");
  expect(reopened.deliveries()).toEqual([]);
});

it("requires a matching response from the original native blocking call", async () => {
  mkdirSync(join(home, "sessions"));
  const path = join(home, "sessions", "rollout.jsonl");
  index.prepare("insert into threads values ('operator','exec','/repo',?,unixepoch(),0)").run(path);
  const append = (type: string, payload: Record<string, unknown>) => appendFileSync(path, JSON.stringify({ type, payload }) + "\n");
  writeFileSync(path, "");
  append("session_meta", { id: "operator" });
  append("event_msg", { type: "task_started", turn_id: "one" });
  const call = (question: string) => append("response_item", { type: "function_call", name: "request_user_input", call_id: "ask",
    arguments: JSON.stringify({ questions: [{ id: "mix", question, options: [{ label: "Dry" }, { label: "Wet" }] }] }) });
  call(prompt);
  const monitor = new ActivityMonitor(store);
  const inbox = new NativeInbox(store);
  const native_id = (await monitor.nativeQuestions(activity))[0].questions[0].nativeId!;
  expect(() => inbox.reserveMessage(activity, native_id, "Written reply", "message")).toThrow("needs a native answer");
  const written = "  Use the custom mix\n";
  const recorded = inbox.record({ activity_id: activity, native_id, text: written });
  expect(recorded.answer).toEqual({ kind: "text", text: written });
  expect(await monitor.nativeQuestions(activity)).toEqual([]);
  const [waiting] = (await monitor.snapshot()).items;
  expect(waiting.state).toBe("waiting");
  expect(waiting.questionPending).toBeFalsy();

  const output = JSON.stringify({ answers: { mix: { answers: [`user_note: ${written}`] } } });
  append("response_item", { type: "function_call_output", call_id: "unrelated", output });
  expect(inbox.confirm({ native_id })).toEqual(recorded);
  append("response_item", { type: "function_call_output", call_id: "ask", output });
  append("event_msg", { type: "task_complete", turn_id: "one" });
  expect(inbox.confirm({ native_id })).toMatchObject({ delivery_state: "confirmed", turn_acceptance: "unverified" });

  append("event_msg", { type: "task_started", turn_id: "two" });
  call(prompt);
  const next = (await monitor.nativeQuestions(activity))[0].questions[0].nativeId!;
  expect(next).not.toBe(native_id);
  expect(inbox.isPending(activity, next)).toBe(true);
  append("event_msg", { type: "turn_aborted", turn_id: "two" });
  expect(() => inbox.record({ activity_id: activity, native_id: next, text: "Late" })).toThrow("no longer pending");
});
