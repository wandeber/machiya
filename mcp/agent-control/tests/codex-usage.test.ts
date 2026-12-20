import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lastHumanTurn } from "../src/usage/cache-turn.js";
import { continuation } from "../src/usage/codex-capacity.js";
import { codexNamespace } from "../src/usage/codex-cli-profiles.js";
import { collectCodexUsage } from "../src/usage/codex.js";

const desktop = "00000000-0000-4000-8000-000000000001";
const cli = "00000000-0000-4000-8000-000000000002";
const unknown = "00000000-0000-4000-8000-000000000003";
const started = Date.parse("2026-10-01T10:00:00Z");
const stamp = (offset: number) => new Date(started + offset).toISOString();
const row = (offset: number, type: string, payload: object) => ({ timestamp: stamp(offset), type, payload });
const usage = (input: number, output: number, cached?: number) => ({ input_tokens: input, output_tokens: output, total_tokens: input + output,
  cached_input_tokens: cached, reasoning_output_tokens: 0 });
const snapshot = (offset: number, total: object, last: object) => row(offset, "event_msg", { type: "token_count",
  info: { total_token_usage: total, last_token_usage: last } });
const rollout = (rows: object[]) => rows.map(value => JSON.stringify(value)).join("\n") + "\n";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "agent-control-codex-usage-"));
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("AGENT_CONTROL_HOME", home);
  vi.stubEnv("AGENT_CONTROL_DESKTOP_CLI_HOME", undefined);
  await mkdir(join(home, "sessions"));
  await mkdir(join(home, "archived_sessions"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe("Codex usage", () => {
  it("reconciles an upgraded rollout and its copies by native response without merging separate threads", async () => {
    const legacy = usage(100, 8, 15);
    const modern = { ...usage(150, 22, 30), cache_write_input_tokens: 12, reasoning_output_tokens: 5 };
    const repeated = usage(250, 30, 45);
    const native = row(4000, "token_usage_record", { thread_id: desktop, response_id: "resp-desktop", turn_id: "latest",
      model: "response-model", usage: modern, thread_token_usage: repeated });
    const log = rollout([
      row(0, "session_meta", { id: desktop, source: "exec", originator: "Codex Desktop", model_provider: "openai" }),
      row(1000, "turn_context", { model: "legacy-model", turn_id: "old" }),
      snapshot(2000, legacy, legacy),
      snapshot(3000, legacy, legacy),
      row(3500, "turn_context", { model: "configured-model", turn_id: "latest" }),
      native,
      snapshot(5000, repeated, modern),
    ]);
    const archive = zlib.zstdCompressSync ? "rollout-copy.jsonl.zst" : "rollout-copy.jsonl";
    await writeFile(join(home, "sessions", "rollout-desktop.jsonl"), log);
    await writeFile(join(home, "archived_sessions", archive), zlib.zstdCompressSync ? zlib.zstdCompressSync(log) : log);
    await writeFile(join(home, "sessions", "rollout-cli.jsonl"), rollout([
      row(0, "session_meta", { id: cli, source: "exec", originator: "codex_exec", model_provider: "openai", forked_from_id: desktop }),
      native,
      row(6000, "token_usage_record", { thread_id: cli, response_id: "resp-cli", model: "response-model", usage: modern }),
    ]));

    const result = await collectCodexUsage(started);

    expect(result.coverage).toEqual([{ source: "Codex rollouts", status: "available" }]);
    expect(result.entries).toMatchObject([
      { sessionId: `codex:${cli}`, harness: "codex-cli", model: "response-model", input: 150, output: 22, reasoning: 5, cacheWrite: 12, cacheRead: 30 },
      { sessionId: `codex:${desktop}`, harness: "codex", model: "response-model", input: 150, output: 22, reasoning: 5, cacheWrite: 12, cacheRead: 30, priceable: true },
      { sessionId: `codex:${desktop}`, harness: "codex", model: "legacy-model", input: 100, output: 8, cacheRead: 15 },
    ]);
    expect(result.entries[2]).not.toHaveProperty("cacheWrite");
  });

  it("anchors an older thread at its last snapshot and preserves unknown fields and models", async () => {
    await writeFile(join(home, "sessions", "rollout-legacy.jsonl"), rollout([
      row(0, "session_meta", { id: unknown, source: "vscode", originator: "agent-control" }),
      row(1000, "turn_context", { model: "first-model", turn_id: "first" }),
      snapshot(1200, usage(10, 4), usage(10, 4)),
      snapshot(1300, usage(20, 5), usage(10, 1)),
      row(2000, "event_msg", { type: "turn_started", turn_id: "second" }),
      row(2100, "turn_context", { model: "second-model", turn_id: "second" }),
      snapshot(2200, usage(60, 9), usage(40, 4)),
      snapshot(2400, usage(80, 14), usage(10, 2)),
    ]));

    const { entries } = await collectCodexUsage(started + 1500);

    expect(entries).toMatchObject([
      { sessionId: `codex:${unknown}`, harness: "codex-unknown", input: 20, output: 5, model: undefined },
      { sessionId: `codex:${unknown}`, harness: "codex-unknown", input: 40, output: 4, model: "second-model" },
    ]);
    for (const entry of entries) {
      expect(entry).not.toHaveProperty("cacheRead");
      expect(entry).not.toHaveProperty("cacheWrite");
      expect(entry).not.toHaveProperty("priceable");
    }
  });

  it("finds the latest real usage in a large rollout and reports incomplete coverage", async () => {
    const log = rollout([
      row(0, "session_meta", { id: desktop, originator: "Codex Desktop", model_provider: "openai" }),
      row(1000, "response_item", { type: "function_call_output", output: "private-content".repeat(500_000) }),
      row(2000, "token_usage_record", { thread_id: desktop, response_id: "resp-tail", model: "tail-model", usage: usage(3, 10, 0) }),
    ]);
    await writeFile(join(home, "sessions", "rollout-large.jsonl"), log);

    const result = await collectCodexUsage(started);

    expect(result.coverage).toMatchObject([{ status: "partial" }]);
    expect(result.entries).toMatchObject([{ sessionId: `codex:${desktop}`, model: "tail-model", input: 3, output: 10, cacheRead: 0 }]);
    expect(JSON.stringify(result)).not.toContain("private-content");
  });
});

it("resolves a named CLI profile and keeps the first request separate from follow-ups, compaction and recovery", async () => {
  const extra = join(home, "other");
  await mkdir(join(extra, "sessions"), { recursive: true });
  await writeFile(join(home, "codex-cli-profiles.json"), JSON.stringify({ version: 1, profiles: [{ home: extra, id: "team" }] }));
  const start = (offset: number, turn_id: string, text: string) => [
    row(offset, "event_msg", { type: "task_started", turn_id, turn_attribution: { turn_trigger: "exec" } }),
    row(offset + 1, "turn_context", { turn_id, model: "test", effort: "max" }),
    row(offset + 2, "event_msg", { type: "item_completed", turn_id, item: { type: "UserMessage", content: [{ text }] } })
  ];
  const call = (offset: number, turn_id: string, cached: number) => row(offset, "token_usage_record", {
    turn_id, thread_id: cli, response_id: "resp" + offset, usage: usage(100, 4, cached) });
  await writeFile(join(extra, "sessions", "rollout-cli.jsonl"), rollout([
    row(0, "session_meta", { id: cli, source: "exec", originator: "Codex Desktop", thread_source: "user", model_provider: "openai",
      creator_user_id: "private-name", creator_account_id: "private-account" }),
    ...start(1, "one", "private prompt"), call(10, "one", 0), ...start(60, "two", "second private prompt"),
    call(70, "two", 0), call(80, "two", 90), ...start(90, "three", continuation), call(100, "three", 90),
    ...start(120, "four", "text"), row(124, "compacted", {}), call(130, "four", 0),
    ...start(150, "five", "# Delegated Worker Dispatch"), call(160, "five", 0)
  ]));
  const { entries } = await collectCodexUsage(started);
  expect(entries[0].sessionId).toBe(`codex:${codexNamespace(await realpath(extra))}${cli}`);
  expect(entries[0].harness).toBe("codex-cli");
  expect(JSON.stringify(entries)).not.toContain("private");
  expect(entries.map(entry => entry.turn?.kind)).toEqual(["automatic", "compaction", "automatic", "user", "user", "user"]);
  expect(lastHumanTurn(entries, started)).toMatchObject({ gapMs: 50, calls: 2, effort: "max", model: "test",
    first: { input: 100, cacheRead: 0 }, total: { input: 200, cacheRead: 90 }, following: "automatic" });
});
