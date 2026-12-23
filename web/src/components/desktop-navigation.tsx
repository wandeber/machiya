import { getPreference, setPreference } from "../lib/machiya-storage";
import { Activity, CalendarDays, Mail, Send, Building2, ChartNoAxesColumn, ChevronUp, CloudLightning, LoaderCircle, MessageCircle, MessagesSquare, PanelLeft, PanelsTopLeft, Radio, RefreshCw, Settings, Unplug, Users } from "lucide-react";
import { Fragment, useEffect, useState } from "react";
import { useConsoleSelection } from "./console-selection";
import { MenuButton } from "./menu-button";
import styles from "./desktop-navigation.module.css";

const destinations = [
  { id: "building", label: "Building", icon: Building2 },
  { id: "conversations", label: "Conversations", icon: MessagesSquare },
  { id: "activity", label: "Activity", icon: Activity },
  { id: "subagents", label: "Subagents", icon: Users },
  { id: "console", label: "Full Console", icon: PanelsTopLeft },
  { id: "usage", label: "Usage", icon: ChartNoAxesColumn },
  { id: "teams", label: "Teams", icon: MessageCircle },
  { id: "calendar", label: "Calendar", icon: CalendarDays },
  { id: "telegram", label: "Telegram", icon: Send },
  { id: "mail", label: "Mail", icon: Mail },
  { id: "relay", label: "Live updates", icon: CloudLightning }
] as const;

// Match the native Go menu even when a destination moves to Settings.
const shortcutNumbers = {
  building: 1, conversations: 2, activity: 3, subagents: 4, console: 5,
  flows: 6, agents: 7, usage: 8, teams: 9, calendar: 2, telegram: 3, mail: 4, relay: 5
} as const;

export type DesktopDestination = keyof typeof shortcutNumbers | "office" | "settings";

export function desktopShortcut(id: keyof typeof shortcutNumbers, windows: boolean) {
  const alt = id === "calendar" || id === "telegram" || id === "mail" || id === "relay";
  const digit = shortcutNumbers[id];
  return {
    label: (windows ? alt ? "Ctrl+Alt+" : "Ctrl+" : alt ? "⌥⌘" : "⌘") + digit,
    keys: (windows ? "Control+" : "Meta+") + (alt ? "Alt+" : "") + digit
  };
}

export function isDesktopDestination(value: unknown): value is DesktopDestination {
  return value === "office" || value === "settings" || (typeof value === "string" && Object.hasOwn(shortcutNumbers, value));
}

const connectionStates = {
  live: { label: "Connected", icon: Radio },
  connecting: { label: "Connecting", icon: LoaderCircle },
  offline: { label: "Offline", icon: Unplug }
};
const sidebarPreferenceKey = "machiya:desktop-sidebar-collapsed";

function readSidebarPreference() {
  try {
    const saved = getPreference(window.localStorage, sidebarPreferenceKey);
    if (saved === "true" || saved === "false") return saved === "true";
  } catch { /* The sidebar can still be toggled for this session. */ }
}

export function ConnectionMenu({ collapsed }: { collapsed: boolean }) {
  const { connection, refreshCurrentScreen } = useConsoleSelection();
  const { label, icon: Icon } = connectionStates[connection];
  const version = window.__AGENT_CONTROL_VERSION__;
  return <div className={styles.footer} data-state={connection}>
    <span className={styles.connectionStatus} role="status">{label}</span>
    <MenuButton className={styles.connection} panelClassName={styles.connectionPanel}
      label={"Connection · " + label} trigger={<>
        <Icon size={18} strokeWidth={1.8} aria-hidden="true" />
        <span>{label}</span>
        <ChevronUp size={14} aria-hidden="true" />
      </>}>
      <div className={styles.identity}>
        <strong>Machiya</strong>
        {version && <small>v{version}</small>}
        {collapsed && <span>{label}</span>}
      </div>
      <button type="button" onClick={refreshCurrentScreen}><RefreshCw size={14} aria-hidden="true" />Refresh view</button>
    </MenuButton>
  </div>;
}

