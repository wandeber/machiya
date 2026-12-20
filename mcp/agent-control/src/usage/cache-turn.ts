import { createHash } from "node:crypto";
import { continuation } from "./codex-capacity.js";
import type { TurnUsage, UsageRecord, UsageTokens } from "./types.js";

export function opaqueMetric(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function usageAccount(provider: string | undefined, account: unknown, user?: unknown) {
  if (!provider || typeof account !== "string" || !account ||
      (user !== undefined && (typeof user !== "string" || !user))) return;
  return opaqueMetric(provider, account, user).slice(0, 20);
}

/** Inspect only the dispatch marker in memory. Never return message text. */
export function automaticMessage(content: unknown) {
  const values = Array.isArray(content) ? content : [content];
  return values.some(value => {
    const text = typeof value === "string" ? value : (value as { text?: unknown } | null)?.text;
    if (typeof text !== "string") return false;
    const prefix = text.trimStart();
    return prefix.startsWith(continuation) || /^(# Delegated Worker Dispatch\b|<turn_aborted>|<subagent_notification>|<environment_context>|<system-reminder>|# AGENTS\.md instructions\b)/i.test(prefix);
  });
}

function tokens(rows: UsageRecord[]) {
  const totals: UsageTokens = {};
  for (const key of ["input", "cacheRead", "cacheWrite", "output", "reasoning"] as const) {
    if (rows.every(row => row[key] !== undefined)) totals[key] = rows.reduce((sum, row) => sum + row[key]!, 0);
  }
  return totals;
}

/** Rows belong to one thread. A response timestamp is the best available
 * end of the preceding call, not the time the provider received the prompt. */
export function* humanTurns(rows: UsageRecord[], since: number) {
  rows.sort((a, b) => a.timestamp - b.timestamp);
  for (let i = 0; i < rows.length;) {
    const first = rows[i], turn = first.turn, previous = rows[i - 1];
    let end = i + 1;
    if (turn) while (end < rows.length && rows[end].turn?.key === turn.key) end++;
    const start = i;
    i = end;
    if (!turn || turn.kind !== "user" || turn.startedAt < since || turn.startedAt > first.timestamp) continue;
    const gapMs = previous && previous.timestamp <= turn.startedAt ? turn.startedAt - previous.timestamp : undefined;
    const account = first.accountKey ?? "unknown";
    const comparable = Boolean(gapMs && first.input && first.cacheRead !== undefined && first.cacheRead <= first.input &&
      previous?.input && previous.turn?.kind === "user" && !previous.turn.ambiguous && !turn.ambiguous &&
      first.accountKey && first.accountKey === previous.accountKey && first.provider && first.provider === previous.provider &&
      first.model && first.model === previous.model && !first.harness.endsWith("-unknown") && first.harness === previous.harness &&
      first.projectId === previous.projectId && turn.config && turn.config === previous.turn.config &&
      // Large prefix shifts make it unsafe to attribute a miss to inactivity.
      first.input >= previous.input * 0.8 && first.input <= previous.input * 1.5);
    yield { first, turn, previous, account, gapMs, comparable, start, end };
  }
}

export function lastHumanTurn(rows: UsageRecord[], since: number): TurnUsage | undefined {
  let latest;
  for (const turn of humanTurns(rows, since)) latest = turn;
  if (!latest) return;
  const { first, turn, account, gapMs, start, end } = latest;
  const following = rows.at(-1)?.turn;
  return {
    startedAt: turn.startedAt, model: first.model, provider: first.provider, effort: turn.effort, account, gapMs,
    first: tokens([first]), total: tokens(rows.slice(start, end)), calls: end - start,
    following: end < rows.length ? following?.kind ?? "unknown" : undefined
  };
}
