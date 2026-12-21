import { ArrowDownRight, CalendarDays, Check, ChevronLeft, ChevronRight, Clock3, MapPin, PanelLeft, Plus, RefreshCw, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { dateKey, dayLabel, eventsOn, localDay, minuteOfDay, shift, timeLabel, timedLayout, visibleDays,
  type CalendarEvent, type CalendarView } from "@/lib/calendar";
import type { CalendarState } from "@/lib/calendar-room";
import { roomRequest } from "@/lib/room-request";
import { MicrosoftConnect, MicrosoftDisconnect } from "./microsoft-connect";
import s from "./calendar-room.module.css";

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const colors = ["#80e4c2", "#b8a4ff", "#ffba82", "#86cafa", "#f7a4c6", "#d4e486"];
const monthLabel = (date: Date) => dayLabel(date, { month: "long", year: "numeric" });
const keyOf = (item: CalendarEvent) => JSON.stringify([item.calendarId, item.id, item.start]);
const dateOf = (value: string) => new Date(value.length === 10 ? value + "T00:00:00" : value);
const tint = (id: string) => {
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return { "--tint": colors[hash % colors.length] } as CSSProperties;
};
function caption(day: Date, view: CalendarView, days: Date[]) {
  if (view === "day") return dayLabel(day, { day: "numeric", month: "long", year: "numeric" });
  if (view === "month" || days[0].getMonth() === days[6].getMonth()) return monthLabel(day);
  return dayLabel(days[0], { month: "short", year: days[0].getFullYear() === days[6].getFullYear() ? undefined : "numeric" })
    + " – " + dayLabel(days[6], { month: "short", year: "numeric" });
}

function eventTiming(item: CalendarEvent) {
  // All-day dates have an exclusive end. Use civil days even across DST changes.
  if (item.allDay) {
    const days = (Date.parse(item.end) - Date.parse(item.start)) / 86_400_000;
    return days > 1 ? `All day · ${days} days` : "All day";
  }
  const start = dateOf(item.start), end = dateOf(item.end);
  const minutes = Math.round((end.getTime() - start.getTime()) / 60_000);
  const hours = Math.floor(minutes / 60), remaining = minutes % 60;
  const duration = [hours && hours + " h", (remaining || !hours) && remaining + " min"].filter(Boolean).join(" ");
  return `${timeLabel(start)} – ${timeLabel(end)} · ${duration}`;
}

function TimingBlock({ item, style }: { item: CalendarEvent; style?: CSSProperties }) {
  const label = eventTiming(item);
  return <span className={style ? s.slot : s.pill} title={label} style={style}>{label}</span>;
}

export function CalendarRoomPreview({ room, onOpen, streamerMode }: { room: CalendarState; onOpen: () => void; streamerMode?: boolean }) {
  const { now, query, ids } = room;
  const today = eventsOn(query.data?.events ?? [], now);
  const items = today.filter(item => item.allDay || dateOf(item.end) > now);
  const nearest = [...items.filter(item => !item.allDay), ...items.filter(item => item.allDay)].slice(0, 2);
  const missing = ids.some(id => !query.data?.accounts.some(account => account.calendars.some(item => item.id === id)));
  return <button type="button" className={s.preview} onClick={() => { room.select(now); onOpen(); }}
    aria-label={streamerMode && nearest.length ? "Open calendar · " + nearest.map(eventTiming).join(", ") : "Open calendar"}>
    <span><CalendarDays size={15}/><b>Calendar</b><ArrowDownRight size={14}/></span>
    <strong>{timeLabel(now)} <small>{dayLabel(now, { weekday: "short", day: "numeric", month: "short" })}</small></strong>
    {nearest.map(item => streamerMode ? <span key={keyOf(item)}>{eventTiming(item)}</span> :
      <span key={keyOf(item)} title={item.title} style={tint(item.calendarId)}>
        <time>{item.allDay ? "All day" : dateOf(item.start) < now ? "Now" : timeLabel(dateOf(item.start))}</time>
        <span>{item.title}</span>
      </span>)}
    {!nearest.length && <small>{query.isError ? "Calendar offline" : !ids.length ? "Choose calendars" : query.isFetching
      ? "Updating…" : missing || query.data?.accounts.some(account => account.warning) || query.data?.warnings.length ? "Check calendars" : "No upcoming events"}</small>}
  </button>;
}

function MiniMonth({ room }: { room: CalendarState }) {
  const { current, now, select } = room;
  const [month, setMonth] = useState(current);
  const key = dateKey(current);
  useEffect(() => { setMonth(dateOf(key)); }, [key]);
  return <div className={s.mini}>
    <header><strong>{monthLabel(month)}</strong>
      <button type="button" aria-label="Previous mini month" onClick={() => setMonth(shift(month, "month", -1))}><ChevronLeft size={15}/></button>
      <button type="button" aria-label="Next mini month" onClick={() => setMonth(shift(month, "month", 1))}><ChevronRight size={15}/></button>
    </header>
    <div>{weekdays.map(name => <span key={name}>{name[0]}</span>)}
      {visibleDays(month, "month").map(day => <button key={dateKey(day)} type="button" data-muted={day.getMonth() !== month.getMonth()}
        aria-label={dayLabel(day, { dateStyle: "long" })} aria-pressed={key === dateKey(day)}
        aria-current={dateKey(day) === dateKey(now) ? "date" : undefined} onClick={() => select(day)}>{day.getDate()}</button>)}
    </div>
  </div>;
}

function CalendarSources({ room }: { room: CalendarState }) {
  const { query, toggle, ids } = room;
  const { data } = query;
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState("");
  const refresh = () => { void query.refetch(); };
  async function allow() {
    setAsking(true);
    setError("");
    try { await roomRequest("calendar", "/access", "POST"); refresh(); }
    catch (err) { setError((err as Error).message); }
    finally { setAsking(false); }
  }
  return <aside className={s.sources} id="calendar-sources">
    <MiniMonth room={room}/>
    <h2>My calendars</h2>
    {data && (data.local === "prompt" || data.local === "writeOnly") && <section>
      <p>macOS requires Full Access to read events. Machiya only reads calendars you select.</p>
      <button className={s.action} type="button" disabled={asking} onClick={allow}><Plus size={14}/>Connect Mac calendars</button>
    </section>}
    {error && <p role="alert">{error}</p>}
    {data?.local === "denied" && <p>Allow calendar access in System Settings → Privacy &amp; Security → Calendars, then refresh.</p>}
    {data?.local === "unavailable" && <p role="status">Mac calendars unavailable. Refresh to try again.</p>}
    {data?.accounts.map(account => <section key={account.id}>
      <strong>{account.label}</strong>
      <small>{account.provider === "apple" ? "On this Mac" : "Microsoft"}</small>
      {account.warning && <p role="status">{account.warning}</p>}
      {account.calendars.map(item => <label key={item.id} style={tint(item.id)}>
        <input type="checkbox" checked={ids.includes(item.id)} disabled={ids.length >= 128 && !ids.includes(item.id)} onChange={() => toggle(item.id)}/>
        <i><Check size={12} strokeWidth={3} /></i>{item.label}
      </label>)}
      {account.provider === "microsoft" && <MicrosoftDisconnect id={account.id} service="calendar" onDisconnected={refresh}/>}
    </section>)}
    {data?.microsoft && <details>
      <summary>Microsoft accounts</summary>
      <MicrosoftConnect service="calendar" onConnected={refresh}/>
    </details>}
    {data && !data.microsoft && data.local === "unsupported" && <p>No supported calendar connection on this build.</p>}
    <p>Read only · Refreshes every 15 min</p>
  </aside>;
}

type GridProps = { room: CalendarState; open?: (item: CalendarEvent) => void };
function Month({ room, open }: GridProps) {
  const { now, current, days, query, select } = room;
  return <div className={s.month} style={{ "--weeks": days.length / 7 } as CSSProperties}>
    {weekdays.map(name => <strong key={name}>{name}</strong>)}
    {days.map(day => {
      const events = eventsOn(query.data?.events ?? [], day);
      return <div key={dateKey(day)} data-muted={day.getMonth() !== current.getMonth()} data-today={dateKey(day) === dateKey(now)}>
        <button type="button" aria-label={"Show " + dayLabel(day, { dateStyle: "long" })} className={s.date}
          onClick={() => select(day, "day")}>{day.getDate()}</button>
        {events.slice(0, 3).map(item => !open ? <TimingBlock key={keyOf(item)} item={item}/> :
          <button type="button" key={keyOf(item)} className={s.pill} style={tint(item.calendarId)}
            onClick={() => open(item)} title={item.title}>{!item.allDay && <time>{timeLabel(dateOf(item.start))} </time>}{item.title}</button>)}
        {events.length > 3 && <button className={s.more} type="button" onClick={() => select(day, "day")}>+{events.length - 3} more</button>}
      </div>;
    })}
  </div>;
}

function Schedule({ room, open }: GridProps) {
  const { now, days, query, select } = room;
  const today = dateKey(now);
  const columns = days.map(day => ({ day, key: dateKey(day), items: eventsOn(query.data?.events ?? [], day) }));
  const scroll = useRef<HTMLDivElement>(null);
  const from = columns[0].key;
  const count = columns.length;
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const hour = node.querySelector<HTMLElement>("time")?.offsetHeight || 60;
    const date = new Date();
    const matches = dateKey(date) >= from && dateKey(date) <= dateKey(localDay(dateOf(from), count - 1));
    node.scrollTop = Math.max(0, (matches ? minuteOfDay(date) / 60 - 2 : 7) * hour);
  }, [from, count]);
  return <div className={s.schedule} ref={scroll} style={{ "--days": count } as CSSProperties}>
    <div className={s.head}>
      <small>All day</small>
      {columns.map(({ day, key, items }) => <div data-today={key === today} key={key}>
        <button type="button" aria-label={"Show " + dayLabel(day, { dateStyle: "long" })} onClick={() => select(day, "day")}>
          {dayLabel(day, { weekday: count === 1 ? "long" : "short" })} <span className={s.date}>{day.getDate()}</span>
        </button>
        {items.filter(item => item.allDay).map(item => !open ? <TimingBlock key={keyOf(item)} item={item}/> :
          <button key={keyOf(item)} type="button" className={s.pill}
            title={item.title} style={tint(item.calendarId)} onClick={() => open(item)}>{item.title}</button>)}
      </div>)}
    </div>
    <div className={s.timeline}>
      <div className={s.hours}>{Array.from({ length: 24 }, (_, i) => <time key={i}>{String(i).padStart(2, "0")}:00</time>)}</div>
      {columns.map(({ day, key, items }) => <div key={key} className={s.lane} data-today={key === today}>
        {timedLayout(items, day).map(({ item, top, bottom, column, columns: total }) => {
          const position = { left: column * 100 / total + "%", width: "calc(" + 100 / total + "% - 4px)",
            top: top / 14.4 + "%", height: "calc(" + (bottom - top) / 14.4 + "% - 2px)" };
          if (!open) return <TimingBlock key={keyOf(item)} item={item} style={position}/>;
          const label = timeLabel(dateOf(item.start)) + " – " + timeLabel(dateOf(item.end));
          return <button key={keyOf(item)} type="button" onClick={() => open(item)} className={s.slot}
            title={item.title + " · " + label} style={{ ...tint(item.calendarId), ...position }}>
            <strong>{item.title}</strong><span>{label}</span>{item.location && <span>{item.location}</span>}
          </button>;
        })}
        {key === today && <i aria-label="Current time" className={s.line} style={{ top: minuteOfDay(now) / 14.4 + "%" }}/>}
      </div>)}
    </div>
  </div>;
}

