import type { MailConnection } from "./mail-room";

export const mailWidgetStorageKey = "machiya:mail-widget";
export const mailWidgetMaximumLimit = 30;
export const defaultMailWidgetLimit = 10;

export type MailWidgetPreferences = { limit: number; seen: string[] };

export function readMailWidgetPreferences(saved: string | null): MailWidgetPreferences {
  try {
    const value = JSON.parse(saved ?? "{}") as Partial<MailWidgetPreferences> | null;
    const limit = value?.limit;
    return {
      limit: typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= mailWidgetMaximumLimit
        ? limit : defaultMailWidgetLimit,
      seen: Array.isArray(value?.seen)
        ? value.seen.filter(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))
        : [],
    };
  } catch {
    return { limit: defaultMailWidgetLimit, seen: [] };
  }
}

export function mailWidgetFeed(connections: MailConnection[], { limit, seen }: MailWidgetPreferences) {
  const dismissed = new Set(seen);
  const pending = connections.flatMap(connection => connection.messages.map(message => ({ connectionId: connection.id, message })))
    .filter(({ message }) => !dismissed.has(message.id));
  const unreadCount = pending.filter(({ message }) => message.unread === true).length;
  pending.sort((left, right) => Date.parse(right.message.receivedAt) - Date.parse(left.message.receivedAt));
  return { pending, messages: pending.slice(0, limit), unreadCount };
}
