import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { useMailRoom, type MailConnection, type MailMessage } from "@/lib/mail-room";
import { mailWidgetStorageKey } from "@/lib/mail-widget";
import { notificationSettingsKey, readNotificationSettings } from "@/lib/notification-widget";
import { useTeamsRoom, type RoomConnection, type RoomMessage } from "@/lib/teams-room";
import { useTelegramRoom, type TelegramUnreadMessage } from "@/lib/telegram-room";
import { MailRoomPreview } from "./mail-room-preview";
import { NotificationWidget } from "./notification-widget";

const id = (number: number) => number.toString(16).padStart(64, "0");
const at = (minute: number) => new Date(Date.UTC(2026, 11, 18, 8, minute)).toISOString();
const telegram: TelegramUnreadMessage = { id: id(1), at: at(1), chatId: "fixture-chat", chatTitle: "Fixture chat", author: "Telegram author", text: "Telegram message 🎧 @Avery **literal** spoiler",
  formatting: [{ start: 20, end: 26, style: "mention" }, { start: 39, end: 46, style: "spoiler" }],
  mention: true, audio: { id: id(6), name: "Voice message", duration: 7 } };
const teams: RoomMessage = { id: id(1), createdAt: at(3), conversation: { name: "Fixture team", kind: "chat" }, author: "Teams author",
  mention: true, unread: true, text: `${"Long Teams message. ".repeat(150)}<b>Final line</b>`, attachments: [
    { kind: "image", image: { mimeType: "image/png", base64: "dGVhbXM=", alt: "Example chart" } },
    { kind: "file", name: "agenda.pdf" }, { kind: "image" },
  ] };
const mail: MailMessage = { id: id(2), receivedAt: at(2), subject: "Mail subject", sender: "Mail author", preview: "Plain mail summary **literal**", unread: true };
const teamsAccounts: RoomConnection[] = [
  { id: "teams-a", status: "ready", mode: "local", label: "Teams A", messages: [teams], mentions: [teams] },
  { id: "teams-b", status: "partial", mode: "provider", label: "Teams B", messages: [{ ...teams, id: id(3), author: "Other team",
    text: "Other Teams message @Alex italic", formatting: [{ start: 20, end: 25, style: "mention" }, { start: 26, end: 32, style: "italic" }] }], mentions: [] },
];
const mailAccounts: MailConnection[] = [
  { id: "mail-a", status: "ready", source: "apple-mail", label: "Mail A", messages: [mail] },
  { id: "mail-b", status: "ready", source: "microsoft", label: "Mail B", messages: [{ ...mail, id: id(4), subject: "Other mail" }] },
  { id: "disabled-mail", status: "ready", source: "microsoft", enabled: false, label: "Disabled mail", messages: [{ ...mail, id: id(5), subject: "Disabled mail" }] },
];

function renderWidget(saved: Record<string, unknown> = {}, connectedMail: MailConnection[] = mailAccounts, telegramMessages = [telegram],
  connectedTeams: RoomConnection[] = teamsAccounts, streamerMode = false) {
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => key in saved ? JSON.stringify(saved[key]) : null } });
  vi.stubGlobal("localStorage", window.localStorage);
  const client = new QueryClient();
  client.setQueryData(["desktop", "teams-room"], { connections: connectedTeams });
  client.setQueryData(["desktop", "mail-room"], { connections: connectedMail });
  client.setQueryData(["desktop", "telegram-room"], { status: "connected", unread: { status: "partial", messages: telegramMessages } });
  const noop = () => undefined;
  function View() {
    const telegramRoom = useTelegramRoom(true);
    const teamsRoom = useTeamsRoom(true);
    const mailRoom = useMailRoom(true);
    return <><NotificationWidget telegram={telegramRoom} teams={teamsRoom} mail={mailRoom} streamerMode={streamerMode} onOpen={noop} onOpenMail={noop}/>
      <MailRoomPreview room={mailRoom} onOpen={noop} onOpenMessage={noop}/></>;
  }
  return renderToStaticMarkup(<QueryClientProvider client={client}><View/></QueryClientProvider>);
}

afterEach(() => vi.unstubAllGlobals());

