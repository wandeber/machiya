import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { startControlServer } from "../src/control-server.js";

it("allows only the local console to manage history and read current counters independently", async () => {
  const home = mkdtempSync(join(tmpdir(), "cache-api-"));
  vi.stubEnv("AGENT_CONTROL_HOME", home);
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("AGENT_CONTROL_DESKTOP_CLI_HOME", undefined);
  vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", join(home, "pi"));
  vi.stubEnv("AGENT_CONTROL_OPENCODE_DB", join(home, "unused.db"));
  mkdirSync(join(home, "sessions"));
  const thread_id = "00000000-0000-4000-8000-000000000003";
  const timestamp = new Date(Date.now() - 15_000).toISOString();
  const turn_id = "one";
  writeFileSync(join(home, "sessions", "rollout-one.jsonl"), [
    { type: "session_meta", payload: { id: thread_id, source: "cli", model_provider: "openai" } },
    { type: "event_msg", payload: { type: "task_started", turn_id } },
    { type: "turn_context", payload: { turn_id, model: "example" } },
    { type: "event_msg", payload: { type: "user_message", message: "private" } },
    { type: "token_usage_record", payload: { thread_id, turn_id, response_id: "r", usage: { input_tokens: 90, cached_input_tokens: 30, output_tokens: 3 } } }
  ].map(event => JSON.stringify({ timestamp, ...event })).join("\n"));
  const origin = "http://localhost:3811";
  const server = await startControlServer({ host: "localhost", port: 0, uiOrigin: origin });
  try {
    const address = server.server.address();
    if (!address || typeof address === "string") throw new Error("Missing console port");
    const url = `http://localhost:${address.port}/api/control/usage`;
    const get = async () => (await fetch(url, { headers: { origin } })).json();
    const post = (body: object, from = origin) => fetch(url + "/cache", {
      method: "POST", headers: { origin: from, "content-type": "application/json" }, body: JSON.stringify(body)
    });
    expect((await post({ collect: true }, "http://localhost:3911")).status).toBe(403);
    expect((await post({ retentionDays: -1 })).status).toBe(400);
    expect((await get()).threads[0].lastTurn.first).toMatchObject({ input: 90, cacheRead: 30 });
    expect(await (await post({ showLast: false })).json()).toMatchObject({ settings: { showLast: false, collect: false }, stored: 0 });
    expect((await get()).threads[0].lastTurn).toBeUndefined();
    expect(await (await post({ collect: true })).json()).toMatchObject({ settings: { collect: true }, stored: 0 });
    expect(await (await post({ collect: false })).json()).toMatchObject({ settings: { collect: false }, stored: 0 });
    expect(await (await post({ clear: true })).json()).toMatchObject({ stored: 0, groups: [] });
  } finally {
    await server.close();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});
