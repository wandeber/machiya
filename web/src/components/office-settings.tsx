"use client";

import { useEffect, useState } from "react";
import { agentDefinitionHttp } from "@/lib/api";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Keyboard, MousePointer2, Route } from "lucide-react";
import { idleLabel, idleSeconds, setOfficePreference, tourPace, useOfficePreferences, wheelModes, type OfficePreferences } from "@/lib/office-preferences";
import { SettingsLayout, officeSections, type OfficeSection, type SettingsSection } from "./settings-navigation";
import { useConsoleSelection } from "./console-selection";
import { AgentCharacter } from "./agent-character";
import { UsagePrivacy } from "./office-cache";
import { RecoverySettings } from "./office-quota-recovery";
import { SaveStatus, SettingToggle } from "./setting-controls";
import styles from "./office-settings.module.css";

function CameraSettings() {
  const { paused, idle, pace, wheel, edges, reduce } = useOfficePreferences();
  const [saved, setSaved] = useState<boolean>();
  function change<K extends keyof OfficePreferences>(key: K, value: OfficePreferences[K]) {
    setSaved(setOfficePreference(key, value));
  }
  return <>
    <div className={styles.hero} data-paused={paused}>
      <div>
        <span className={styles.eyebrow}><Route size={16}/> Office camera</span>
        <h2>{paused ? "Automatic tour paused" : "Tour starts after " + idleLabel(idle) + " of inactivity"}</h2>
        <p>{paused ? "The camera stays where you leave it." : "After you reply, the next office with a pending question gets priority. Interact at any time to take control."}</p>
      </div>
      <div className={styles.skyline} aria-hidden="true">
        <i/><i/><i/><i/><i/>
        <span><AgentCharacter size={64} state="idle" pose="standing" /></span>
      </div>
    </div>
    <div className={styles.heading}>
      <h2>Automatic tour</h2>
      <SaveStatus pending={false} saved={saved === true} error={saved === false ? "Available in this window only" : undefined}/>
    </div>
    <div className={styles.card}>
      <SettingToggle label="Follow office activity" checked={!paused} onChange={value => change("paused", !value)}
        detail="Visit new activity and return to unanswered questions. Pause or resume from the office camera."/>
      <label className={styles.row}>
        <span><strong>Start after</strong><small>Time without keyboard, mouse or touch input.</small></span>
        <select aria-label="Start after" value={idle} onChange={event => change("idle", idleSeconds.find(n => n === Number(event.currentTarget.value))!)}>
          {idleSeconds.map(n => <option key={n} value={n}>{idleLabel(n)}</option>)}
        </select>
      </label>
      <label className={styles.row}>
        <span><strong>Time per stop</strong><small>After {tourPace[pace].focusMs / 1000} seconds the camera shows the whole scene. Agents who need your input stay in focus.</small></span>
        <select aria-label="Time per stop" value={pace} onChange={event => change("pace", event.currentTarget.value as OfficePreferences["pace"])}>
          {(["quick", "normal", "relaxed"] as const).map((value, i) => <option key={value} value={value}>
            {["Quick", "Normal", "Relaxed"][i]} · {tourPace[value].stopMs / 1000 - 1}–{tourPace[value].stopMs / 1000 + 1} s
          </option>)}
        </select>
      </label>
    </div>
    <div className={styles.heading}><h2>Camera controls</h2><a href="#/office">Open office <ArrowUpRight size={14}/></a></div>
    <div className={styles.card}>
      <label className={styles.row}>
        <span><strong>Wheel and trackpad</strong><small>Automatic mode pans with a trackpad and zooms with the wheel. Pinch always zooms.</small></span>
        <select aria-label="Wheel and trackpad" value={wheel} onChange={event => change("wheel", event.currentTarget.value as OfficePreferences["wheel"])}>
          {wheelModes.map((value, i) => <option key={value} value={value}>{["Automatic", "Zoom", "Pan"][i]}</option>)}
        </select>
      </label>
      <SettingToggle label="Show edge arrows" detail="Jump to offices and widgets outside the current view."
        checked={edges} onChange={value => change("edges", value)}/>
      <SettingToggle label="Reduce camera motion" detail="Skip animated camera moves. System reduced motion always takes precedence."
        checked={reduce} onChange={value => change("reduce", value)}/>
    </div>
    <div className={styles.shortcuts}>
      <span><MousePointer2 size={15}/>Drag to pan</span>
      <span><Keyboard size={15}/>Focus the canvas</span>
      <span><kbd>WASD</kbd>Pan</span><span><kbd>+ / −</kbd>Zoom</span><span><kbd>0</kbd>Fit</span><span><kbd>Esc</kbd>Back</span>
    </div>
  </>;
}

export function OfficeSettings({ section, onSelect, desktop }: {
  section: OfficeSection; onSelect: (id: SettingsSection) => void; desktop: boolean;
}) {
  const { registerRefresh, setConnection } = useConsoleSelection();
  const client = useQueryClient();
  const health = useQuery({ queryKey: ["office", "usage", "settings-health"], retry: false, refetchInterval: 60_000,
    queryFn: ({ signal }) => agentDefinitionHttp("/api/control/health", { signal }) });
  useEffect(() => {
    const refresh = () => client.refetchQueries({ queryKey: ["office", "usage"], type: "active" });
    return registerRefresh(() => { void refresh(); });
  }, [client, registerRefresh]);
  useEffect(() => {
    setConnection(health.isError ? "offline" : health.isPending ? "connecting" : "live");
  }, [health.isError, health.isPending, setConnection]);
  return <SettingsLayout section={section} onSelect={onSelect}>
    <div className={styles.screen} key={section}><div className={styles.inner}>
      <header className={styles.title} data-tauri-drag-region={desktop && window.__AGENT_CONTROL_PLATFORM__ === "macos" ? "" : undefined}>
        <h1>Settings</h1>
      </header>
      {desktop && <nav className={styles.tabs} aria-label="Settings sections">
        {officeSections.map(({ id, icon: Icon, label }) => <button key={id} type="button" aria-current={section === id ? "page" : undefined}
          onClick={() => onSelect(id)}><Icon size={16} aria-hidden="true"/>{label}</button>)}
      </nav>}
      {section === "settings" ? <CameraSettings/> : section === "quota-recovery" ? <RecoverySettings/> : <UsagePrivacy/>}
    </div></div>
  </SettingsLayout>;
}
