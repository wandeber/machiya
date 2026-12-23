import { getPreference, setPreference } from "./machiya-storage";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { roomRequest } from "./room-request";
import { mailWidgetFeed, mailWidgetStorageKey, readMailWidgetPreferences } from "./mail-widget";
import type { MailSnapshot } from "../../../mcp/agent-control/src/rooms/mail-types";

export type { LocalMailSource, MailConnection, MailMessage, MailMessageDetail, MailSnapshot } from "../../../mcp/agent-control/src/rooms/mail-types";

const mailRoomKey = ["desktop", "mail-room"] as const;
const refreshIntervalMs = 15 * 60 * 1000;

export function useMailRoom(enabled: boolean) {
  const [preferences, setPreferences] = useState(() => {
    try { return readMailWidgetPreferences(getPreference(window.localStorage, mailWidgetStorageKey)); }
    catch { return readMailWidgetPreferences(null); }
  });
  useEffect(() => {
    if (!enabled) return;
    try { setPreference(window.localStorage, mailWidgetStorageKey, JSON.stringify(preferences)); }
    catch { /* The widget can use the preferences in memory. */ }
  }, [enabled, preferences]);

  const query = useQuery({
    queryKey: mailRoomKey,
    queryFn: ({ signal }) => roomRequest<MailSnapshot>("mail", "", "GET", undefined, signal),
    enabled, staleTime: Infinity, refetchInterval: refreshIntervalMs, refetchIntervalInBackground: true,
    refetchOnWindowFocus: false, refetchOnReconnect: "always", retry: false,
  });
  const client = useQueryClient();
  const refresh = useMutation({
    mutationFn: () => roomRequest<MailSnapshot>("mail", "/refresh", "POST"),
    onSuccess: async snapshot => {
      await client.cancelQueries({ queryKey: mailRoomKey, exact: true });
      client.setQueryData(mailRoomKey, snapshot);
    },
  });
  const widgetFeed = mailWidgetFeed(query.data?.connections.filter(connection => connection.enabled !== false) ?? [], preferences);

  function markSeen(ids: readonly string[]) {
    setPreferences(current => ({ ...current, seen: [...new Set([...current.seen, ...ids])] }));
  }

  function setWidgetLimit(limit: number) {
    setPreferences(current => ({ ...current, limit }));
  }

  return { query, refresh, widgetFeed, widgetLimit: preferences.limit, setWidgetLimit, markSeen };
}

export type MailRoomState = ReturnType<typeof useMailRoom>;
