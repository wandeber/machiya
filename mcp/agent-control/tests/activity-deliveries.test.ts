import { expect, it } from "vitest";
import { codexDeliveries } from "../src/activity/codex-deliveries.js";
import { openChamberDeliveries } from "../src/activity/openchamber.js";
import Database from "../src/storage/database.js";

it("reports a native Codex delivery only after the recipient projects its matching input", () => {
  const db = new Database(":memory:");
  try {
    const from = "01903d7c-ddcf-7296-a957-fd177a6d727c";
    const to = "01903d7c-ddcf-7296-a957-fd177a6d727d";
    const known = new Set([from, to]);
    const now = 1_798_000_000_000;
    const turn = "running-recipient-turn";
    const received = now - 50_000;
    db.exec(`create table thread_items (thread_id text, turn_id text, item_id text,
      rollout_ordinal integer, created_at_ms integer, started_at_ms integer, completed_at_ms integer,
      item_type text, item_json text)`);
    const insert = db.prepare("insert into thread_items values (?, ?, ?, ?, ?, ?, ?, ?, ?)");
    const receipt = {
      server: "codex_app", pluginId: "codex-app-tools@openai-bundled", tool: "send_message_to_thread", status: "completed",
      arguments: { hostId: "local", threadId: to, prompt: "sensitive request" },
      result: { content: [{ type: "text", text: JSON.stringify({ threadId: to, turnId: turn }) }] }
    };
    const delivery = {
      name: "send_message_to_thread", namespace: "codex_app",
      output: `<codex_delegation>\n  <source_thread_id>${from}</source_thread_id>\n  <input>sensitive request</input>\n</codex_delegation>`
    };
    insert.run(from, "sender-turn", "call", 1, now - 160_000, now - 160_000, now - 150_000, "mcpToolCall", JSON.stringify(receipt));
    insert.run(to, turn, "direct", 1, received, null, null, "userMessage", JSON.stringify(delivery));
    expect(codexDeliveries(db, now, known, [to])).toEqual([]);

    insert.run(to, turn, "received", 2, received, null, null, "functionCallOutput", JSON.stringify(delivery));
    insert.run(to, "another-turn", "unmatched", 3, received + 1, null, null, "functionCallOutput", JSON.stringify(delivery));
    insert.run(to, turn, "another-copy", 4, received + 2, null, null, "functionCallOutput", JSON.stringify(delivery));
    const result = [{ id: `codex-delivery:${to}:received`, from: `codex:${from}`, to: `codex:${to}`, observedAt: received }];
    expect(codexDeliveries(db, now, known, [to])).toEqual(result);
    expect(codexDeliveries(db, now + 5_000, known, [to])).toEqual(result);
    expect(codexDeliveries(db, now + 2 * 60_000, known, [to])).toEqual([]);

    // Desktop omits the host for local sends. An explicitly unknown or remote host is different.
    const update = db.prepare("update thread_items set item_json = ? where item_id = 'call'");
    for (const hostId of ["remote", null, undefined]) {
      update.run(JSON.stringify({ ...receipt, arguments: { ...receipt.arguments, hostId } }));
      expect(codexDeliveries(db, now, known, [to])).toEqual(hostId === undefined ? result : []);
    }

    const direct = { id: "native-input", clientId: "desktop-id", type: "userMessage" };
    insert.run(to, turn, direct.id, 5, now, now, now, "userMessage", JSON.stringify(direct));
    const internal = { ...direct, id: "internal-input", clientId: "agent-control-metadata" };
    insert.run(to, turn, internal.id, 6, now, now, now, "userMessage", JSON.stringify(internal));
    expect(codexDeliveries(db, now, known, [to])).toEqual([
      { id: `codex-input:${to}:${direct.id}`, to: `codex:${to}`, observedAt: now }, ...result
    ]);
  } finally { db.close(); }
});

it("reports a persisted OpenCode result for its parent and a direct input without sender attribution", () => {
  const db = new Database(":memory:");
  try {
    const now = 1_798_000_000_000;
    db.exec(`create table session_v2 (id text, parent_id text);
      insert into session_v2 values ('child', 'parent');
      create table session_message (id text, session_id text, time_created integer, type text, data text)`);
    const insert = db.prepare("insert into session_message values (?, ?, ?, ?, ?)");
    const payload = JSON.stringify({ metadata: { source: "subagent", childID: "child", state: "completed" }, text: "private result" });
    insert.run("result", "parent", now, "synthetic", payload);
    insert.run("wrong-parent", "another", now, "synthetic", payload);
    insert.run("direct", "parent", now, "user", payload);
    expect(openChamberDeliveries(db, now)).toEqual([
      { id: "openchamber-input:parent:direct", to: "openchamber:parent", observedAt: now },
      { id: "openchamber-delivery:parent:result", from: "openchamber:child", to: "openchamber:parent", observedAt: now }
    ]);
  } finally { db.close(); }
});