export function DesktopNavigation({ screen, onNavigate, unreadCounts, streamerMode }: {
  screen: string;
  streamerMode?: boolean;
  unreadCounts: Partial<Record<DesktopDestination, number>>;
  onNavigate: (destination: DesktopDestination) => void;
}) {
  const windows = window.__AGENT_CONTROL_PLATFORM__ === "windows";
  const mac = window.__AGENT_CONTROL_PLATFORM__ === "macos";
  const [breakpoint] = useState(() => window.matchMedia("(max-width: 1040px)"));
  const [compact, setCompact] = useState(() => breakpoint.matches);
  const [preference, setSidebarPreference] = useState(readSidebarPreference);
  const collapsed = preference ?? compact;
  useEffect(() => {
    const resize = () => setCompact(breakpoint.matches);
    breakpoint.addEventListener("change", resize);
    return () => breakpoint.removeEventListener("change", resize);
  }, [breakpoint]);
  const toggleLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";
  // Both native shortcuts open the same anonymous view while sharing.
  const activeScreen = streamerMode && screen === "telegram" ? "teams" : screen;
  const links = streamerMode ? destinations.filter(item => item.id !== "telegram")
    .map(item => item.id === "teams" ? { ...item, label: "Messages" } : item) : destinations;
  return <>
    <div className={styles.titlebar} data-collapsed={collapsed} data-tauri-drag-region={mac ? "" : undefined}>
      <button type="button" className="desktop-sidebar-toggle" aria-label={toggleLabel} title={toggleLabel} aria-expanded={!collapsed}
        aria-controls="desktop-navigation" onClick={() => {
          setSidebarPreference(!collapsed);
          try { setPreference(window.localStorage, sidebarPreferenceKey, String(!collapsed)); }
          catch { /* Keep the choice in memory. */ }
        }}>
        <PanelLeft size={20} aria-hidden="true" />
      </button>
      {screen !== "office" && <span data-tauri-drag-region={mac ? "" : undefined}>
        {links.find(item => item.id === activeScreen)?.label}
      </span>}
    </div>
    <aside id="desktop-navigation" className={styles.rail} data-collapsed={collapsed} data-tauri-drag-region={mac ? "" : undefined}>
      {!collapsed && <div className={styles.brand} data-tauri-drag-region={mac ? "" : undefined}>Machiya</div>}
      <nav aria-label="Machiya screens">
        {links.map(({ id, label, icon: Icon }) => {
          const messages = streamerMode && id === "teams";
          const shortcut = messages ? undefined : desktopShortcut(id, windows);
          const active = activeScreen === id || (activeScreen === "office" && id === "building");
          const unread = messages ? (unreadCounts.teams ?? 0) + (unreadCounts.telegram ?? 0) : unreadCounts[id] ?? 0;
          return <Fragment key={id}>
            {(id === "activity" || id === "teams") && <hr />}
            <button type="button" onClick={() => onNavigate(id)} aria-current={active ? "page" : undefined}
              aria-label={unread ? `${label}, ${unread} unread` : label} aria-keyshortcuts={shortcut?.keys}>
              <Icon size={16} strokeWidth={1.8} aria-hidden="true" />
              <span>{label}</span>
              {unread > 0 && <i className={styles.unread} aria-hidden="true"/>}
              <kbd aria-hidden="true" data-label={label}>{shortcut?.label}</kbd>
            </button>
          </Fragment>;
        })}
      </nav>
      <nav className={styles.preferences} aria-label="Preferences">
        <button type="button" onClick={() => onNavigate("settings")} aria-label="Settings">
          <Settings size={16} aria-hidden="true"/><span>Settings</span>
          {collapsed && <kbd aria-hidden="true" data-label="Settings"/>}
        </button>
      </nav>
      <ConnectionMenu collapsed={collapsed} />
    </aside>
  </>;
}
