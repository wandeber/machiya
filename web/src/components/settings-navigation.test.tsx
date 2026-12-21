import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { ConsoleSelectionProvider } from "./console-selection";
import { DesktopNavigation, desktopShortcut, isDesktopDestination } from "./desktop-navigation";
import { SettingsLayout, isSettingsSection, type SettingsSection } from "./settings-navigation";

afterEach(() => vi.unstubAllGlobals());

function setWindow(mode: "desktop" | "web" | "embedded") {
  const host = {
    __AGENT_CONTROL_DESKTOP__: mode === "desktop" ? "main" : undefined,
    __AGENT_CONTROL_PLATFORM__: mode === "desktop" ? "macos" : undefined,
    matchMedia: () => ({ matches: false })
  };
  vi.stubGlobal("window", Object.assign(host, { parent: mode === "embedded" ? {} : host }));
}

function settings(section: SettingsSection) {
  return renderToStaticMarkup(<ConsoleSelectionProvider>
    <SettingsLayout section={section} onSelect={() => {}}><div>Content</div></SettingsLayout>
  </ConsoleSelectionProvider>);
}

it("moves automation into Settings while preserving the native destinations", () => {
  setWindow("desktop");
  const rail = renderToStaticMarkup(<ConsoleSelectionProvider>
    <DesktopNavigation screen="office" onNavigate={() => {}} unreadCounts={{}} />
  </ConsoleSelectionProvider>);
  expect(rail).toContain('aria-label="Settings"');
  expect(rail).not.toMatch(/aria-label="(Agents|Flows)"/);
  expect(rail).toContain('aria-label="Usage" aria-keyshortcuts="Meta+8"');
  expect(isDesktopDestination("agents")).toBe(true);
  expect(isDesktopDestination("flows")).toBe(true);
  expect(isDesktopDestination("toString")).toBe(false);
  expect(desktopShortcut("calendar", true).keys).toBe("Control+Alt+2");
  const html = settings("agents");
  expect(html).toContain('aria-current="page" aria-keyshortcuts="Meta+7"');
  expect(html).toContain('aria-keyshortcuts="Meta+6"');
  expect(html).toContain('aria-label="Back to app"');
});

it("shows one source-free destination and unread indicator for both message rooms while sharing", () => {
  setWindow("desktop");
  for (const screen of ["teams", "telegram"]) {
    const rail = renderToStaticMarkup(<ConsoleSelectionProvider>
      <DesktopNavigation screen={screen} streamerMode onNavigate={() => {}} unreadCounts={{ teams: 3, telegram: 2 }}/>
    </ConsoleSelectionProvider>);
    expect(rail).toContain('aria-current="page" aria-label="Messages, 5 unread"');
    expect(rail).not.toMatch(/teams|telegram|lucide-send/i);
  }
});

it("shows one active section across preferences and automation on the web", () => {
  setWindow("web");
  const sections = ["settings", "quota-recovery", "usage-privacy", "agents", "flows"];
  expect(sections.every(isSettingsSection)).toBe(true);
  expect(isSettingsSection("subagents")).toBe(false);
  expect(isSettingsSection("usage")).toBe(false);
  const html = settings("quota-recovery");
  expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  expect(html).toMatch(/aria-current="page"[^>]*>[^]*?Quota recovery<\/button>/);
  expect(html).not.toContain("aria-keyshortcuts");
  for (const label of ["Camera &amp; tour", "Usage &amp; privacy", "Agents", "Flows"]) {
    expect(html).toContain(label);
  }
});

it("keeps the embedded panel limited to the automation catalogs", () => {
  setWindow("embedded");
  const html = settings("flows");
  expect(html).toContain('aria-label="Automation"');
  expect(html).toContain("Agents");
  expect(html).toContain("Flows");
  expect(html).not.toContain('aria-label="Preferences"');
  expect(html).not.toContain('aria-label="Connection');
});
