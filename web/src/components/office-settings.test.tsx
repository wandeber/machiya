import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { defaultPreferences, parseOfficePreferences, setOfficePreference, wheelAction } from "@/lib/office-preferences";
import { CachePerformance, LastTurn, UsagePrivacy } from "./office-cache";
import { RecoverySettings } from "./office-quota-recovery";
import { StreamerSettings } from "./office-settings";
import { StatusPill } from "./ui";
import { SectionTabs } from "./section-tabs";
import { isOfficeSection } from "./settings-navigation";

afterEach(() => vi.unstubAllGlobals());

it("keeps streamer mode opt-in and stores it independently of existing preferences", () => {
  const key = "agent-control.office.privacy.streamer";
  const values = new Map([[key, "invalid"], ["agent-control.office.tour.paused", "true"],
    ["agent-control:calendar:v1", '{"ids":["private"],"view":"month"}'], ["agent-control:teams-preview-limit", "4"]]);
  const getItem = (name: string) => values.get(name) ?? null;
  const saved = new Map(values);
  vi.stubGlobal("window", { localStorage: { getItem, setItem: (name: string, value: string) => values.set(name, value) } });
  expect(parseOfficePreferences(getItem).streamerMode).toBe(false);
  expect(renderToStaticMarkup(<StreamerSettings/>)).toMatch(/aria-label="Streamer mode" aria-describedby=/);
  expect(setOfficePreference("streamerMode", true)).toBe(true);
  expect(parseOfficePreferences(getItem)).toEqual({ ...defaultPreferences, streamerMode: true, paused: true });
  setOfficePreference("streamerMode", false);
  expect(parseOfficePreferences(getItem)).toEqual({ ...defaultPreferences, paused: true });
  expect(values).toEqual(saved.set(key, "false")
    .set("machiya.office.privacy.streamer", "false")
    .set("machiya.office.tour.paused", "true"));
});

it("preserves the original pause preference and ignores invalid camera options", () => {
  const values = new Map([
    ["agent-control.office.tour.paused", "true"], ["agent-control.office.tour.pace", "unknown"],
    ["agent-control.office.tour.idle", "-100"], ["agent-control.office.camera.wheel", "system"],
    ["agent-control.office.zoom.company", "inside"]
  ]);
  const getItem = (key: string) => values.get(key) ?? null;
  expect(parseOfficePreferences(getItem)).toEqual({ ...defaultPreferences, paused: true });
  vi.stubGlobal("window", { localStorage: { getItem, setItem: (key: string, value: string) => values.set(key, value) } });
  setOfficePreference("idle", 60);
  setOfficePreference("pace", "quick");
  setOfficePreference("wheel", "pan");
  expect(parseOfficePreferences(getItem)).toEqual({ ...defaultPreferences, paused: true, idle: 60, pace: "quick", wheel: "pan" });
  expect(getItem("agent-control.office.zoom.company")).toBe("inside");
  setOfficePreference("paused", false);
  expect(getItem("agent-control.office.tour.paused")).toBe("false");
});

it("keeps pinch zoom while allowing explicit scroll behavior", () => {
  const event = { ctrlKey: false, metaKey: false, deltaMode: 0, deltaX: 0, deltaY: 100 };
  expect(wheelAction("auto", event)).toBe("zoom");
  expect(wheelAction("auto", { ...event, deltaX: 2 })).toBe("pan");
  expect(wheelAction("pan", event)).toBe("pan");
  expect(wheelAction("pan", { ...event, ctrlKey: true })).toBe("zoom");
  expect(wheelAction("zoom", { ...event, deltaY: 1 })).toBe("zoom");
});

it("recognizes settings links and restricts independent permissions to enabled profiles", () => {
  expect(["settings", "quota-recovery", "usage-privacy"].every(isOfficeSection)).toBe(true);
  expect(isOfficeSection("usage")).toBe(false);
  const client = new QueryClient();
  client.setQueryData(["office", "usage", "codex-recovery"], [
    { id: "team", label: "Team", enabled: true, external: true, allowCredits: false },
    { id: "other", label: "Other", enabled: false, allowCredits: false }
  ]);
  const html = renderToStaticMarkup(<QueryClientProvider client={client}><RecoverySettings/></QueryClientProvider>);
  expect(html).toContain("1 of 2 enabled");
  expect(html.match(/checked=""/g)).toHaveLength(2);
  expect(html.match(/disabled=""/g)).toHaveLength(2);
  expect(html).toContain("Allow use of existing credits");
});

it("shows a real zero cache hit and leaves missing data unknown", () => {
  const html = renderToStaticMarkup(<LastTurn harness="pi" turn={{
    startedAt: 1000, account: "unknown", first: { input: 100, cacheRead: 0 }, total: { input: 150 }, calls: 2,
  }}/>);
  expect(html.match(/role="meter"/g)).toHaveLength(1);
  expect(html).toContain('aria-valuenow="0"');
  expect(html).toContain("—");
});

it("keeps native display independent from the collection setting and links to the report", () => {
  vi.stubGlobal("window", {});
  const client = new QueryClient();
  client.setQueryData(["office", "usage", "cache", 7, ""], {
    settings: { showLast: true, collect: false, retentionDays: 30, excludedAccounts: [], excludedHarnesses: ["pi"] },
    groups: [], accounts: [], stored: 0
  });
  const html = renderToStaticMarkup(<QueryClientProvider client={client}>
    <UsagePrivacy/><CachePerformance scope={{}} days={7}/>
  </QueryClientProvider>);
  expect(html).toContain('href="#/usage/cache"');
  expect(html).toContain("Cache history is off");
  expect(html).toMatch(/aria-label="Show last user turn from native records"[^>]+checked/);
  expect(html).not.toMatch(/aria-label="Collect history for duration estimates"[^>]+checked/);
});

it("makes the selected report the single keyboard entry to the tab list", () => {
  const html = renderToStaticMarkup(<SectionTabs id="reports" label="Reports"
    options={[{ value: "limits", label: "Limits" }, { value: "cache", label: "Cache" }]}
    value="cache" onChange={() => {}} />);
  const tabs = html.match(/<button[^>]+>/g) ?? [];
  expect(tabs).toHaveLength(2);
  expect(tabs[0]).toContain('aria-selected="false"');
  expect(tabs[0]).toMatch(/tabindex="-1"/i);
  expect(tabs[1]).toContain('id="reports-cache"');
  expect(tabs[1]).toContain('aria-selected="true"');
  expect(tabs[1]).toMatch(/tabindex="0"/i);
  expect(tabs.every(tab => tab.includes('role="tab"') && tab.includes('aria-controls="reports-panel"'))).toBe(true);
});

it("keeps compact worker statuses distinct and readable", () => {
  const badge = (status: "completed" | "waiting_for_input" | "waiting_for_quota") =>
    renderToStaticMarkup(<StatusPill compact status={status} />);
  expect(badge("completed")).toContain("Done");
  expect(badge("waiting_for_input")).toContain("Waiting");
  expect(badge("waiting_for_quota")).toContain("Quota");
  expect(badge("waiting_for_quota")).toContain('title="Waiting for quota"');
});
