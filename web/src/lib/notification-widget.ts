import type { MailMessage } from "./mail-room";
import type { RoomMessage } from "./teams-room";
import type { TelegramUnreadMessage } from "./telegram-room";

export const notificationSources = ["telegram", "teams", "mail"] as const;
export type NotificationSource = typeof notificationSources[number];
export type AccountSource = Exclude<NotificationSource, "telegram">;
export const notificationSourceLabels: Record<NotificationSource, string> = { telegram: "Telegram", teams: "Teams", mail: "Mail" };
export const notificationSettingsKey = "machiya:notifications-widget";

export type NotificationSettings = {
  enabled: Record<NotificationSource, boolean>;
  accounts: Record<AccountSource, string[] | null>;
};

export function readNotificationSettings(saved: string | null): NotificationSettings {
  let value: Partial<NotificationSettings> | null = null;
  try { value = JSON.parse(saved ?? "null"); } catch { /* Use the defaults for invalid preferences. */ }
  const accounts = (source: AccountSource) => {
    const ids = value?.accounts?.[source];
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === "string" && id.length > 0))] : null;
  };
  return {
    enabled: { telegram: value?.enabled?.telegram !== false, teams: value?.enabled?.teams !== false, mail: value?.enabled?.mail !== false },
    accounts: { teams: accounts("teams"), mail: accounts("mail") },
  };
}

export function includesNotificationAccount(selection: readonly string[] | null, id: string) {
  return selection === null || selection.includes(id);
}

type AccountMessage<T> = { connectionId: string; message: T };
type NotificationMessages = {
  telegram: readonly TelegramUnreadMessage[];
  teams: readonly AccountMessage<RoomMessage>[];
  mail: readonly AccountMessage<MailMessage>[];
};
export type NotificationEntry = { at: string } & (
  { source: "telegram"; message: TelegramUnreadMessage } |
  ({ source: "teams" } & AccountMessage<RoomMessage>) |
  ({ source: "mail" } & AccountMessage<MailMessage>)
);

export function notificationFeed(messages: NotificationMessages, { enabled, accounts }: NotificationSettings) {
  const feed: NotificationEntry[] = [];
  if (enabled.telegram) {
    for (const message of messages.telegram) feed.push({ source: "telegram", at: message.at, message });
  }
  if (enabled.teams) {
    for (const entry of messages.teams) {
      if (includesNotificationAccount(accounts.teams, entry.connectionId)) feed.push({ source: "teams", at: entry.message.createdAt, ...entry });
    }
  }
  if (enabled.mail) {
    for (const entry of messages.mail) {
      if (includesNotificationAccount(accounts.mail, entry.connectionId)) feed.push({ source: "mail", at: entry.message.receivedAt, ...entry });
    }
  }
  return feed.sort((left, right) => Date.parse(right.at) - Date.parse(left.at));
}
