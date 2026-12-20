import { z } from "zod";
import { ControllerError } from "../core/errors.js";
import type Database from "../storage/database.js";
import { humanTurns, opaqueMetric } from "./cache-turn.js";
import type { CacheBin, CacheGroup, CachePreferences, CacheReport, UsageHarness, UsageRecord, UsageScope } from "./types.js";

const day = 86_400_000;
const accountKey = z.string().regex(/^(?:[0-9a-f]{20}|unknown)$/);
const harness = z.enum(["codex", "codex-cli", "codex-unknown", "pi", "openchamber", "opencode", "opencode-unknown"]);
const preferences = z.object({
  showLast: z.boolean(), collect: z.boolean(), retentionDays: z.number().int().min(1).max(365),
  excludedAccounts: z.array(accountKey).max(256), excludedHarnesses: z.array(harness).max(7)
}).strict();
const change = z.union([z.object({ clear: z.literal(true) }).strict(),
  preferences.partial().refine(value => Object.keys(value).length > 0)]);
const defaults: CachePreferences = { showLast: true, collect: false, retentionDays: 30, excludedAccounts: [], excludedHarnesses: [] };

type Observation = {
  account: string; harness: UsageHarness; provider: string; model: string;
  gap: number | null; input: number | null; reused: number | null; comparable: number;
};
const boundaries = [5, 15, 30, 60, 120, 240, 480, 720, 1440, null];

function confidenceInterval({ hits, samples }: CacheBin) {
  // 95% Wilson score interval for the proportion of calls reporting any reuse.
  const p = hits / samples, z = 1.96, factor = 1 + z * z / samples;
  const center = (p + z * z / (2 * samples)) / factor;
  const radius = z * Math.sqrt(p * (1 - p) / samples + z * z / (4 * samples * samples)) / factor;
  return { low: center - radius, high: center + radius };
}

function estimate(bins: CacheBin[]): CacheGroup["estimate"] {
  // Require a populated baseline, a decline and independent confirmation
  // in the following bin. Sparse data or a later rebound give no estimate.
  for (let i = 1; i < bins.length - 1; i++) {
    const [base, next, later] = bins.slice(i - 1, i + 2);
    const minimum = Math.min(base.samples, next.samples, later.samples);
    if (minimum < 8 || base.hits / base.samples < 0.75) continue;
    const floor = confidenceInterval(base).low;
    if (bins.slice(i).some(bin => bin.samples >= 8 && confidenceInterval(bin).high >= floor)) continue;
    return { fromMinutes: base.throughMinutes!, throughMinutes: next.throughMinutes!, confidence: minimum >= 30 ? "high" : "moderate" };
  }
}

export function cacheGroups(rows: Iterable<Observation>): CacheGroup[] {
  const groups = new Map<string, CacheGroup>();
  const tokens = new Map<CacheBin, { read: number; input: number }>();
  for (const { account, harness, provider, model, input, reused, gap, comparable } of rows) {
    const key = JSON.stringify([account, harness, provider, model]);
    let group = groups.get(key);
    if (!group) {
      group = { account, harness, provider: provider || undefined, model: model || undefined, observations: 0,
        bins: boundaries.map(throughMinutes => ({ throughMinutes, samples: 0, hits: 0 })) };
      groups.set(key, group);
    }
    group.observations++;
    if (gap === null || !input || reused === null || reused > input) continue;
    if (reused > 0) group.longestMs = Math.max(group.longestMs ?? 0, gap);
    if (!comparable) continue;
    const bin = group.bins.find(bin => bin.throughMinutes === null || gap <= bin.throughMinutes * 60_000)!;
    bin.samples++;
    if (reused > 0) bin.hits++;
    const totals = tokens.get(bin) ?? { read: 0, input: 0 };
    totals.read += reused;
    totals.input += input;
    tokens.set(bin, totals);
    bin.reuse = totals.read / totals.input;
  }
  for (const group of groups.values()) {
    if ((group.longestMs ?? 0) <= day) group.estimate = estimate(group.bins);
  }
  return [...groups.values()].sort((a, b) => b.observations - a.observations);
}

