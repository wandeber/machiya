import { canonicalStorageKey, getPreference, legacyStorageKey, setPreference } from "./machiya-storage";
import { useSyncExternalStore } from "react";

export const idleSeconds = [15, 30, 60, 120] as const;
export const idleLabel = (n: typeof idleSeconds[number]) => n < 60 ? n + " seconds" : n === 60 ? "1 minute" : n / 60 + " minutes";
export const tourPace = {
  quick: { stopMs: 3000, focusMs: 2000 },
  normal: { stopMs: 5000, focusMs: 2500 },
  relaxed: { stopMs: 8000, focusMs: 3000 }
} as const;
export const signMinimums = [10, 15, 20, 30] as const;
export const signIntervals = [15, 30, 45, 60, 120] as const;
export const wheelModes = ["auto", "zoom", "pan"] as const;

export interface OfficePreferences {
  streamerMode: boolean;
  paused: boolean;
  idle: typeof idleSeconds[number];
  pace: keyof typeof tourPace;
  wheel: typeof wheelModes[number];
  reduce: boolean;
  edges: boolean;
  signPriority: boolean;
  signMinimum: typeof signMinimums[number];
  signRotate: boolean;
  signInterval: typeof signIntervals[number];
}

export const defaultPreferences: OfficePreferences = {
  streamerMode: false,
  paused: false, idle: 15, pace: "normal", wheel: "auto", reduce: false, edges: true,
  signPriority: true, signMinimum: 10, signRotate: true, signInterval: 30
};

const keys: Record<keyof OfficePreferences, string> = {
  streamerMode: "machiya.office.privacy.streamer",
  paused: "machiya.office.tour.paused",
  idle: "machiya.office.tour.idle",
  pace: "machiya.office.tour.pace",
  wheel: "machiya.office.camera.wheel",
  reduce: "machiya.office.camera.reduce",
  edges: "machiya.office.camera.edges",
  signPriority: "machiya.office.sign.priority",
  signMinimum: "machiya.office.sign.minimum",
  signRotate: "machiya.office.sign.rotate",
  signInterval: "machiya.office.sign.interval"
};
type Key = keyof OfficePreferences;
const fields = Object.keys(keys) as Key[];
const listeners = new Set<() => void>();
const temporary = new Map<string, string>();
let current: OfficePreferences | undefined;

export function parseOfficePreferences(reader: (key: string) => string | null): OfficePreferences {
  const read = (key: string) => reader(key) ?? reader(legacyStorageKey(key));
  const idle = Number(read(keys.idle)), pace = read(keys.pace), wheel = read(keys.wheel);
  const minimum = Number(read(keys.signMinimum)), interval = Number(read(keys.signInterval));
  return {
    streamerMode: read(keys.streamerMode) === "true",
    signPriority: read(keys.signPriority) !== "false",
    signMinimum: signMinimums.find(value => value === minimum) ?? defaultPreferences.signMinimum,
    signRotate: read(keys.signRotate) !== "false",
    signInterval: signIntervals.find(value => value === interval) ?? defaultPreferences.signInterval,
    paused: read(keys.paused) === "true",
    idle: idleSeconds.find(value => value === idle) ?? defaultPreferences.idle,
    pace: pace === "quick" || pace === "relaxed" ? pace : "normal",
    wheel: wheelModes.find(value => value === wheel) ?? defaultPreferences.wheel,
    reduce: read(keys.reduce) === "true",
    edges: read(keys.edges) !== "false"
  };
}

function read() {
  const settings = parseOfficePreferences(key => {
    if (temporary.has(key)) return temporary.get(key)!;
    try { return getPreference(window.localStorage, key); } catch { return null; }
  });
  if (!current || fields.some(key => settings[key] !== current![key])) current = settings;
  return current;
}

function notify() {
  read();
  for (const listener of listeners) listener();
}

function storageChanged(event: StorageEvent) {
  const key = event.key === null ? null : canonicalStorageKey(event.key);
  if (key !== null && !Object.values(keys).includes(key)) return;
  if (key && key !== event.key) {
    // Older tabs can remain open during an update. Reflect their changes
    // in the migrated preference without writing back to the old key.
    try { if (event.newValue === null) window.localStorage.removeItem(key); else window.localStorage.setItem(key, event.newValue); } catch { /* The existing value remains usable. */ }
  }
  if (key) temporary.delete(key);
  else temporary.clear();
  notify();
}

function subscribe(listener: () => void) {
  if (!listeners.size) window.addEventListener("storage", storageChanged);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener("storage", storageChanged);
  };
}

export function useOfficePreferences() {
  return useSyncExternalStore(subscribe, read, () => defaultPreferences);
}

export function setOfficePreference<K extends Key>(key: K, value: OfficePreferences[K]) {
  const name = keys[key];
  try {
    setPreference(window.localStorage, name, String(value));
    temporary.delete(name);
  } catch {
    temporary.set(name, String(value));
  }
  notify();
  return !temporary.has(name);
}

export function reduceCameraMotion() {
  return (current ?? read()).reduce || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function wheelAction(mode: OfficePreferences["wheel"], event: Pick<WheelEvent, "ctrlKey" | "metaKey" | "deltaMode" | "deltaX" | "deltaY">) {
  if (event.ctrlKey || event.metaKey) return "zoom";
  if (mode !== "auto") return mode;
  const trackpad = event.deltaMode === 0 && (event.deltaX !== 0 || Math.abs(event.deltaY) < 48 || !Number.isInteger(event.deltaY));
  return trackpad ? "pan" : "zoom";
}
