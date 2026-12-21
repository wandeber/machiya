import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { localDay, visibleDays, type CalendarEvent, type CalendarView } from "@/lib/calendar";
import { useCalendarRoom } from "@/lib/calendar-room";
import { CalendarRoom, CalendarRoomPreview } from "./calendar-room";

const now = new Date(2026, 11, 16, 8, 30);
const timed: CalendarEvent = { id: "private-id", calendarId: "private-calendar", title: "Budget review", location: "Office 7",
  start: new Date(2026, 11, 16, 11, 43).toISOString(), end: new Date(2026, 11, 16, 12, 17).toISOString(), allDay: false };
const allDay = { ...timed, id: "other-id", title: "Holiday", start: "2026-12-16", end: "2026-12-17", allDay: true };

function renderCalendar(view: CalendarView, streamerMode: boolean, events = [timed, allDay]) {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const ids = [timed.calendarId];
  vi.stubGlobal("window", { localStorage: { getItem: () => JSON.stringify({ view, ids }) } });
  const client = new QueryClient();
  const days = visibleDays(now, view);
  client.setQueryData(["desktop", "calendar", +days[0], +localDay(days.at(-1)!, 1), ids], {
    events, accounts: [{ id: "account", label: "Private account", provider: "apple",
      calendars: [{ id: timed.calendarId, label: "Private calendar" }] }], warnings: []
  });
  function View() {
    const room = useCalendarRoom(true, true);
    return <><CalendarRoomPreview room={room} onOpen={() => {}} streamerMode={streamerMode}/>
      <CalendarRoom room={room} streamerMode={streamerMode}/></>;
  }
  return renderToStaticMarkup(<QueryClientProvider client={client}><View/></QueryClientProvider>);
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

test.each(["day", "week", "month"] as const)("keeps event timing anonymous in the clock and %s view", view => {
  const normal = renderCalendar(view, false);
  expect(normal).toContain('title="Budget review"');
  expect(normal).toContain("Holiday");
  expect(normal).toContain("Private calendar");
  expect(normal).toContain("11:43");
  if (view !== "month") expect(normal).toContain("Office 7");

  const hidden = renderCalendar(view, true);
  const [clock, grid] = hidden.split("<main");
  expect(clock).toContain('aria-label="Open calendar · 11:43 – 12:17 · 34 min, All day"');
  expect(clock).toContain(">11:43 – 12:17 · 34 min<");
  expect(grid).toContain('title="11:43 – 12:17 · 34 min"');
  expect(grid).toContain(">11:43 – 12:17 · 34 min<");
  expect(grid).toContain('title="All day"');
  expect(hidden).not.toMatch(/budget|holiday|Office 7|private|<dialog|--tint|my calendars/i);
  expect(renderCalendar(view, true, [])).toContain('role="status">No events');
});

test("preserves overlapping positions, ongoing events and multi-day durations without revealing sources", () => {
  const ongoing = { ...timed, id: "ongoing", start: new Date(2026, 11, 16, 8).toISOString() };
  const events = [ongoing, timed, { ...allDay, end: "2026-12-19" }];
  const hidden = renderCalendar("day", true, events);
  const positions = (html: string) => html.match(/left:[^"]+height:[^"]+/g);
  expect(positions(hidden)).toHaveLength(2);
  expect(positions(hidden)).toEqual(positions(renderCalendar("day", false, events)));
  expect(hidden).toContain("Open calendar · 08:00 – 12:17 · 4 h 17 min, 11:43 – 12:17 · 34 min");
  expect(hidden).toContain("All day · 3 days");
  expect(hidden).toEqual(renderCalendar("day", true, events.map(event => ({
    ...event, title: "Another title", calendarId: "another-calendar", location: "Another place"
  }))));
});
