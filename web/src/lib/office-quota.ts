import type { ActivityItem } from "@/lib/activity";
import type { QuotaMeter, QuotaWindow } from "../../../mcp/agent-control/src/usage/types";
import type { OfficePreferences } from "./office-preferences";

type SignSettings = Pick<OfficePreferences, "signMinimum" | "signInterval" | "signPriority" | "signRotate">;
export type BillboardState = { id: string; since?: number; lastActivity?: number; pending?: string };

// Only a change of account starts a new minimum exposure. A newer event
// supersedes a queued switch, even when it points back to the visible plan.
export function prioritizePlan(current: BillboardState, id: string, now: number, minimum: number): BillboardState {
  if (current.id !== id && current.since !== undefined && now >= current.since + minimum * 1000) return { id };
  return { ...current, lastActivity: now, pending: id === current.id ? undefined : id };
}

export function nextBillboardChange(current: BillboardState, ids: string[], settings: SignSettings) {
  const index = ids.indexOf(current.id);
  // Selection can precede the sign itself while the office scene is loading.
  if (current.since === undefined || index < 0 || ids.length < 2) return;
  const earliest = current.since + settings.signMinimum * 1000;
  if (settings.signPriority && current.pending && ids.includes(current.pending)) {
    return { id: current.pending, at: earliest };
  }
  if (settings.signRotate) return {
    id: ids[(index + 1) % ids.length],
    at: Math.max(earliest, Math.max(current.lastActivity ?? 0, current.since) + settings.signInterval * 1000)
  };
}

export function remainingPercent(window: QuotaWindow) {
  if (window.percent === undefined || !Number.isFinite(window.percent) || !window.percentKind) return;
  const percentage = window.percentKind === "remaining" ? window.percent : 100 - window.percent;
  return Math.max(0, Math.min(100, percentage));
}

type QuotaFigure = { kind: "unlimited" } | { kind: "percent"; remaining: number } |
  { kind: "count"; amount: number; total?: number; unit: string; status: "left" | "used" | "limit" };

function reportedCount(value?: number) {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function quotaFigure(window: QuotaWindow): QuotaFigure | undefined {
  if (window.unlimited) return { kind: "unlimited" };
  const percent = remainingPercent(window);
  if (percent !== undefined) return { kind: "percent", remaining: percent };
  const remaining = reportedCount(window.remaining);
  const used = reportedCount(window.used);
  const limit = reportedCount(window.limit);
  if (remaining !== undefined) return { kind: "count", amount: remaining, total: limit, unit: window.unit, status: "left" };
  if (used !== undefined) return { kind: "count", amount: used, total: limit, unit: window.unit, status: "used" };
  if (limit !== undefined) return { kind: "count", amount: limit, unit: window.unit, status: "limit" };
}

function windowMinutes(label: string) {
  const period = label.split(" · ").at(-1)?.toLowerCase().trim();
  if (period === "session") return 0;
  if (period === "daily") return 24 * 60;
  if (period === "weekly") return 7 * 24 * 60;
  if (period === "monthly") return 30 * 24 * 60;
  const duration = /^(\d+)-(minute|hour|day)(?: rolling)?$/.exec(period ?? "");
  if (duration) return Number(duration[1]) * (duration[2] === "day" ? 1440 : duration[2] === "hour" ? 60 : 1);
  return Infinity;
}

/** Present reported figures in order of their next reset or known window length. */
export function billboardLimits(windows: readonly QuotaWindow[], now = Date.now()) {
  return windows.flatMap(window => {
    const figure = quotaFigure(window);
    if (!figure) return [];
    const reset = Date.parse(window.resetsAt ?? "");
    const duration = windowMinutes(window.label);
    const priority = reset >= now ? reset - now : duration * 60_000;
    return [{ label: window.label, resetsAt: window.resetsAt, figure, priority }];
  }).sort((a, b) => Number(a.figure.kind === "unlimited") - Number(b.figure.kind === "unlimited") || a.priority - b.priority);
}

export function quotaHarness(meter: QuotaMeter) {
  if (meter.harness) return meter.harness;
  if (meter.id === "codex-account") return "codex";
  return meter.source.startsWith("OpenCode GET") ? "opencode" : "openchamber";
}

export function quotaHarnesses(meter: QuotaMeter) {
  return meter.sources?.length
    ? [...new Set(meter.sources.map(source => source.harness))]
    : [quotaHarness(meter)];
}

export function isNativeCodexQuota(meter: QuotaMeter) {
  return quotaHarnesses(meter).some(harness => harness === "codex" || harness === "codex-cli");
}

export function formatBankedResetExpiration(value: string, locale?: string, timeZone?: string) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return;
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
  };
  if (timeZone) options.timeZone = timeZone;
  return new Intl.DateTimeFormat(locale, options).format(timestamp);
}

export function quotaForSession(accounts: readonly QuotaMeter[], session: Pick<ActivityItem, "source" | "provider" | "codexProfile">) {
  const { source, codexProfile } = session;
  if (source === "codex" || source === "codex-cli") {
    if (codexProfile) {
      // A Desktop thread may be observed in a named CLI home. Use its profile,
      // including merged meters, before falling back to client-only attribution.
      const named = accounts.filter(account => isNativeCodexQuota(account) &&
        (account.accountLabel === codexProfile || account.sources?.some(item =>
          (item.harness === "codex" || item.harness === "codex-cli") && item.accountLabel === codexProfile)));
      return named.length === 1 ? named[0] : undefined;
    }
    const matches = accounts.filter(account => quotaHarnesses(account).includes(source));
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (session.source !== "openchamber" || !session.provider) return;
  const provider = session.provider === "codex" ? "openai" : session.provider;
  const matches = accounts.filter(account => quotaHarnesses(account).includes("openchamber") && account.provider === provider);
  // The provider alone cannot identify the account when several are saved.
  return matches.length === 1 ? matches[0] : matches.find(account => quotaHarness(account) === "openchamber" && account.activeAccount);
}
