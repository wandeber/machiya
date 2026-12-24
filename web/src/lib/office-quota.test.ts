import { expect, it } from "vitest";
import type { QuotaMeter } from "../../../mcp/agent-control/src/usage/types";
import { defaultPreferences, parseOfficePreferences } from "./office-preferences";
import { billboardLimits, formatBankedResetExpiration, quotaForSession, nextBillboardChange, prioritizePlan } from "./office-quota";

it("selects the quota for the harness and provider that started the turn", () => {
  const accounts: QuotaMeter[] = [
    { id: "personal", provider: "openai", harness: "codex", source: "native", status: "available", windows: [] },
    { id: "work", provider: "openai", harness: "openchamber", source: "account", status: "unavailable", windows: [] },
    { id: "copilot", provider: "github-copilot", harness: "openchamber", source: "account", status: "available", windows: [] }
  ];
  expect(quotaForSession(accounts, { source: "codex", provider: "openai" })?.id).toBe("personal");
  expect(quotaForSession(accounts, { source: "openchamber", provider: "openai" })?.id).toBe("work");
  expect(quotaForSession(accounts, { source: "openchamber", provider: "github-copilot" })?.id).toBe("copilot");
  expect(quotaForSession([accounts[0]], { source: "openchamber", provider: "openai" })).toBeUndefined();
  const otherAccount = { ...accounts[1], id: "other-work" };
  expect(quotaForSession([...accounts, otherAccount], { source: "openchamber", provider: "openai" })).toBeUndefined();
  expect(quotaForSession([...accounts, { ...otherAccount, activeAccount: true }], { source: "openchamber", provider: "openai" })?.id)
    .toBe("other-work");
});

it("keeps Codex CLI activity separate from Desktop and leaves ambiguous profiles unmatched", () => {
  const desktop: QuotaMeter = { id: "codex-account", provider: "openai", harness: "codex", source: "native", status: "available", windows: [] };
  const firstProfile: QuotaMeter = { ...desktop, id: "codex-cli:sandbox", harness: "codex-cli", accountLabel: "Sandbox" };
  const secondProfile: QuotaMeter = { ...firstProfile, id: "codex-cli:studio", accountLabel: "Studio" };
  const session = { source: "codex-cli", provider: "openai" } as const;
  expect(quotaForSession([desktop], session)).toBeUndefined();
  expect(quotaForSession([desktop, firstProfile], session)?.id).toBe(firstProfile.id);
  expect(quotaForSession([desktop, firstProfile, secondProfile], session)).toBeUndefined();
  expect(quotaForSession([firstProfile, secondProfile, desktop], { ...session, source: "codex" })?.id).toBe(desktop.id);
});

it("selects a shared quota for either client when the account can be resolved", () => {
  const shared: QuotaMeter = {
    id: "codex-cli:main", provider: "openai", harness: "codex-cli", source: "account", status: "available",
    windows: [{ label: "Weekly", unit: "%", percent: 40, percentKind: "remaining" }],
    sources: [{ harness: "codex-cli", status: "available" }, { harness: "codex", status: "unavailable" }],
  };
  const other: QuotaMeter = {
    id: "codex-cli:studio", provider: "openai", harness: "codex-cli", source: "account", status: "partial", windows: [],
  };
  expect(quotaForSession([shared], { source: "codex-cli" })?.id).toBe(shared.id);
  expect(quotaForSession([other, shared], { source: "codex" })?.id).toBe(shared.id);
  expect(quotaForSession([other, shared], { source: "codex-cli" })).toBeUndefined();
});

it("includes every reported window and puts the imminent reset first", () => {
  const now = Date.parse("2026-12-17T10:00:00Z");
  const windows: QuotaMeter["windows"] = [
    { label: "Monthly", unit: "%", percent: 67, percentKind: "remaining", resetsAt: "2027-01-01T10:00:00Z" },
    { label: "Weekly", unit: "%", percent: 16, percentKind: "used", resetsAt: "2026-12-18T10:00:00Z" },
    { label: "5-hour rolling", unit: "%", percent: 0, percentKind: "remaining", resetsAt: "2026-12-17T11:00:00Z" },
    { label: "Additional limit 2 · 2-day", unit: "%", percent: 31, percentKind: "remaining" }
  ];
  expect(billboardLimits(windows, now).map(({ label, figure }) => [label, figure])).toEqual([
    ["5-hour rolling", { kind: "percent", remaining: 0 }],
    ["Weekly", { kind: "percent", remaining: 84 }],
    ["Additional limit 2 · 2-day", { kind: "percent", remaining: 31 }],
    ["Monthly", { kind: "percent", remaining: 67 }]
  ]);
  expect(windows[0].label).toBe("Monthly");
});

