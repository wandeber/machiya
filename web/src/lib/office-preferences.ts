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
  streamerMode: "agent-control.office.privacy.streamer",
  paused: "agent-control.office.tour.paused",
  idle: "agent-control.office.tour.idle",
  pace: "agent-control.office.tour.pace",
  wheel: "agent-control.office.camera.wheel",
  reduce: "agent-control.office.camera.reduce",
  edges: "agent-control.office.camera.edges",
  signPriority: "agent-control.office.sign.priority",
  signMinimum: "agent-control.office.sign.minimum",
  signRotate: "agent-control.office.sign.rotate",
  signInterval: "agent-control.office.sign.interval"
};
type Key = keyof OfficePreferences;
const fields = Object.keys(keys) as Key[];
const listeners = new Set<() => void>();
const temporary = new Map<string, string>();
let current: OfficePreferences | undefined;

export function parseOfficePreferences(read: (key: string) => string | null): OfficePreferences {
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
    try { return window.localStorage.getItem(key); } catch { return null; }
  });
  if (!current || fields.some(key => settings[key] !== current![key])) current = settings;
  return current;
}

function notify() {
  read();
  for (const listener of listeners) listener();
}

function storageChanged(event: StorageEvent) {
  if (event.key !== null && !Object.values(keys).includes(event.key)) return;
  if (event.key) temporary.delete(event.key);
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
    window.localStorage.setItem(name, String(value));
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
