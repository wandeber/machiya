import { getPreference, setPreference } from "../lib/machiya-storage";
import { useEffect, useMemo, useState } from "react";
import { DELIVERY_WINDOW_MS, type ActivityDelivery } from "../../../mcp/agent-control/src/activity/types";
import type { SceneMember } from "./office-motion";

type Visit = { id: string; from: string; to: string; starts: number; ends: number };
type Arrival = {
  id: string; to: string; warningUntil: number; monitorUntil: number; returnAt?: number; ends: number;
};
type Schedule = { visits: Visit[]; arrivals: Arrival[] };
const visitTime = 8400;
const deskVisitTime = 6700;
const noticeTime = 3600;
const warningTime = 950;
const receiptKey = "machiya.office.delivery-receipts";
const receipts = new Map<string, number>();

function readReceipts(now: number) {
  try {
    const saved = JSON.parse(getPreference(sessionStorage, receiptKey) ?? "[]") as Array<[string, number]>;
    for (const [id, seenAt] of saved) {
      if (typeof id === "string" && Number.isFinite(seenAt)) receipts.set(id, seenAt);
    }
  } catch { /* The in-memory receipts still prevent replay within this page. */ }
  for (const [id, seenAt] of receipts) if (now - seenAt > DELIVERY_WINDOW_MS) receipts.delete(id);
}

export function useOfficeDeliveries(members: SceneMember[], deliveries: ActivityDelivery[] | undefined, paused: boolean) {
  const [schedule, setSchedule] = useState<Schedule>({ visits: [], arrivals: [] });
  const [at, wake] = useState(Date.now);
  const hasDeliveries = Boolean(deliveries?.length);
  useEffect(() => {
    if (!hasDeliveries) return;
    const visible = () => { if (!document.hidden) wake(Date.now()); };
    document.addEventListener("visibilitychange", visible);
    return () => document.removeEventListener("visibilitychange", visible);
  }, [hasDeliveries]);

  useEffect(() => {
    if (!schedule.arrivals.length && (!deliveries?.length || paused || document.hidden)) return;
    const now = Date.now();
    const byConversation = new Map(members.flatMap(member => member.conversationId ? [[member.conversationId, member] as const] : []));
    const inRoom = new Set(members.map(member => member.definitionId));
    const visits = schedule.visits.filter(visit => visit.ends > now && inRoom.has(visit.from) && inRoom.has(visit.to));
    const arrivals = schedule.arrivals.filter(arrival => arrival.ends > now && inRoom.has(arrival.to));
    let accepted = false;
    if (!paused && !document.hidden && deliveries?.length) {
      readReceipts(now);
      const occupied = new Set([...arrivals.map(arrival => arrival.to), ...visits.flatMap(visit => [visit.from, visit.to])]);
      for (const member of members) {
        if (member.signal || member.visiting) occupied.add(member.definitionId);
        if (member.visiting) occupied.add(member.visiting);
      }
      for (const delivery of deliveries) {
        if (receipts.has(delivery.id) || now - delivery.observedAt > DELIVERY_WINDOW_MS) continue;
        const from = delivery.from ? byConversation.get(delivery.from)?.definitionId : undefined;
        const recipient = byConversation.get(delivery.to);
        if (!recipient || from === recipient.definitionId || occupied.has(recipient.definitionId) || (from && occupied.has(from))) continue;
        const to = recipient.definitionId;
        const resting = recipient.state === "idle";
        const warningUntil = resting ? now + warningTime : now;
        const visitEnds = warningUntil + visitTime;
        if (from) {
          visits.push({ id: delivery.id, from, to, starts: warningUntil, ends: visitEnds });
          occupied.add(from);
        }
        // Keep the receiver's current position until the sender has talked.
        // A direct or off-screen delivery needs only the alert before returning.
        const returnAt = resting ? (from ? visitEnds : warningUntil) : undefined;
        const monitorUntil = now + noticeTime;
        arrivals.push({ id: delivery.id, to, warningUntil, monitorUntil, returnAt,
          ends: returnAt ? returnAt + deskVisitTime : from ? visitEnds : monitorUntil });
        receipts.set(delivery.id, now);
        occupied.add(to);
        accepted = true;
      }
      if (accepted) {
        try { setPreference(sessionStorage, receiptKey, JSON.stringify([...receipts].slice(-256))); }
        catch { /* Storage restrictions should not prevent the reaction. */ }
      }
    }
    if (accepted || visits.length !== schedule.visits.length || arrivals.length !== schedule.arrivals.length) {
      setSchedule({ visits, arrivals });
      wake(now);
    }
  }, [deliveries, members, paused, at, schedule]);

  useEffect(() => {
    const milestone = Math.min(...[
      ...schedule.visits.flatMap(visit => [visit.starts, visit.ends]),
      ...schedule.arrivals.flatMap(arrival => [arrival.warningUntil, arrival.monitorUntil, arrival.returnAt ?? 0, arrival.ends])
    ].filter(time => time > at));
    if (!Number.isFinite(milestone)) return;
    const timer = setTimeout(() => wake(Math.max(milestone, Date.now())), Math.max(0, milestone - Date.now()));
    return () => clearTimeout(timer);
  }, [at, schedule]);

  return useMemo(() => ({
    visits: schedule.visits.filter(visit => visit.starts <= at && visit.ends > at),
    notices: new Map(schedule.arrivals.filter(arrival => arrival.ends > at).map(arrival => [arrival.to, {
      id: arrival.id,
      monitor: arrival.monitorUntil > at,
      warning: arrival.warningUntil > at,
      returning: arrival.returnAt !== undefined && arrival.returnAt <= at
    }]))
  }), [at, schedule]);
}
