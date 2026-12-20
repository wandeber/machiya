import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import Database from "../src/storage/database.js";
import { lastHumanTurn } from "../src/usage/cache-turn.js";
import { collectLocalUsage } from "../src/usage/local.js";

let directory: string;
const since = Date.parse("2026-12-01T00:00:00Z");
const at = (seconds: number) => since + seconds * 1000;
const date = (seconds: number) => new Date(at(seconds)).toISOString();

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "agent-control-usage-"));
  vi.stubEnv("AGENT_CONTROL_OPENCODE_DB", join(directory, "opencode.db"));
  vi.stubEnv("AGENT_CONTROL_HOME", directory);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(directory, "pi"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

test("OpenCode keeps distinct turns once across legacy projections and excludes inherited fork usage", async () => {
  const db = new Database(join(directory, "opencode.db"));
  db.exec(`
    create table session (id text primary key, time_created integer);
    create table session_v2 (id text primary key, time_created integer);
    create table message (id text primary key, session_id text, time_created integer, time_updated integer, data text);
    create table session_message (id text primary key, session_id text, time_created integer, time_updated integer, data text, type text);
  `);
  db.prepare("insert into session_v2 values (?, ?), (?, ?)").run("shared", at(0), "fork", at(6));
  db.prepare("insert into session values (?, ?), (?, ?)").run("shared", at(0), "legacy", at(0));
  const native = db.prepare("insert into session_message values (?, ?, ?, ?, ?, ?)");
  const legacy = db.prepare("insert into message values (?, ?, ?, ?, ?)");
  const tokens = { input: 100, cache: { read: 20, write: 5 }, output: 10, reasoning: 15 };
  const makeMessage = (seconds: number) => JSON.stringify({
    model: { id: "kimi", providerID: "opencode-go" }, tokens, time: { created: at(seconds), completed: at(seconds + 1) },
    content: [{ text: "private" }]
  });
  native.run("shared-message", "shared", at(1), at(2), makeMessage(1), "assistant");
  // A fork can give copied messages new projection IDs and insertion times.
  native.run("copied", "fork", at(6), at(7), makeMessage(1), "assistant");
  native.run("new-message", "fork", at(7), at(8), makeMessage(7), "assistant");
  legacy.run("shared-message", "shared", at(1), at(2), JSON.stringify({ role: "assistant", tokens }));
  legacy.run("legacy-message", "legacy", at(1), at(2), JSON.stringify({
    role: "assistant", providerID: "github-copilot", modelID: "gpt", tokens: { input: 4, output: 6 }
  }));
  db.close();

  const result = await collectLocalUsage(since);
  expect(result.entries).toHaveLength(3);
  const indexed = Object.fromEntries(result.entries.map(entry => [entry.id, entry]));
  expect(indexed["opencode:shared-message"]).toEqual({
    id: "opencode:shared-message", sessionId: "openchamber:shared", timestamp: at(2),
    harness: "opencode-unknown", model: "kimi", provider: "opencode-go",
    input: 125, output: 25, cacheRead: 20, cacheWrite: 5, reasoning: 15
  });
  expect(indexed["opencode:new-message"]?.sessionId).toBe("openchamber:fork");
  expect(indexed["opencode:legacy-message"]).toMatchObject({
    sessionId: "openchamber:legacy", provider: "github-copilot", model: "gpt"
  });
  expect(indexed["opencode:legacy-message"]?.cacheRead).toBeUndefined();
  expect(indexed["opencode:legacy-message"]?.input).toBeUndefined();
  expect(indexed["opencode:legacy-message"]?.output).toBeUndefined();
});

test("Pi counts native and managed responses, excluding repeated observations and copied fork history", async () => {
  const header = (id: string, seconds: number) => ({ type: "session", version: 3, id, timestamp: date(seconds) });
  const reply = (id: string, seconds: number, usage: Record<string, number>, provider = "github-copilot") => ({
    type: "message", id, timestamp: date(seconds),
    message: { role: "assistant", provider, model: "example", usage, stopReason: "stop", content: "private" }
  });
  function transcript(path: string, rows: object[]) {
    const file = join(directory, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    return file;
  }
  const ordinary = { input: 10, output: 5, cacheRead: 20, cacheWrite: 1, totalTokens: 36 };
  const first = reply("first", 3, ordinary);
  const original = transcript("pi/project/original.jsonl", [header("original", 0), first,
    reply("ttl-write", 4, { ...ordinary, cacheWrite1h: 1, reasoning: 2 })]);
  transcript("pi/fork.jsonl", [{ ...header("fork", 5), parentSession: original }, first,
    reply("fresh", 6, { ...ordinary, reasoning: 2 })]);
  transcript("runs/run1/agents/agent1/pi-rpc/pi/sessions/copy.jsonl", [
    header("original", 0), first
  ]);
  transcript("runs/run1/agents/agent2/pi-rpc/pi/sessions/managed.jsonl", [
    header("managed", 1), reply("first", 3, ordinary, "openai"),
    { type: "usage", id: "warm", timestamp: date(8), provider: "openai", model: "example",
      usage: { input: 0, output: 0, cacheRead: 3, cacheWrite: 0, totalTokens: 3 }
    }
  ]);
  transcript("pi/partial.jsonl", [
    header("partial", 1), reply("partial", 2, { input: 30, output: 5, cacheRead: 7 })
  ]);

  const result = await collectLocalUsage(since);
  expect(result.entries).toHaveLength(6);
  const indexed = Object.fromEntries(result.entries.map(entry => [entry.id, entry]));
  expect(indexed["pi:original:first"]).toMatchObject({
    sessionId: "pi:original", input: 31, output: 5, cacheRead: 20, cacheWrite: 1, priceable: true
  });
  expect(indexed["pi:original:first"]?.reasoning).toBeUndefined();
  expect(indexed["pi:original:ttl-write"]).toMatchObject({ input: 31, output: 5, reasoning: 2, priceable: false });
  expect(indexed["pi:fork:fresh"]).toMatchObject({ sessionId: "pi:fork", output: 5, reasoning: 2 });
  expect(indexed["pi:managed:first"]).toMatchObject({ sessionId: "pi:managed", provider: "openai" });
  expect(indexed["pi:managed:warm"]).toMatchObject({ input: 3, output: 0, priceable: true });
  expect(indexed["pi:partial:partial"]?.input).toBeUndefined();
  expect(indexed["pi:partial:partial"]?.cacheWrite).toBeUndefined();
  expect(indexed["pi:partial:partial"]?.priceable).toBe(false);
  expect(result.coverage).toContainEqual({ source: "Pi", status: "available" });
});

test("matches native Pi and OpenChamber calls to user activity without leaking message text", async () => {
  const db = new Database(join(directory, "opencode.db"));
  db.exec("create table session (id text, time_created integer); create table message (id text, session_id text, time_created integer, time_updated integer, data text)");
  db.prepare("insert into session values ('s', ?)").run(at(0));
  const add = db.prepare("insert into message values (?, 's', ?, ?, ?)");
  add.run("u", at(1), at(1), JSON.stringify({ role: "user", content: "private" }));
  for (const n of [2,3]) add.run("a" + n, at(n), at(n), JSON.stringify({ role: "assistant", client: "openchamber", parentID: "u",
    modelID: "example", providerID: "test", tokens: { input: 7, output: 1, cache: { read: 10, write: 3 } } }));
  db.close();
  mkdirSync(join(directory, "pi"));
  writeFileSync(join(directory, "pi", "thread.jsonl"), [
    { type: "session", version: 3, id: "pi", timestamp: date(0) },
    { type: "message", id: "u", timestamp: date(1), message: { role: "user", content: "private" } },
    { type: "message", id: "a", timestamp: date(2), message: { role: "assistant", usage: { input: 7, cacheRead: 0, cacheWrite: 3 } } },
    { type: "compaction", id: "c", timestamp: date(3), usage: { input: 50, cacheRead: 0, cacheWrite: 0 } }
  ].map(data => JSON.stringify(data)).join("\n"));
  const { entries } = await collectLocalUsage(since);
  expect(JSON.stringify(entries)).not.toContain("private");
  expect(lastHumanTurn(entries.filter(entry => entry.harness === "pi"), since)).toMatchObject({
    calls: 1, first: { input: 10, cacheRead: 0, cacheWrite: 3 }, following: "compaction" });
  expect(lastHumanTurn(entries.filter(entry => entry.harness === "openchamber"), since)).toMatchObject({
    calls: 2, first: { input: 20, cacheRead: 10, cacheWrite: 3 }, total: { input: 40 } });
});