test("anonymizes all sources including mail while retaining the combined filters, limits and seen state", () => {
  const saved = { [notificationSettingsKey]: { accounts: { teams: ["teams-a"] } },
    "agent-control:notifications-preview-limit": 2, [mailWidgetStorageKey]: { seen: [id(4)] } };
  const [combined, individualMail] = renderWidget(saved, mailAccounts, [telegram], teamsAccounts, true).split('aria-label="Mail preview"');
  expect(combined).toContain("3 pending");
  expect(combined.match(/New notification/g)).toHaveLength(2);
  expect(combined).not.toMatch(/teams|telegram|mail|fixture|avery|voice|chart|agenda|<img|<time|audio|author|data-source|lucide-send|lucide-messages-square|aria-haspopup|<bdi/i);
  expect(individualMail).toContain("Mail subject");
  expect(renderWidget(saved)).toContain("Fixture team");
});

test("merges the room feed newest first and shows full Teams text and available attachments", () => {
  const view = renderWidget();
  expect(view.indexOf("Teams author")).toBeLessThan(view.indexOf("Mail subject"));
  expect(view.indexOf("Mail subject")).toBeLessThan(view.indexOf("Telegram author"));
  expect(view).toContain(`${"Long Teams message. ".repeat(150)}&lt;b&gt;Final line&lt;/b&gt;`);
  expect(view).toContain('src="data:image/png;base64,dGVhbXM="');
  expect(view).toContain("agenda.pdf");
  expect(view).toContain("Image preview unavailable");
  expect(view).toContain("Plain mail summary");
  expect(view).toContain(">Voice message</span>");
  expect(view).toContain(">0:07</small>");
  expect(view).not.toContain(">Mention</span>");
  expect(view).not.toContain("<audio");
  expect(view).toContain("5 pending");
  expect(view).not.toContain("Disabled mail");
});

test("shows accessible icons and conversation headings with provider-native text formatting", () => {
  const [combined] = renderWidget().split('aria-label="Mail preview"');
  const headings = [...combined.matchAll(/<header\b[^>]*>([\s\S]*?)<\/header>/g)].map(([, heading]) => heading);
  for (const [source, title, author] of [["Teams", "Fixture team", "Teams author"], ["Telegram", "Fixture chat", "Telegram author"], ["Mail", "Mail subject", "Mail author"]]) {
    const heading = headings.find(item => item.includes(`aria-label="${source}"`) && item.includes(`>${title}<`));
    expect(heading).toBeDefined();
    expect(heading).toMatch(/role="img"[^>]*><svg[^>]*aria-hidden="true"/);
    expect(heading).toContain("<time dateTime=");
    if (author) {
      expect(heading).toContain(`<bdi>${author}</bdi></span>`);
      expect(heading!.indexOf("</time>")).toBeLessThan(heading!.indexOf(`<bdi>${author}</bdi></span>`));
    }
    expect(heading).not.toContain(`>${source}<`);
  }
  expect(combined).toMatch(/<strong[^>]*>@Avery<\/strong>/);
  expect(combined).toMatch(/<strong[^>]*>@Alex<\/strong>/);
  expect(combined).toContain("<em>italic</em>");
  expect(combined).toContain("Show hidden text");
  expect(combined).toContain("Plain mail summary **literal**");
  const mailEntry = combined.match(/<article>(?:(?!<\/article>)[\s\S])*?<bdi>Mail subject<\/bdi>[\s\S]*?<\/article>/)?.[0];
  expect(mailEntry).toMatch(/<button[^>]*><bdi>Mail subject<\/bdi>/);
  expect(mailEntry?.match(/>Mail subject</g)).toHaveLength(1);
  expect(mailEntry?.match(/>Mail author</g)).toHaveLength(1);
});

