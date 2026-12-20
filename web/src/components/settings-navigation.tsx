"use client";

import { shouldTryMcpApp } from "@/lib/mcp-app";
import { Bot, Workflow, ChartNoAxesColumn, Route, Gauge } from "lucide-react";
import type { ReactNode } from "react";

export const officeSections = [
  { id: "settings", label: "Camera & tour", icon: Route },
  { id: "quota-recovery", label: "Quota recovery", icon: Gauge },
  { id: "usage-privacy", label: "Usage & privacy", icon: ChartNoAxesColumn },
] as const;
export type OfficeSection = typeof officeSections[number]["id"];
export type SettingsSection = "agents" | "flows" | OfficeSection;

export function isOfficeSection(value: string): value is OfficeSection {
  return officeSections.some(section => section.id === value);
}

export function SettingsLayout({ section, onSelect, children }: { section: SettingsSection; onSelect: (section: SettingsSection) => void; children: ReactNode }) {
  return <main className="settings-shell" aria-label={section === "agents" ? "Agent settings" : section === "flows" ? "Flow settings" : "Settings"}>
    <aside className="settings-sidebar"><SettingsNavigation section={section} onSelect={onSelect} /></aside>
    <div className="settings-content">{children}</div>
  </main>;
}

export function SettingsNavigation({ section, onSelect }: { section: SettingsSection; onSelect: (section: SettingsSection) => void }) {
  const sections = [
    ...(shouldTryMcpApp() ? [] : officeSections),
    { id: "agents", label: "Agents", icon: Bot } as const,
    { id: "flows", label: "Flows", icon: Workflow } as const
  ];
  return <nav className="settings-navigation" aria-label="Settings sections">
    {sections.map(({ id, icon: Icon, label }) => <button key={id} type="button" className="settings-section-link"
      aria-current={section === id ? "page" : undefined} onClick={() => onSelect(id)}>
      <Icon size={17} aria-hidden="true"/>{label}
    </button>)}
  </nav>;
}