export class CacheHistory {
  private accounts = new Set<string>();

  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS usage_cache_preferences (
        id INTEGER PRIMARY KEY CHECK(id=1), settings TEXT NOT NULL, since INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_cache_samples (
        key TEXT PRIMARY KEY, at INTEGER NOT NULL, account TEXT NOT NULL, harness TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, thread TEXT NOT NULL, project TEXT NOT NULL,
        gap INTEGER, previousInput INTEGER,
        input INTEGER, reused INTEGER, written INTEGER, comparable INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_cache_time ON usage_cache_samples(at);`);
  }

  private state() {
    const row = this.db.prepare("SELECT settings, since FROM usage_cache_preferences WHERE id=1").get() as
      { settings: string; since: number } | undefined;
    return row ? { settings: preferences.parse(JSON.parse(row.settings)), since: row.since } : { settings: defaults, since: 0 };
  }

  get settings() { return this.state().settings; }

  collectionStart(now: number) {
    const { since, settings } = this.state();
    this.prune(settings, now);
    if (settings.collect) return Math.max(since, now - Math.min(30, settings.retentionDays) * day);
  }

  private prune(settings: CachePreferences, now: number) {
    const cutoff = now - settings.retentionDays * day;
    const earliest = this.db.prepare("SELECT MIN(at) FROM usage_cache_samples").pluck().get() as number | null;
    if (earliest !== null && earliest < cutoff) {
      this.db.prepare("DELETE FROM usage_cache_samples WHERE at < ?").run(cutoff);
    }
  }

  update(body: unknown, now = Date.now()) {
    const result = change.safeParse(body);
    if (!result.success) throw new ControllerError("Choose valid cache statistics settings.", "validation");
    this.db.transaction(() => {
      const current = this.state();
      const clear = "clear" in result.data;
      const settings = clear ? current.settings : { ...current.settings, ...result.data };
      const reset = clear || settings.collect !== current.settings.collect ||
        "excludedAccounts" in result.data || "excludedHarnesses" in result.data;
      if (clear) this.db.prepare("DELETE FROM usage_cache_samples").run();
      this.db.prepare("INSERT OR REPLACE INTO usage_cache_preferences VALUES (1, ?, ?)").run(
        JSON.stringify(settings), reset ? now : Math.max(current.since, now - Math.min(current.settings.retentionDays, settings.retentionDays) * day));
      this.prune(settings, now);
    }).immediate();
  }

  rememberAccounts(records: UsageRecord[]) {
    for (const record of records) this.accounts.add(record.accountKey ?? "unknown");
  }

  capture(records: UsageRecord[], now = Date.now()) {
    const threads = new Map<string, UsageRecord[]>();
    for (const row of records) {
      if (row.timestamp > now) continue;
      const rows = threads.get(row.sessionId) ?? [];
      rows.push(row);
      threads.set(row.sessionId, rows);
    }
    // Re-read consent under the same write lock as insertion. A slow native
    // scan may finish after a pause, filter change, deletion or re-enable.
    this.db.transaction(() => {
      const { settings, since } = this.state();
      if (!settings.collect) return;
      const insert = this.db.prepare(`INSERT OR IGNORE INTO usage_cache_samples
        (key, at, account, harness, provider, model, thread, project, gap, previousInput, input, reused, written, comparable)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const cutoff = Math.max(since, now - settings.retentionDays * day);
      for (const rows of threads.values()) {
        for (const { first, previous, account, turn, gapMs, comparable } of humanTurns(rows, cutoff)) {
          if (turn.startedAt <= since || settings.excludedAccounts.includes(account) || settings.excludedHarnesses.includes(first.harness)) continue;
          const prior = previous?.timestamp > cutoff && previous.accountKey === first.accountKey && previous.harness === first.harness;
          insert.run(opaqueMetric(first.sessionId, turn.key), turn.startedAt, account, first.harness, first.provider ?? "",
            first.model ?? "", opaqueMetric(first.sessionId), opaqueMetric(first.projectId ?? "no-project"),
            prior ? gapMs ?? null : null, prior ? previous.input ?? null : null, first.input ?? null,
            first.cacheRead ?? null, first.cacheWrite ?? null, Number(prior && comparable));
        }
      }
    }).immediate();
  }

  report(days: number, now = Date.now(), scope: Pick<UsageScope, "threadId" | "projectId"> = {}): CacheReport {
    const settings = this.settings;
    this.prune(settings, now);
    const rows = this.db.prepare(`SELECT account, harness, provider, model, gap, input, reused, comparable
      FROM usage_cache_samples WHERE at >= ? AND at <= ?
        AND (@thread IS NULL OR thread = @thread) AND (@project IS NULL OR project = @project)`)
      .iterate(now - days * day, now, { thread: scope.threadId ? opaqueMetric(scope.threadId) : null,
        project: scope.projectId ? opaqueMetric(scope.projectId) : null }) as Iterable<Observation>;
    const groups = cacheGroups(rows);
    const accounts = this.db.prepare("SELECT DISTINCT account FROM usage_cache_samples").pluck().all() as string[];
    return { settings, groups, accounts: [...new Set([...this.accounts, ...accounts, ...settings.excludedAccounts])].sort(),
      stored: this.db.prepare("SELECT COUNT(*) FROM usage_cache_samples").pluck().get() as number };
  }
}
