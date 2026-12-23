import { getPreference, setPreference } from "./machiya-storage";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { roomRequest } from "./room-request";
import type { TelegramChatHistory, TelegramSnapshot, TelegramUnreadMessage } from "../../../mcp/agent-control/src/rooms/telegram-types";

export type { TelegramChat, TelegramSignInStep, TelegramSnapshot, TelegramUnreadMessage } from "../../../mcp/agent-control/src/rooms/telegram-types";
const roomKey = ["desktop", "telegram-room"] as const;
const historyKey = ["desktop", "telegram-history"] as const;
const REFRESH_MS = 15 * 60 * 1000;
const seenKey = "machiya:telegram-seen";
const seenLimit = 10_000;

function readSeen() {
  try {
    const saved: unknown = JSON.parse(getPreference(window.localStorage, seenKey) ?? "[]");
    if (Array.isArray(saved)) return new Set<string>(saved.filter((id): id is string => typeof id === "string" && /^[a-f0-9]{64}$/.test(id)).slice(-seenLimit));
  } catch { /* The widget can still keep seen state in memory. */ }
  return new Set<string>();
}

export function telegramRoomRequest<T>(path = "", method = "GET", body?: unknown, signal?: AbortSignal) {
  return roomRequest<T>("telegram", path, method, body, signal);
}

export function useTelegramRoom(enabled: boolean) {
  const cache = useQueryClient();
  const [seen, setSeen] = useState(readSeen);
  const query = useQuery({ queryKey: roomKey, queryFn: ({ signal }) => telegramRoomRequest<TelegramSnapshot>("", "GET", undefined, signal), enabled,
    refetchInterval: REFRESH_MS, refetchIntervalInBackground: true, staleTime: Infinity, retry: false });
  const listen = enabled && !!query.data && query.data.status !== "unavailable";
  useEffect(() => {
    if (!listen) return;
    const stop = new AbortController();
    let cursor = cache.getQueryData<TelegramSnapshot>(roomKey)?.revision;
    let timer: ReturnType<typeof setTimeout>;
    async function watch() {
      try {
        const route = cursor ? `/events?since=${encodeURIComponent(cursor)}` : "/events";
        const update = await telegramRoomRequest<{ revision: string }>(route, "GET", undefined, stop.signal);
        if (stop.signal.aborted) return;
        if (update.revision !== cursor) {
          cursor = update.revision;
          await cache.invalidateQueries({ queryKey: roomKey });
          await cache.invalidateQueries({ queryKey: historyKey });
        }
        if (!stop.signal.aborted) void watch();
      } catch {
        if (!stop.signal.aborted) timer = setTimeout(() => { void watch(); }, 30_000);
      }
    }
    void watch();
    return () => { stop.abort(); clearTimeout(timer); };
  }, [cache, listen]);

  useEffect(() => {
    if (!enabled) return;
    try { setPreference(window.localStorage, seenKey, JSON.stringify([...seen])); } catch { /* Session state remains valid. */ }
  }, [enabled, seen]);

  async function refresh() {
    await cache.cancelQueries({ queryKey: roomKey });
    const snapshot = await telegramRoomRequest<TelegramSnapshot>("?refresh=1");
    cache.setQueryData(roomKey, snapshot);
    await cache.invalidateQueries({ queryKey: historyKey });
  }

  const widgetPending = !query.isError && query.data?.status === "connected"
    ? (query.data.unread?.messages ?? []).filter(message => !seen.has(message.id)) : [];

  function markSeen(items: TelegramUnreadMessage[]) {
    const pending = new Set(widgetPending.map(message => message.id));
    setSeen(current => {
      const next = new Set(current);
      for (const { id } of items) if (pending.has(id)) next.add(id);
      return next.size > seenLimit ? new Set([...next].slice(-seenLimit)) : next;
    });
  }

  return { query, refresh, widgetPending, markSeen, markAllSeen: () => markSeen(widgetPending) };
}

export function useTelegramHistory(chatId: string | undefined) {
  return useQuery({ queryKey: [...historyKey, chatId], enabled: !!chatId,
    queryFn: ({ signal }) => telegramRoomRequest<TelegramChatHistory>(`/chats/${encodeURIComponent(chatId!)}`, "GET", undefined, signal),
    gcTime: 0, retry: false, refetchInterval: REFRESH_MS, staleTime: REFRESH_MS });
}

export type TelegramRoomState = ReturnType<typeof useTelegramRoom>;
