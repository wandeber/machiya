import { conversationKey, type ActivityItem, type ActivityDelivery } from "./activity";
import { activityProjectId, type OfficeState } from "./office";

export const tourIdleMs = 15_000;
export type VisitKind = "arrival" | "construction" | "question" | "completed" | "delivery" | "quota" | "resumed" | "failed";
export interface Visit { room: string; kind: VisitKind; agent?: string; caption: string }
export interface TourSnapshot {
  rooms: Map<string, string>;
  known: Set<string>;
  people: Map<string, { room: string; item: ActivityItem }>;
  deliveries: Map<string, Visit>;
}
const projectRoom = (item: ActivityItem) => "project/" + activityProjectId(item);

// Include other rooms while one room is selected. Use persistent identities
// across controller/native ID handover and recursively place helpers at work.
export function tourSnapshot(items: ActivityItem[], history: ActivityItem[], deliveries: ActivityDelivery[], company?: OfficeState): TourSnapshot {
  const rooms = new Map<string, string>();
  const people: TourSnapshot["people"] = new Map();
  const events = new Map<string, Visit>();
  const assignments = new Map(company?.sessions.map(s => [s.agentId, s.departmentId]));
  for (const room of company?.company.departments ?? []) rooms.set(room.id, room.name);
  const known = new Set(company ? rooms.keys() : history.map(projectRoom));
  const byId = new Map(items.map(item => [item.id, item]));
  for (const item of items) {
    let room: string | undefined;
    if (company) {
      let parent: ActivityItem | undefined = item;
      const seen = new Set<string>();
      while (parent && !seen.has(parent.id) && !room) {
        seen.add(parent.id);
        room = parent.location?.departmentId ?? assignments.get(parent.agentId ?? "");
        parent = byId.get(parent.parentId ?? "");
      }
    } else {
      room = projectRoom(item);
      rooms.set(room, item.project || "No project");
    }
    if (room && rooms.has(room)) people.set(conversationKey(item), { item, room });
  }
  for (const delivery of deliveries) {
    const recipient = byId.get(delivery.to);
    if (!recipient) continue;
    const person = people.get(conversationKey(recipient));
    if (person) events.set(delivery.id, { room: person.room, kind: "delivery", agent: conversationKey(recipient), caption: "Message delivered · " + recipient.name });
  }
  for (const post of company?.recentPosts ?? []) {
    const room = rooms.has(post.to) ? post.to : post.from;
    if (rooms.has(room)) events.set("post/" + post.id, { room, kind: "delivery", caption: "Delivery · " + post.author });
  }
  return { rooms, known, people, deliveries: events };
}

function describe(room: string, item: ActivityItem, kind: VisitKind): Visit {
  const reset = item.quotaResetAt && new Date(item.quotaResetAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const labels = {
    arrival: "Joined the office", question: "Question pending", completed: "Work completed",
    construction: "New office", delivery: "Message delivered", resumed: "Capacity restored", failed: "Work interrupted",
    quota: item.quotaPaused ? "Quota recovery paused" : reset ? "Waiting for quota · estimated reset " + reset : "Waiting for quota"
  };
  return { room, kind, agent: conversationKey(item), caption: item.name + " · " + labels[kind] };
}

export class OfficeTour {
  private snapshot?: TourSnapshot;
  private known = new Set<string>();
  private activity = new Map<string, Visit>();
  private pending = new Map<string, Visit>();
  private revisited = new Set<string>();
  private prioritize = false;
  private lastInput: number;
  private seenDeliveries = new Set<string>();
  constructor(now: number) { this.lastInput = now; }

  interact(now: number) {
    this.lastInput = now;
    this.prioritize = true;
    this.revisited.clear();
  }

  update(next: TourSnapshot) {
    const previous = this.snapshot;
    this.snapshot = next;
    this.pending.clear();
    const enqueue = (visit: Visit) => {
      const current = this.activity.get(visit.room);
      if (current?.kind === "question" || (current?.kind === "construction" && visit.kind !== "question")) return;
      this.activity.set(visit.room, visit);
      this.revisited.clear();
    };
    const newRooms: string[] = [];
    for (const [room, name] of next.rooms) {
      if (previous && !this.known.has(room)) {
        newRooms.push(room);
        enqueue({ room, kind: "construction", caption: "New office · " + name });
      }
      this.known.add(room);
    }
    for (const room of next.known) this.known.add(room);
    for (const [key, { room, item }] of next.people) {
      const before = previous?.people.get(key);
      if (item.questionPending && !this.pending.has(room)) this.pending.set(room, describe(room, item, "question"));
      if (!previous) continue;
      if (item.questionPending && (!before?.item.questionPending || before.room !== room)) enqueue(describe(room, item, "question"));
      else if (item.state === "quota" && before?.item.state !== "quota") enqueue(describe(room, item, "quota"));
      else if (!before || before.room !== room) enqueue(describe(room, item, "arrival"));
      else if (before.item.state !== item.state) {
        if (item.state === "completed" || item.state === "failed") enqueue(describe(room, item, item.state));
        else if (before.item.state === "quota" && item.state === "working") enqueue(describe(room, item, "resumed"));
      }
    }
    for (const [id, delivery] of next.deliveries) {
      if (previous && !this.seenDeliveries.has(id)) enqueue(delivery);
      this.seenDeliveries.add(id);
    }
    if (this.seenDeliveries.size > 2000) this.seenDeliveries = new Set(next.deliveries.keys());
    for (const [room, visit] of this.activity) {
      if (!this.valid(visit)) this.activity.delete(room);
    }
    return newRooms;
  }

  valid(visit: Visit) {
    return this.snapshot?.rooms.has(visit.room) && (visit.kind !== "question" || this.pending.has(visit.room));
  }

  // The controller can acquire a native thread ID while the camera is moving.
  subject(visit: Visit) {
    const person = visit.agent ? this.snapshot?.people.get(visit.agent) : undefined;
    return person?.room === visit.room ? person.item : undefined;
  }

  needsAttention(visit: Visit) {
    const item = this.subject(visit);
    return visit.kind === "question" || !!item?.questionPending || item?.state === "waiting" ||
      (item?.state === "quota" && item.quotaPaused === true);
  }

  next(now: number, current?: string, idleMs = tourIdleMs): Visit | undefined {
    if (now - this.lastInput < idleMs) return;
    if (this.prioritize) {
      this.prioritize = false;
      const next = [...this.pending.values()].find(v => v.room !== current);
      if (next) {
        this.activity.delete(next.room);
        this.revisited.add(next.room);
        return next;
      }
    }
    const event = this.activity.values().next().value;
    if (event) {
      this.activity.delete(event.room);
      return event;
    }
    const remaining = [...this.pending.values()].filter(v => !this.revisited.has(v.room));
    const visit = remaining.find(v => v.room !== current) ?? remaining[0];
    if (visit) {
      this.revisited.add(visit.room);
      if (current !== visit.room) return visit;
    }
  }
}
