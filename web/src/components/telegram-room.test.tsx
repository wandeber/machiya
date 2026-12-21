import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { useTelegramRoom, type TelegramSnapshot, type TelegramUnreadMessage } from "@/lib/telegram-room";
import { TelegramRoom, TelegramRoomPreview } from "./telegram-room";

function renderRoom(snapshot: TelegramSnapshot, preview = false, streamerMode = false) {
  const client = new QueryClient();
  client.setQueryData(["desktop", "telegram-room"], snapshot);
  client.setQueryData(["desktop", "telegram-history", "21"], { chatId: "21", messages: [
    { id: "1", at: "2026-12-16T19:00:00Z", text: "Fixture private message", author: "Fixture author", outgoing: false }
  ] });
  function View() {
    const room = useTelegramRoom(true);
    return preview ? <TelegramRoomPreview room={room} streamerMode={streamerMode} onOpen={() => undefined}/> : <TelegramRoom room={room} onBack={() => undefined}/>;
  }
  return renderToStaticMarkup(<QueryClientProvider client={client}><View/></QueryClientProvider>);
}

const connected: TelegramSnapshot = { status: "connected", revision: "1", account: "Fixture account", chats: [
  { id: "21", title: "Fixture conversation", unread: 2, protected: false }
], unread: { status: "ready", messages: Array.from({ length: 11 }, (_, i) => ({
  id: i.toString(16).padStart(64, "0"), chatId: "22", chatTitle: "Fixture archived chat", author: "Archive author",
  at: "2026-12-16T19:00:00Z", text: `Unread fixture ${i + 1}.`
})) } };

test("renders anonymous arrivals up to the preview limit, including accessible controls", () => {
  const preview = renderRoom(connected, true, true);
  expect(preview).toContain("11 pending");
  expect(preview.match(/New notification/g)).toHaveLength(10);
  expect(preview).toContain('title="Mark notification 1 as seen in Machiya"');
  expect(preview).not.toMatch(/telegram|fixture|archived|author|2026-12-16|lucide-send|<time|data-source/i);
  const empty = renderRoom({ ...connected, unread: { messages: [], status: "ready" } }, true, true);
  expect(empty).toContain("No pending notifications");
  expect(empty).not.toContain("New notification");
});

test("previews ten verified unread messages with their chat, author, and local seen controls", () => {
  const office = renderRoom(connected, true);
  expect(office).toContain('aria-label="Open Telegram room"');
  expect(office).toContain("Unread fixture 10.");
  expect(office).not.toContain("Unread fixture 11.");
  expect(office).toContain("Fixture archived chat");
  expect(office).toContain("Archive author");
  expect(office).toContain('aria-label="Mark Telegram message from Archive author in Fixture archived chat as seen in Machiya"');
  expect(office).toContain('aria-label="Mark all loaded Telegram messages as seen in Machiya"');
  expect(office).toContain('aria-label="Telegram widget settings"');
  expect(office).not.toContain('aria-label="Maximum pending Telegram messages"');
  expect(office).not.toContain("Fixture private message");

  const room = renderRoom(connected);
  expect(room).toContain("Read only");
  expect(room).toContain("Fixture conversation");
  expect(room).toContain("Fixture private message");
});

test("renders partial coverage like a ready feed while still reporting unavailable data", () => {
  const messages = connected.unread!.messages;
  for (const feed of [messages, []]) {
    const partial = renderRoom({ ...connected, unread: { status: "partial", messages: feed } }, true);
    const ready = renderRoom({ ...connected, unread: { status: "ready", messages: feed } }, true);
    expect(partial).toBe(ready);
  }
  const unavailable = renderRoom({ ...connected, unread: { status: "unavailable", messages: [] } }, true);
  expect(unavailable).toContain("Unread messages unavailable");
});

test("renders the Telegram entity text in bold and keeps Keychain authorization in the room", () => {
  const message: TelegramUnreadMessage = { ...connected.unread!.messages[0], text: "Hello Lina", mention: true,
    formatting: [{ start: 6, end: 10, style: "mention" }] };
  const preview = renderRoom({ ...connected, unread: { status: "ready", messages: [message] } }, true);
  expect(preview).toMatch(/<strong[^>]*>Lina<\/strong>/);
  expect(preview).not.toContain(">Mention</span>");
  const blocked: TelegramSnapshot = { status: "unavailable", revision: "4", chats: [], keychainAccessRequired: true };
  expect(renderRoom(blocked)).toContain("Authorize Keychain access");
  expect(renderRoom(blocked, true)).not.toContain("Authorize Keychain access");
});

test("keeps protected conversations and project registration out of the sign-in flow", () => {
  const protectedRoom = renderRoom({ ...connected, chats: [{ ...connected.chats[0], protected: true }] });
  expect(protectedRoom).toContain("This chat restricts content previews.");
  expect(protectedRoom).not.toContain("Fixture private message");

  const signIn = renderRoom({ status: "sign-in", revision: "2", chats: [], challenge: "fixture", step: "password" });
  expect(signIn).toContain("Telegram two-step verification password");
  expect(signIn).toContain('type="password"');
  const unavailable = renderRoom({ status: "unavailable", revision: "3", chats: [], detail: "Telegram sign-in is unavailable in this build." });
  expect(unavailable).toContain("Telegram sign-in is unavailable in this build.");
  expect(unavailable).not.toContain("Connect Telegram");
});
