"use client";

import { ArrowLeft, Bot, ChartNoAxesColumn, ChevronDown, Gauge, Route, Settings, Workflow } from "lucide-react";
import { type ReactNode } from "react";
import { desktopWindow } from "@/lib/desktop-console";
import { shouldTryMcpApp } from "@/lib/mcp-app";
import { ConnectionMenu, desktopShortcut } from "./desktop-navigation";
import { MenuButton } from "./menu-button";
import styles from "./settings-navigation.module.css";

const officeSections = [
  { id: "settings", label: "Camera & tour", icon: Route },
  { id: "quota-recovery", label: "Quota recovery", icon: Gauge },
  { id: "usage-privacy", label: "Usage & privacy", icon: ChartNoAxesColumn },
] as const;
const automationSections = [
  { id: "agents", label: "Agents", icon: Bot },
  { id: "flows", label: "Flows", icon: Workflow }
] as const;
const sections = [...officeSections, ...automationSections];
export type OfficeSection = typeof officeSections[number]["id"];
export type SettingsSection = typeof sections[number]["id"];
export type SettingsTarget = SettingsSection | "back";

export function settingsSection(id: SettingsSection) {
  return sections.find(section => section.id === id)!;
}

export function isOfficeSection(value: string): value is OfficeSection {
  return officeSections.some(section => section.id === value);
}

export function isSettingsSection(value: string): value is SettingsSection {
  return sections.some(section => section.id === value);
}

type NavigationProps = { section: SettingsSection; onSelect: (target: SettingsTarget) => void };

export function SettingsNavigation({ section, onSelect }: NavigationProps) {
  const desktop = desktopWindow() === "main";
  function group(title: string, items: readonly typeof sections[number][]) {
    return <div className={styles.group} role="group" aria-label={title}>
      <div className={styles.caption} aria-hidden="true">{title}</div>
      {items.map(({ id, icon: Icon, label }) => {
        const shortcut = desktop && (id === "agents" || id === "flows")
          ? desktopShortcut(id, window.__AGENT_CONTROL_PLATFORM__ === "windows") : undefined;
        return <button key={id} type="button" className={styles.link}
          aria-current={section === id ? "page" : undefined} onClick={() => onSelect(id)}
          aria-keyshortcuts={shortcut?.keys}>
          <Icon size={17} strokeWidth={1.8} aria-hidden="true"/>{label}
          {shortcut && <kbd aria-hidden="true">{shortcut.label}</kbd>}
        </button>;
      })}
    </div>;
  }
  return <nav className={styles.sections} aria-label="Settings sections">
    {!shouldTryMcpApp() && group("Preferences", officeSections)}
    {group("Automation", automationSections)}
  </nav>;
}

export function SettingsLayout({ section, onSelect, children }: NavigationProps & { children: ReactNode }) {
  const desktop = desktopWindow() === "main";
  const mac = desktop && window.__AGENT_CONTROL_PLATFORM__ === "macos";
  const { icon: Icon, label } = settingsSection(section);
  const navigation = <SettingsNavigation section={section} onSelect={onSelect} />;
  return <main className={styles.shell} aria-label="Settings">
    <aside className={styles.sidebar} data-tauri-drag-region={mac ? "" : undefined}>
      <button className={styles.back} type="button" aria-label="Back to app" title="Back to app" onClick={() => onSelect("back")}>
        <ArrowLeft size={16} aria-hidden="true"/><span>Back to app</span>
      </button>
      <div className={styles.full}>
        <div className={styles.title} data-tauri-drag-region={mac ? "" : undefined}><Settings size={19} aria-hidden="true"/>Settings</div>
        {navigation}
      </div>
      <MenuButton className={styles.compact} panelClassName={styles.panel} label="Settings sections"
        trigger={<><Icon size={16} aria-hidden="true"/>{label}<ChevronDown size={14} aria-hidden="true"/></>}>
        {navigation}
      </MenuButton>
      {!shouldTryMcpApp() && <div className={styles.status}><ConnectionMenu collapsed={false}/></div>}
    </aside>
    <div className="settings-content">{children}</div>
  </main>;
}