it("uses the shortest reported period when a reset is unknown", () => {
  const windows: QuotaMeter["windows"] = [
    { label: "Weekly", unit: "%", percent: 32, percentKind: "remaining" },
    { label: "5-hour", unit: "%", percent: 55, percentKind: "remaining" }
  ];
  expect(billboardLimits(windows).map(window => window.label)).toEqual(["5-hour", "Weekly"]);
});

it("keeps explicit counts and unlimited quotas while omitting readings with no figure", () => {
  const windows: QuotaMeter["windows"] = [
    { label: "5-hour", unit: "%", resetsAt: "2026-12-17T11:00:00Z" },
    { label: "Weekly", unit: "%", percent: 100 },
    { label: "Monthly", unit: "%", percent: NaN, percentKind: "used" },
    { label: "AI Credits", unit: "AI credits", used: 0, limit: 250 },
    { label: "Requests", unit: "requests", remaining: 12 },
    { label: "Session", unit: "USD", unlimited: true }
  ];
  expect(billboardLimits(windows).map(({ label, figure }) => [label, figure])).toEqual([
    ["AI Credits", { kind: "count", amount: 0, total: 250, unit: "AI credits", status: "used" }],
    ["Requests", { kind: "count", amount: 12, unit: "requests", status: "left" }],
    ["Session", { kind: "unlimited" }]
  ]);
  expect(billboardLimits(windows.slice(0, 3))).toEqual([]);
});

it("waits only the remaining exposure, replacing stale requests with the latest plan", () => {
  const ids = ["a", "b", "c"];
  const first = { id: "a", since: 0 };
  const next = prioritizePlan(first, "b", 7000, 10);
  expect(nextBillboardChange(first, ids, defaultPreferences)).toEqual({ id: "b", at: 30000 });
  expect(nextBillboardChange(next, ids, defaultPreferences)).toEqual({ id: "b", at: 10000 });
  expect(nextBillboardChange(prioritizePlan(next, "c", 9000, 10), ids, defaultPreferences)).toEqual({ id: "c", at: 10000 });
  expect(prioritizePlan(next, "a", 9000, 10).pending).toBeUndefined();
  expect(prioritizePlan(next, "c", 10500, 10)).toEqual({ id: "c" });
  expect(nextBillboardChange(next, ["a", "c"], { ...defaultPreferences, signRotate: false })).toBeUndefined();
});

it("starts both clocks at the first displayed frame even if loading took longer than the minimum", () => {
  const ids = ["a", "b"];
  const queued = prioritizePlan({ id: "a" }, "b", 15000, 10);
  expect(nextBillboardChange(queued, ids, defaultPreferences)).toBeUndefined();
  const shown = { ...queued, since: 16000 };
  expect(nextBillboardChange(shown, ids, defaultPreferences)).toEqual({ id: "b", at: 26000 });
  expect(nextBillboardChange({ ...shown, pending: undefined }, ids, defaultPreferences)).toEqual({ id: "b", at: 46000 });
});

it("respects independent sign controls and the ten second floor", () => {
  const state = { id: "x", since: 2000, pending: "z" };
  const ids = ["x","y","z"];
  const options = { ...defaultPreferences, signPriority: false, signMinimum: 20, signInterval: 15 } as const;
  expect(nextBillboardChange(state, ids, options)).toEqual({ id: "y", at: 22000 });
  expect(nextBillboardChange(state, ids, { ...options, signRotate: false })).toBeUndefined();
  expect(nextBillboardChange(state, ids, { ...defaultPreferences, signRotate: false })).toEqual({ id: "z", at: 12000 });
  expect(parseOfficePreferences(() => "5").signMinimum).toBe(10);
  expect(parseOfficePreferences(() => "60").signInterval).toBe(60);
});

it("resolves a named CLI profile in a shared meter and rejects ambiguous matches", () => {
  const account: QuotaMeter = { id: "one", provider: "openai", source: "native", status: "available", windows: [],
    sources: [{ harness: "codex-cli", accountLabel: "Studio", status: "available" }] };
  const session = { source: "codex-cli", codexProfile: "Studio" } as const;
  const second = { ...account, id: "two", sources: undefined, accountLabel: "Other", harness: "codex-cli" as const };
  expect(quotaForSession([second, account], session)?.id).toBe("one");
  expect(quotaForSession([second], session)).toBeUndefined();
  expect(quotaForSession([second, account], { ...session, source: "codex" })?.id).toBe("one");
  expect(quotaForSession([second, account, { ...account, id: "duplicate" }], session)).toBeUndefined();
});

it("formats banked reset expirations in the user's local time zone", () => {
  const label = formatBankedResetExpiration("2026-12-17T00:00:00.000Z", "en-US", "Asia/Tokyo");
  expect(label).toContain("Dec 17, 2026");
  expect(label).toContain("9:00");
  expect(label).toMatch(/GMT\+9|JST/);
  expect(formatBankedResetExpiration("not-a-date", "en-US", "UTC")).toBeUndefined();
});
