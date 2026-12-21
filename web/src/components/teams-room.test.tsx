import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";
import { useTeamsRoom, type RoomMessage } from "@/lib/teams-room";
import { TeamsRoom, TeamsRoomPreview } from "./teams-room";

function message(index: number, content: Partial<RoomMessage> = {}): RoomMessage {
  return {
    id: String(index).padStart(64, "0"),
    conversation: { name: "Fixture chat", kind: "chat" },
    author: `Fixture author ${index}`,
    createdAt: new Date(Date.UTC(2026, 11, 12, 0, index)).toISOString(),
    text: `Fixture message (${index})`, unread: null, mention: false,
    ...content
  };
}

function renderTeams(messages: RoomMessage[], preview: boolean, streamerMode = false) {
  const client = new QueryClient();
  client.setQueryData(["desktop", "teams-room"], {
    room: "teams", local: { status: "configured", configPath: "fixture.json" }, providerAvailable: false,
    connections: [{ status: "ready", mode: "local", id: "fixture", label: "Fixture", messages, mentions: [messages[0]] }]
  });
  function View() {
    const room = useTeamsRoom(true);
    return preview ? <TeamsRoomPreview room={room} streamerMode={streamerMode} onOpen={() => undefined}/> : <TeamsRoom room={room} onBack={() => undefined}/>;
  }
  return renderToStaticMarkup(<QueryClientProvider client={client}><View/></QueryClientProvider>);
}

afterEach(() => vi.unstubAllGlobals());

test("keeps channel metadata, media and accessible labels out of the streamer preview", () => {
  const messages = [message(1, { unread: true, conversation: { name: "Sensitive channel", kind: "channel" },
    attachments: [{ kind: "image", image: { mimeType: "image/png", alt: "Chart", base64: "dGVhbXM=" } },
      { kind: "audio", audio: { id: "voice", name: "Audio" } }, { kind: "file", name: "agenda.pdf" }] })];
  const preview = renderTeams(messages, true, true);
  expect(preview).toContain("New notification");
  expect(preview).toContain('aria-label="Mark notification 1 as seen in Machiya"');
  expect(preview).not.toMatch(/teams|fixture|sensitive|<time|<img|chart|dGVhbXM|audio|agenda|aria-haspopup|data-source/i);
});

test("shows the complete Teams body, local image and attachment status in the widget and room", () => {
  const content = `Lina ${"A long message from the source. ".repeat(220)}\nLast line: <a> literal markup`;
  const image = { mimeType: "image/png", base64: "dGVhbXM=", alt: "Example chart" } as const;
  const messages = [message(1, { text: content, mention: true, formatting: [{ start: 0, end: 4, style: "mention" }], attachments: [
    { kind: "image", image }, { kind: "image" }, { kind: "file", name: "agenda.pdf" },
    { kind: "audio", audio: { id: "fixture-audio", name: "Audio message" } }
  ] }), message(2, { excerpt: true })];

  for (const preview of [true, false]) {
    const view = renderTeams(messages, preview);
    expect(view).toContain(`${"A long message from the source. ".repeat(220)}\nLast line: &lt;a&gt; literal markup`);
    expect(view).toContain('src="data:image/png;base64,dGVhbXM="');
    expect(view).toContain('alt="Example chart"');
    expect(view).toContain("Image preview unavailable");
    expect(view).toContain("agenda.pdf");
    expect(view).not.toContain("Teams returned a summary for this message.");
    expect(view).toContain('aria-haspopup="dialog"');
    expect(view).toContain("Audio message");
    expect(view).toMatch(/<strong[^>]*>Lina<\/strong>/);
    expect(view).not.toContain(">Mention</span>");
    expect(view).not.toContain("<audio");
  }
});

test("takes the ten newest messages by default and leaves messages pending until marked locally", () => {
  const messages = Array.from({ length: 12 }, (_, index) => message(index + 1));
  const fresh = renderTeams(messages, true);
  expect(fresh).toContain("Fixture message (12)");
  expect(fresh).toContain("Fixture message (3)");
  expect(fresh).not.toContain("Fixture message (2)");

  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => ({
    "agent-control:teams-seen": JSON.stringify([messages[11].id]),
    "agent-control:teams-preview-limit": "2"
  })[key] ?? null } });
  const reopened = renderTeams(messages, true);
  expect(reopened).toContain('aria-label="Teams widget settings" title="Teams widget settings" aria-expanded="false"');
  expect(reopened).not.toContain('aria-label="Maximum pending Teams messages"');
  expect(reopened).toContain('aria-label="Mark all Teams messages as seen"');
  expect(reopened).toContain('aria-label="Mark Teams message from Fixture author 11 as seen"');
  expect(reopened).toContain("Fixture message (11)");
  expect(reopened).toContain("Fixture message (10)");
  expect(reopened).not.toContain("Fixture message (12)");
  expect(reopened).not.toContain("Fixture message (9)");
});

test("keeps messages Teams marks read and the account's own messages in the room history", () => {
  const messages = [message(1, { unread: false }), message(2, { fromSelf: true }),
    message(3, { unread: true, conversation: { name: "Fixture channel", kind: "channel" } }), message(4)];
  const preview = renderTeams(messages, true);
  expect(preview).toContain("1 unread");
  expect(preview).toMatch(/<strong>Fixture author 3<\/strong><span[^>]*>Fixture channel<\/span>/);
  expect(preview).toContain("Fixture message (3)");
  expect(preview).toContain("Fixture message (4)");
  expect(preview).not.toContain("Fixture message (1)");
  expect(preview).not.toContain("Fixture message (2)");
  const room = renderTeams(messages, false);
  expect(room).toContain("Fixture message (1)");
  expect(room).toContain("Fixture message (2)");
});
