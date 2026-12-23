import { getPreference, setPreference } from "./machiya-storage";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { roomRequest } from "./room-request";
import type { RoomConnection, RoomMessage, RoomSnapshot } from "../../../mcp/agent-control/src/rooms/types";

export type { DeviceSignIn, RoomConnection, RoomMessage, SignInResult } from "../../../mcp/agent-control/src/rooms/types";
const seenKey = "machiya:teams-seen";
const soundKey = "machiya:teams-sound";
const seenLimit = 10_000;
const refreshIntervalMs = 15 * 60 * 1000;
const foregroundRefreshAgeMs = 60 * 1000;

function readSeenMessages() {
  try {
    const saved: unknown = JSON.parse(getPreference(window.localStorage, seenKey) ?? "[]");
    if (Array.isArray(saved)) return new Set(saved.filter((item): item is string =>
      typeof item === "string" && /^[a-f0-9]{64}$/.test(item)).slice(-seenLimit));
  } catch { /* Preferences can remain in memory. */ }
  return new Set<string>();
}

export function teamsRoomRequest<T>(path = "", method = "GET", body?: unknown, signal?: AbortSignal) {
  return roomRequest<T>("teams", path, method, body, signal);
}

export function useTeamsRoom(enabled: boolean) {
  const query = useQuery({ queryKey: ["desktop", "teams-room"],
    queryFn: ({ signal }) => teamsRoomRequest<RoomSnapshot>("", "GET", undefined, signal), enabled,
    refetchInterval: refreshIntervalMs, refetchIntervalInBackground: true,
    refetchOnMount: false, refetchOnWindowFocus: false, refetchOnReconnect: false, retry: false, staleTime: Infinity });
  const [readStatus, setReadStatus] = useState(() => ({ unread: new Set<string>(), confirmedRead: new Set<string>() }));
  const [seen, setSeen] = useState(readSeenMessages);
  const [sound, setSound] = useState(false);
  const observed = useRef(new Map<string, Set<string>>());
  const lastReadStatus = useRef(readStatus);
  const audio = useRef<AudioContext | undefined>(undefined);
  const soundEnabled = useRef(false);

  const { data, dataUpdatedAt, refetch } = query;
  const available = data?.connections.some(isAvailable) ?? false;
  useEffect(() => {
    if (!enabled || !available) return;
    function refreshOnReturn() {
      if (document.visibilityState !== "hidden" && Date.now() - dataUpdatedAt >= foregroundRefreshAgeMs) {
        void refetch({ cancelRefetch: false });
      }
    }
    window.addEventListener("focus", refreshOnReturn);
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      window.removeEventListener("focus", refreshOnReturn);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, [enabled, available, dataUpdatedAt, refetch]);

  const wakeAudio = () => {
    if (!window.AudioContext) return;
    try {
      audio.current ??= new AudioContext();
      if (audio.current.state === "suspended") void audio.current.resume().catch(() => undefined);
    } catch { /* The browser may require a user gesture or have no audio output. */ }
  };
  useEffect(() => {
    if (!enabled) return;
    try {
      soundEnabled.current = getPreference(window.localStorage, soundKey) === "1";
      setSound(soundEnabled.current);
    } catch { /* Preferences can remain in memory. */ }
    const onGesture = () => { if (soundEnabled.current) wakeAudio(); };
    window.addEventListener("pointerdown", onGesture);
    window.addEventListener("keydown", onGesture);
    return () => {
      window.removeEventListener("pointerdown", onGesture);
      window.removeEventListener("keydown", onGesture);
      if (audio.current) void audio.current.close().catch(() => undefined);
      audio.current = undefined;
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    try { setPreference(window.localStorage, seenKey, JSON.stringify([...seen])); } catch { /* Session state remains valid. */ }
  }, [enabled, seen]);

  useEffect(() => {
    if (!enabled || !query.data) return;
    const unread = new Set<string>();
    const confirmedRead = new Set<string>();
    let chime = false;
    const active = new Set(query.data.connections.map(connection => connection.id));
    for (const id of observed.current.keys()) if (!active.has(id)) observed.current.delete(id);
    for (const connection of query.data.connections) {
      if (!isAvailable(connection)) continue;
      const prior = observed.current.get(connection.id);
      const known = prior ?? new Set<string>();
      const items = mergeRoomMessages(connection);
      for (const item of items) {
        const arrival = !!prior && !known.has(item.id);
        // A missing search hit can follow a confirmed result as the index changes.
        if (item.unread === false || (item.unread === null && lastReadStatus.current.confirmedRead.has(item.id))) confirmedRead.add(item.id);
        if (isPendingTeamsMessage(item, seen, confirmedRead) && (item.unread === true || arrival || lastReadStatus.current.unread.has(item.id))) {
          unread.add(item.id);
          if (arrival) chime = true;
        }
        known.add(item.id);
      }
      observed.current.set(connection.id, new Set([...known].slice(-300)));
    }
    lastReadStatus.current = { unread, confirmedRead };
    setReadStatus(lastReadStatus.current);
    if (chime && soundEnabled.current && audio.current?.state === "running") playChime(audio.current);
  }, [enabled, query.data, seen]);

  function markSeen(items: RoomMessage[]) {
    setSeen(previous => {
      const marked = new Set(previous);
      for (const item of items) marked.add(item.id);
      return marked.size > seenLimit ? new Set([...marked].slice(-seenLimit)) : marked;
    });
  }

  function toggleSound() {
    const value = !soundEnabled.current;
    soundEnabled.current = value;
    setSound(value);
    if (value) wakeAudio();
    try { setPreference(window.localStorage, soundKey, value ? "1" : "0"); } catch { /* Session state remains valid. */ }
  }

  const widgetEntries = (data?.connections ?? []).filter(isAvailable).flatMap(connection => mergeRoomMessages(connection)
    .filter(message => isPendingTeamsMessage(message, seen, readStatus.confirmedRead))
    .map(message => ({ connectionId: connection.id, message })))
    .sort((left, right) => Date.parse(right.message.createdAt) - Date.parse(left.message.createdAt));
  const widgetPending = widgetEntries.map(({ message }) => message);
  const widgetUnread = new Set(widgetPending.filter(message => message.unread === true || readStatus.unread.has(message.id)).map(message => message.id));

  return { query, unread: widgetUnread, widgetPending, widgetEntries, markSeen, markAllSeen: () => markSeen(widgetPending), sound, toggleSound };
}

export type TeamsRoomState = ReturnType<typeof useTeamsRoom>;

function isAvailable(connection: RoomConnection): boolean {
  return connection.status === "ready" || connection.status === "partial";
}

function isPendingTeamsMessage(message: RoomMessage, seen: ReadonlySet<string>, readInTeams: ReadonlySet<string>): boolean {
  return !message.fromSelf && !seen.has(message.id) && (message.unread === true || (message.unread === null && !readInTeams.has(message.id)));
}

function mergeRoomMessages(connection: RoomConnection): RoomMessage[] {
  return [...new Map([...connection.mentions, ...connection.messages].map(message => [message.id, message])).values()];
}

function playChime(audio: AudioContext) {
  const oscillator = audio.createOscillator();
  const gain = audio.createGain();
  oscillator.connect(gain).connect(audio.destination);
  oscillator.frequency.value = 620;
  const time = audio.currentTime;
  gain.gain.setValueAtTime(0.001, time);
  gain.gain.exponentialRampToValueAtTime(0.07, time + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.001, time + 0.23);
  oscillator.start(time);
  oscillator.stop(time + 0.24);
}