test("puts Teams and Telegram chats first and shows a second author line only for a distinct name", () => {
  const view = renderWidget({}, [], [
    { ...telegram, author: "Avery", chatTitle: "Avery", text: "Direct message", formatting: undefined },
    { ...telegram, id: id(7), author: "Élodie", chatTitle: " E\u0301lodie ", text: "Another direct message", formatting: undefined, mention: undefined },
    { ...telegram, id: id(8), author: "Robin", chatTitle: "Release planning", text: "Group message", formatting: undefined, mention: undefined },
  ], [{ ...teamsAccounts[0], messages: [
    { ...teams, author: "Morgan", conversation: { name: "Morgan", kind: "chat" }, text: "Teams direct message", attachments: undefined },
    { ...teams, id: id(9), author: "Devon", conversation: { name: "Engineering", kind: "channel" }, text: "Teams channel message", attachments: undefined },
  ], mentions: [] }]);
  const entries = [...view.matchAll(/<article>([\s\S]*?)<\/article>/g)].map(([, entry]) => entry);
  const direct = entries.find(entry => entry.includes(">Direct message<"))!;
  expect(direct.match(/>Avery</g)).toHaveLength(1);
  expect(direct).not.toContain(">Mention</span>");
  const equivalent = entries.find(entry => entry.includes(">Another direct message<"))!;
  expect(equivalent.normalize()).not.toContain("> Élodie <");
  expect(equivalent.normalize()).toMatch(/<bdi>Élodie<\/bdi><\/strong>/);
  const group = entries.find(entry => entry.includes(">Group message<"))!;
  expect(group).toMatch(/<bdi>Release planning<\/bdi><\/strong>.*<time\b.*<\/time><\/div><span[^>]*><bdi>Robin<\/bdi><\/span>/);
  const teamsDirect = entries.find(entry => entry.includes(">Teams direct message<"))!;
  expect(teamsDirect.match(/>Morgan</g)).toHaveLength(1);
  expect(teamsDirect).toMatch(/<bdi>Morgan<\/bdi><\/strong>/);
  const channel = entries.find(entry => entry.includes(">Teams channel message<"))!;
  expect(channel).toMatch(/<bdi>Engineering<\/bdi><\/strong>.*<time\b.*<\/time><\/div><span[^>]*><bdi>Devon<\/bdi><\/span>/);
});

test("filters sources and account selections for the combined widget alone", () => {
  const view = renderWidget({ [notificationSettingsKey]: { enabled: { telegram: false }, accounts: { teams: ["teams-b"], mail: [] } } });
  const [combined, individualMail] = view.split('aria-label="Mail preview"');
  expect(combined).toContain("Other Teams message");
  expect(combined).not.toContain("No accounts selected");
  expect(combined).not.toContain("Teams author");
  expect(combined).not.toContain("Telegram message");
  expect(combined).not.toContain("Mail subject");
  expect(individualMail).toContain("Mail subject");
});

test("keeps partial coverage and disconnected sources out of the closed widget", () => {
  const [combined] = renderWidget({}, []).split('aria-label="Mail preview"');
  expect(combined).toContain("Telegram message");
  expect(combined).toContain("3 pending");
  expect(combined).not.toContain("Partial results");
  expect(combined).not.toContain("Not connected");
});

test("honors the existing seen keys for all providers and keeps the remaining mail in both widgets", () => {
  const view = renderWidget({ "agent-control:teams-seen": [teams.id], "agent-control:telegram-seen": [telegram.id],
    [mailWidgetStorageKey]: { seen: [mail.id], limit: 1 } });
  expect(view).toContain("2 pending");
  const [combined, individualMail] = view.split('aria-label="Mail preview"');
  expect(combined).toMatch(/<button[^>]*><bdi>Other mail<\/bdi>/);
  expect(individualMail).toMatch(/<strong[^>]*>Other mail/);
  expect(view).not.toContain("Mail subject");
  expect(view).not.toContain("Telegram message");
  expect(view).not.toContain("Teams author");
});

test("recovers malformed settings and distinguishes all accounts from an empty selection", () => {
  const defaults = readNotificationSettings("invalid");
  expect(defaults).toEqual({ enabled: { telegram: true, teams: true, mail: true }, accounts: { teams: null, mail: null } });
  expect(readNotificationSettings('{"enabled":{"teams":false,"mail":"false"},"accounts":{"mail":[],"teams":["a","a",1]}}'))
    .toEqual({ enabled: { telegram: true, teams: false, mail: true }, accounts: { teams: ["a"], mail: [] } });
});
