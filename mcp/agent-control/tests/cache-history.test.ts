import { afterEach, expect, it } from "vitest";
import Database from "../src/storage/database.js";
import { CacheHistory, cacheGroups } from "../src/usage/cache-history.js";
import { humanTurns, lastHumanTurn, usageAccount } from "../src/usage/cache-turn.js";
import type { UsageRecord } from "../src/usage/types.js";

const day = 86_400_000;
const accountKey = usageAccount("test", "secret-account")!;
const row = (at: number, kind: "user" | "automatic" | "retry" | "compaction" = "user"): UsageRecord => ({
  id: "request" + at, sessionId: "private thread", projectId: "private project", timestamp: at + 1, harness: "pi", provider: "test", model: "model",
  accountKey, turn: { key: "private turn" + at, startedAt: at, kind, config: "secret settings" },
  input: 100, cacheRead: 90, cacheWrite: 5, output: 4
});

let db: Database;
function history() {
  db = new Database(":memory:");
  return new CacheHistory(db);
}
afterEach(() => { db?.close(); });

it("keeps a cold first call visible through internal calls and automatic follow-ups", () => {
  const first = { ...row(10), cacheRead: 0 };
  const last = { ...row(12), turn: first.turn, cacheWrite: undefined };
  const rows = [row(100, "automatic"), row(3), last, first, row(90, "retry"), row(70, "compaction")];
  const turn = lastHumanTurn(rows, 0);
  expect(turn).toMatchObject({ calls: 2, gapMs: 6, first: { input: 100, cacheRead: 0, cacheWrite: 5 },
    total: { input: 200, cacheRead: 90, output: 8 }, following: "automatic" });
  expect(turn?.total.cacheWrite).toBeUndefined();
  expect(lastHumanTurn(rows, 11)).toBeUndefined();
});

it("excludes changes in the preceding request, intervening work and ambiguous counts", () => {
  const base = row(10);
  const test = (prior: UsageRecord) => [...humanTurns([prior, row(30)], 0)].at(-1)?.comparable;
  expect(test(base)).toBe(true);
  for (const prior of [row(10, "automatic"), row(10, "retry"), row(10, "compaction"), { ...base, accountKey: undefined },
    { ...base, accountKey: "other" }, { ...base, model: "other" }, { ...base, input: 500 },
    { ...base, turn: { ...base.turn!, config: "other" } }, { ...base, turn: { ...base.turn!, ambiguous: true } }]) {
    expect(test(prior)).toBe(false);
  }
  expect([...humanTurns([base, { ...row(30), cacheRead: undefined }], 0)][1].comparable).toBe(false);
});

it("defaults to native indicators only, enforces consent at insertion and never backfills paused or cleared intervals", () => {
  const stats = history();
  expect(stats.settings).toMatchObject({ showLast: true, collect: false, retentionDays: 30 });
  const rows = [row(10), row(30), row(60), row(100), row(120)];
  stats.capture(rows, 15);
  expect(stats.report(7, 15).stored).toBe(0);
  stats.update({ collect: true }, 20);
  stats.capture(rows, 50);
  stats.capture(rows, 50);
  expect(stats.report(7, 50).stored).toBe(1);
  stats.update({ collect: false }, 55);
  stats.capture(rows, 75);
  stats.update({ collect: true, showLast: false }, 80);
  stats.capture(rows, 130);
  const result = stats.report(7, 130);
  expect(result.stored).toBe(3);
  expect(stats.report(7, 130, { threadId: "other" }).groups).toHaveLength(0);
  expect(stats.report(7, 130, { projectId: "other" }).groups).toHaveLength(0);
  expect(stats.report(7, 130, { projectId: "private project", threadId: "private thread" }).groups).toEqual(result.groups);
  expect(result.groups[0].bins[0]).toMatchObject({ samples: 1, hits: 1, reuse: 0.9 });
  const persisted = JSON.stringify(db.prepare("select * from usage_cache_samples").all());
  expect(persisted).not.toMatch(/secret|private|request/);
  stats.update({ clear: true }, 140);
  stats.capture(rows, 150);
  expect(stats.report(7, 150).stored).toBe(0);
});

it("enforces account and client selection, retention even when disabled and strict settings", () => {
  const stats = history();
  expect(() => stats.update({ retentionDays: 0 })).toThrow();
  expect(() => stats.update({ excludedAccounts: ["secret-account"] })).toThrow();
  expect(() => stats.update({ collect: true, messages: [] })).toThrow();
  stats.update({ collect: true, excludedAccounts: [accountKey] }, 1);
  stats.capture([row(10)], 20);
  stats.update({ excludedAccounts: [], excludedHarnesses: ["pi"] }, 22);
  stats.capture([row(10), row(30)], 40);
  stats.update({ excludedHarnesses: [] }, 42);
  stats.capture([row(10), row(30), row(50)], 60);
  expect(stats.report(1, 60).stored).toBe(1);
  stats.update({ retentionDays: 1, collect: false }, 61);
  expect(stats.collectionStart(day + 100)).toBeUndefined();
  expect(stats.report(7, day + 100).stored).toBe(0);
});

it("requires sustained evidence, keeps groups separate and reports no upper bound after 24 hours", () => {
  const bin = (minutes: number, reused: number, n = 10) => Array.from({ length: n }, () => ({
    account: accountKey, provider: "test", model: "model", harness: "pi" as const, gap: minutes * 60_000,
    input: 100, reused, comparable: 1
  }));
  const two = [...bin(5, 95), ...bin(15, 0)];
  expect(cacheGroups(two)[0].estimate).toBeUndefined();
  const three = [...two, ...bin(30, 0)];
  expect(cacheGroups(three)[0].estimate).toEqual({ fromMinutes: 5, throughMinutes: 15, confidence: "moderate" });
  expect(cacheGroups([...three, ...bin(500, 35)])[0].estimate).toBeUndefined();
  const groups = cacheGroups([...three, ...bin(1441, 20, 1), { ...two[0], account: "other" }]);
  expect(groups).toHaveLength(2);
  expect(groups[0].estimate).toBeUndefined();
  expect(groups[0].longestMs).toBe(day + 60_000);
});