function Detail({ event, room, close }: { event: CalendarEvent; room: CalendarState; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const account = room.query.data?.accounts.find(item => item.calendars.some(calendar => calendar.id === event.calendarId));
  const calendar = account?.calendars.find(item => item.id === event.calendarId);
  const start = dateOf(event.start);
  const end = event.allDay ? localDay(dateOf(event.end), -1) : dateOf(event.end);
  const long = (date: Date) => dayLabel(date, { weekday: "short", day: "numeric", month: "long", year: "numeric" });
  const label = dateKey(start) === dateKey(end) ? long(start) : long(start) + " – " + long(end);
  return <dialog ref={dialog} onClose={close} className={s.detail} aria-labelledby="event-title" style={tint(event.calendarId)}>
    <button type="button" aria-label="Close event" onClick={() => dialog.current?.close()}><X size={18}/></button>
    <small>{account?.label} · {calendar?.label}</small>
    <h2 id="event-title">{event.title}</h2>
    <p><CalendarDays size={16}/>{label}</p>
    <p><Clock3 size={16}/>{event.allDay ? "All day" : timeLabel(start) + " – " + timeLabel(end) + " · " + room.zone}</p>
    {event.location && <p><MapPin size={16}/>{event.location}</p>}
  </dialog>;
}

function CalendarContent({ room, sources }: { room: CalendarState; sources: boolean }) {
  const { query, ids, view, now } = room;
  const [eventId, setEventId] = useState<string>();
  const event = query.data?.events.find(item => keyOf(item) === eventId);
  const open = (item: CalendarEvent) => setEventId(keyOf(item));
  const hasSelection = query.data?.accounts.some(account => account.calendars.some(calendar => ids.includes(calendar.id)));
  return <>
    <div className={s.body}>
      {sources && <CalendarSources room={room}/>}
      <section className={s.page} aria-label="Events">
        <div className={s.clock}><span><i/>{dayLabel(now, { weekday: "long", day: "numeric", month: "short" })}</span>
          <strong>{timeLabel(now)}</strong><small>{room.zone}</small></div>
        {query.isError && <p role="alert">{query.error.message}</p>}
        {query.data?.warnings.map(message => <p role="status" key={message}>{message}</p>)}
        {!hasSelection && !query.isError && <p role="status">{query.isPending ? "Loading calendars…" : "Choose calendars in My calendars to show events."}</p>}
        {view === "month" ? <Month room={room} open={open}/> : <Schedule room={room} open={open}/>}
      </section>
    </div>
    {event && <Detail event={event} room={room} close={() => setEventId(undefined)}/>}
  </>;
}

function StreamerCalendar({ room }: { room: CalendarState }) {
  const { query, ids, view } = room;
  const status = query.isError ? "Calendar unavailable" : !ids.length ? "No calendars selected"
    : query.isPending || query.isPlaceholderData ? "Updating…"
    : query.data.warnings.length || query.data.accounts.some(account => account.warning) ? "Calendar incomplete"
    : !query.data.events.length ? "No events" : undefined;
  return <section className={s.page} aria-label="Events">
    {status && <p role="status">{status}</p>}
    {view === "month" ? <Month room={room}/> : <Schedule room={room}/>}
  </section>;
}

export function CalendarRoom({ room, streamerMode }: { room: CalendarState; streamerMode?: boolean }) {
  const { query, ids, view, current, days, now, select, move } = room;
  const page = useRef<HTMLElement>(null);
  const [sources, setSources] = useState(true);
  useLayoutEffect(() => {
    const width = page.current?.clientWidth;
    if (width && width < 790 && ids.length) setSources(false);
  }, []);
  return <main className={s.calendar} ref={page}>
    <header className={s.bar}>
      {!streamerMode && <button type="button" aria-label="My calendars" title="My calendars" aria-expanded={sources} aria-controls="calendar-sources"
        onClick={() => setSources(!sources)}><PanelLeft size={17}/></button>}
      <button className={s.today} type="button" onClick={() => select(now)}>Today</button>
      <button type="button" aria-label={"Previous " + view} onClick={() => move(-1)}><ChevronLeft size={18}/></button>
      <button type="button" aria-label={"Next " + view} onClick={() => move(1)}><ChevronRight size={18}/></button>
      <h1>{caption(current, view, days)}</h1>
      <div className={s.tabs} role="group" aria-label="Calendar view">
        {(["day", "week", "month"] as const).map(item => <button type="button" key={item} aria-pressed={view === item}
          onClick={() => select(current, item)}>{item[0].toUpperCase() + item.slice(1)}</button>)}
      </div>
      <button type="button" onClick={() => void query.refetch()} disabled={query.isFetching} aria-label="Refresh calendar" title="Refresh calendar">
        <RefreshCw size={16} className={query.isFetching ? "animate-spin" : undefined}/></button>
    </header>
    {streamerMode ? <StreamerCalendar room={room}/> : <CalendarContent room={room} sources={sources}/>}
  </main>;
}
