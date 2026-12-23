import { getPreference, setPreference } from "./machiya-storage";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { dateKey, localDay, shift, visibleDays, type CalendarSnapshot, type CalendarView } from "./calendar";
import { roomRequest } from "./room-request";

const key = "machiya:calendar:v1";
const interval = 15 * 60 * 1000;

function preferences(): { ids: string[]; view: CalendarView } {
  try {
    const value = JSON.parse(getPreference(window.localStorage, key) ?? "{}");
    const ids = Array.isArray(value.ids) ? value.ids.filter((id: unknown) => typeof id === "string").slice(0, 128) : [];
    return { ids, view: value.view === "day" || value.view === "month" ? value.view : "week" };
  } catch { return { ids: [], view: "week" }; }
}

export function useCalendarRoom(enabled: boolean, open: boolean) {
  const [{ ids, view }, setPreferences] = useState(preferences);
  const [now, setNow] = useState(() => new Date());
  const [pinned, setPinned] = useState<Date>();
  const current = pinned ?? now;
  const days = visibleDays(open ? current : now, open ? view : "day");
  const from = +days[0];
  const to = +localDay(days[days.length - 1], 1);
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout>;
    function tick() {
      clearTimeout(timer);
      setNow(new Date());
      timer = setTimeout(tick, 60050 - Date.now() % 60000);
    }
    tick();
    document.addEventListener("visibilitychange", tick);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", tick); };
  }, [enabled]);
  const query = useQuery({ queryKey: ["desktop", "calendar", from, to, ids], enabled,
    queryFn: ({ signal }) => roomRequest<CalendarSnapshot>("calendar", "", "POST", { ids, from, to }, signal),
    placeholderData: last => last ? { ...last, events: [] } : undefined,
    refetchInterval: interval, refetchIntervalInBackground: true, retry: false, gcTime: 0, refetchOnWindowFocus: false });
  function save(nextIds: string[], nextView: CalendarView) {
    const value = { ids: nextIds, view: nextView };
    setPreferences(value);
    try { setPreference(localStorage, key, JSON.stringify(value)); } catch { /* Preferences still work until reload. */ }
  }
  function select(date: Date, nextView = view) {
    setPinned(dateKey(date) === dateKey(now) ? undefined : date);
    if (nextView !== view) save(ids, nextView);
  }
  return { ids, view, now, current, days, query, select, toggle: (id: string) =>
    save(ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id].sort(), view),
    move: (delta: number) => select(shift(current, view, delta)),
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

export type CalendarState = ReturnType<typeof useCalendarRoom>;
