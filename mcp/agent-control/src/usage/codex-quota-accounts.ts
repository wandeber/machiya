import type { QuotaMeter, QuotaWindow } from "./types.js";

export interface CodexQuotaOwner {
  workspace: string;
  origin: string;
  plan: string;
  user?: string;
  email?: string;
}

export interface CodexQuotaReading {
  meter: QuotaMeter & { harness: "codex" | "codex-cli" };
  owner?: CodexQuotaOwner;
  configuredLabel?: string;
  windows?: { window: QuotaWindow; comparisonKey?: string }[];
}

const individualPlans = new Set(["free", "go", "plus", "pro", "prolite"]);

function sameQuotaOwner(a: CodexQuotaOwner, b: CodexQuotaOwner) {
  if (a.origin !== b.origin || a.workspace !== b.workspace || a.plan !== b.plan) return false;
  if (a.user && b.user) return a.user === b.user;
  // A verified personal workspace has a single owner. Older clients may only
  // provide the authenticated email for that owner. Shared workspaces need IDs.
  return individualPlans.has(a.plan) && !!a.email && a.email === b.email;
}

function remaining(window: QuotaWindow) {
  if (window.percent === undefined || !window.percentKind) return;
  return window.percentKind === "used" ? 100 - window.percent : window.percent;
}

function sharedUsageWindows(group: CodexQuotaReading[]): QuotaWindow[] {
  const windows: { window: QuotaWindow; harness: CodexQuotaReading["meter"]["harness"] }[] = [];
  const comparable = new Map<string, number>();
  for (const { meter, windows: samples = [] } of group) {
    for (const { window, comparisonKey } of samples) {
      const existing = comparisonKey ? comparable.get(comparisonKey) : undefined;
      const reading = { window, harness: meter.harness };
      if (existing === undefined) {
        if (comparisonKey) comparable.set(comparisonKey, windows.length);
        windows.push(reading);
      } else if ((remaining(window) ?? Infinity) < (remaining(windows[existing].window) ?? Infinity)) {
        windows[existing] = reading;
      }
    }
  }
  return windows.map(({ window, harness }) => windows.some(other => other.window !== window && other.window.label === window.label)
    ? { ...window, label: `${window.label} · ${harness === "codex" ? "Codex Desktop" : "Codex CLI"}` }
    : window);
}

function sharedBankedResets(group: CodexQuotaReading[]): QuotaMeter["bankedResets"] {
  const readings = group.flatMap(({ meter }) => meter.bankedResets ? [meter.bankedResets] : []);
  if (!readings.length) return;
  const availableCount = readings[0].availableCount;
  if (readings.some(reset => reset.availableCount !== availableCount)) return;
  const detailed = readings.filter(reset => reset.expirations === undefined || reset.expirations.length <= availableCount);
  if (!detailed.length) return { availableCount };
  const best = detailed.reduce((current, candidate) =>
    (candidate.expirations?.length ?? -1) > (current.expirations?.length ?? -1) ? candidate : current);
  if (!best.expirations) return { availableCount };
  // Two clients can have the same count but conflicting expiration dates.
  // Never combine separate snapshots into a list of unrelated credits.
  const frequencies = new Map<string | null, number>();
  for (const date of best.expirations) frequencies.set(date, (frequencies.get(date) ?? 0) + 1);
  for (const reading of detailed) {
    if (reading === best || !reading.expirations) continue;
    const remaining = new Map(frequencies);
    for (const date of reading.expirations) {
      const n = remaining.get(date);
      if (!n) return { availableCount };
      remaining.set(date, n - 1);
    }
  }
  return { availableCount, expirations: best.expirations };
}

/** Link only readings with a verified billing owner. Raw identities stay on the server. */
export function groupCodexQuotaReadings(readings: CodexQuotaReading[]): QuotaMeter[] {
  const groups: CodexQuotaReading[][] = [];
  for (const reading of readings) {
    const owner = reading.owner;
    const group = owner && groups.find(entries => entries.every(entry => entry.owner && sameQuotaOwner(owner, entry.owner)));
    if (group) group.push(reading);
    else groups.push([reading]);
  }
  return groups.map(group => {
    const first = group[0].meter;
    if (group.length === 1) return first;
    const sources = group.map(({ meter }) => ({ harness: meter.harness, accountLabel: meter.accountLabel, status: meter.status }));
    const windows = sharedUsageWindows(group);
    const bankedResets = sharedBankedResets(group);
    const status = windows.length === 0 ? bankedResets ? "partial" : "unavailable"
      : windows.every(window => window.percent !== undefined && window.resetsAt) ? "available" : "partial";
    const accountLabel = group.find(reading => reading.configuredLabel)?.configuredLabel ?? first.accountLabel
      ?? group.find(reading => reading.meter.accountLabel)?.meter.accountLabel;
    const result: QuotaMeter = { ...first, accountLabel, status, sources, windows, note: windows.length ? undefined : first.note };
    if (bankedResets) result.bankedResets = bankedResets;
    else delete result.bankedResets;
    return result;
  });
}
