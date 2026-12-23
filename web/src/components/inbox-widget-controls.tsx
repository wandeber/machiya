import { getPreference, setPreference } from "../lib/machiya-storage";
import { Check, Settings } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import styles from "./inbox-widget-controls.module.css";

const defaultLimit = 10;
const maxLimit = 30;
const limits = Array.from({ length: maxLimit }, (_, index) => index + 1);

export function useInboxWidgetSettings(widget: "Teams" | "Telegram" | "Notifications") {
  const storageKey = `machiya:${widget.toLowerCase()}-preview-limit`;
  const settingsId = useId();
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(() => {
    try {
      const saved = Number(getPreference(window.localStorage, storageKey));
      if (Number.isInteger(saved) && saved >= 1 && saved <= maxLimit) return saved;
    } catch { /* Local storage can be unavailable. */ }
    return defaultLimit;
  });

  function changeLimit(value: number) {
    setLimit(value);
    try { setPreference(window.localStorage, storageKey, String(value)); } catch { /* Keep the session preference. */ }
  }

  return { widget, settingsId, expanded, setExpanded, limit, changeLimit };
}

export type InboxWidgetSettings = ReturnType<typeof useInboxWidgetSettings>;

export function InboxWidgetSettingsButton({ settings }: { settings: InboxWidgetSettings }) {
  const label = `${settings.widget} widget settings`;
  return <button className={styles.settingsButton} type="button" aria-label={label} title={label}
    aria-expanded={settings.expanded} aria-controls={settings.expanded ? settings.settingsId : undefined}
    onClick={() => settings.setExpanded(!settings.expanded)}>
    <Settings size={15} aria-hidden="true"/>
  </button>;
}

export function InboxWidgetSettingsPanel({ settings, children }: { settings: InboxWidgetSettings; children?: ReactNode }) {
  if (!settings.expanded) return null;

  return <div id={settings.settingsId} className={styles.settings}>
    <label>
      Maximum messages
      <select className={styles.limit} aria-label={`Maximum pending ${settings.widget} messages`} value={settings.limit}
        onChange={event => settings.changeLimit(Number(event.currentTarget.value))}>
        {limits.map(limit => <option key={limit} value={limit}>{limit}</option>)}
      </select>
    </label>
    {children}
  </div>;
}

export function InboxWidgetSeenButton({ label, onClick }: { label: string; onClick: () => void }) {
  return <button className={styles.seen} type="button" aria-label={label} title={label} onClick={onClick}>
    <Check size={14} aria-hidden="true"/>
  </button>;
}
