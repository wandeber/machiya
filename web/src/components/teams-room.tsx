import { ArrowDownRight, ArrowLeft, AtSign, Bell, BellOff, Check, CheckCheck, ChevronDown, File, ImageOff, MessagesSquare, RefreshCw } from "lucide-react";
import { useCallback, useState } from "react";
import { City } from "./office-city";
import { OfficeFloor } from "./office-exterior";
import { MicrosoftConnect, MicrosoftDisconnect } from "./microsoft-connect";
import { InboxWidgetSeenButton, InboxWidgetSettingsButton, InboxWidgetSettingsPanel, useInboxWidgetSettings } from "./inbox-widget-controls";
import { RoomAudioButton } from "./room-message";
import { RoomFormattedText } from "./room-formatted-text";
import { StreamerMessageWidget } from "./streamer-messages";
import type { RoomMessage, TeamsRoomState } from "@/lib/teams-room";
import styles from "./teams-room.module.css";

export function TeamsMessageContent({ message }: { message: RoomMessage }) {
  const legacyImage = !message.attachments?.length ? message.image : undefined;
  const attachments = message.attachments?.length ? message.attachments
    : legacyImage ? [{ kind: "image", image: legacyImage } as const] : [];
  const text = legacyImage && message.text === "[Image]" ? "" : message.text;

  return <div className={styles.messageContent} onPointerDown={event => event.stopPropagation()}>
    {text && <p><RoomFormattedText text={text} formatting={message.formatting}/></p>}
    {attachments.map((attachment, index) => {
      if (attachment.kind === "audio") return <RoomAudioButton key={attachment.audio.id} source="teams" audio={attachment.audio}/>;
      if (attachment.kind === "file") return <div className={styles.attachment} key={index}>
        <File size={14} aria-hidden="true"/>{attachment.name}
      </div>;
      const { image } = attachment;
      return image ? <img key={index} loading="lazy" decoding="async" src={`data:${image.mimeType};base64,${image.base64}`} alt={image.alt}/>
        : <div className={styles.attachment} key={index}><ImageOff size={14} aria-hidden="true"/>Image preview unavailable</div>;
    })}
  </div>;
}

export function TeamsRoomPreview({ room, onOpen, streamerMode }: { room: TeamsRoomState; onOpen: () => void; streamerMode?: boolean }) {
  const { query, unread, widgetPending, markSeen, markAllSeen } = room;
  const settings = useInboxWidgetSettings("Teams");
  if (streamerMode) return <StreamerMessageWidget settings={settings} count={widgetPending.length} onOpen={onOpen}
    onSeen={index => markSeen([widgetPending[index]])} onSeenAll={markAllSeen}/>;
  const connections = query.data?.connections ?? [];
  const latest = widgetPending.slice(0, settings.limit);
  const ready = connections.some(connection => connection.status === "ready" || connection.status === "partial");
  return <section className={styles.preview} aria-label="Teams room preview">
    <header className={styles.previewDoor}>
      <button type="button" onClick={onOpen} aria-label="Open Teams room">
        <MessagesSquare size={16} aria-hidden="true"/>
        <strong>Teams</strong>
        {unread.size > 0 && <span className={styles.previewUnread} role="status">{unread.size} unread</span>}
        <ArrowDownRight size={15} aria-hidden="true" className={styles.previewArrow}/>
      </button>
      <button type="button" aria-label="Refresh Teams preview" title="Refresh Teams preview" disabled={query.isFetching}
        onClick={() => void query.refetch()}><RefreshCw size={14} aria-hidden="true" className={query.isFetching ? "animate-spin" : undefined}/></button>
      <button type="button" aria-label="Mark all Teams messages as seen" title="Mark all Teams messages as seen" disabled={!widgetPending.length}
        onClick={markAllSeen}><CheckCheck size={15} aria-hidden="true"/></button>
      <InboxWidgetSettingsButton settings={settings}/>
    </header>
    <InboxWidgetSettingsPanel settings={settings}/>
    {latest.length ? <ol className={styles.previewItems} tabIndex={0} aria-label="Pending Teams messages">
      {latest.map(message => <li key={message.id}>
        <article>
          <header className={styles.previewMessageHeader}>
            <div className={styles.previewAuthor}>
              {unread.has(message.id) && <span className={styles.unread} role="img" aria-label="New or unread message"/>}
              <strong>{message.author}</strong>
              <span className={styles.context}>{message.conversation.name}</span>
            </div>
            <InboxWidgetSeenButton label={`Mark Teams message from ${message.author} as seen`} onClick={() => markSeen([message])}/>
          </header>
          <TeamsMessageContent message={message}/>
        </article>
      </li>)}
    </ol> : <p>{query.isFetching ? "Loading Teams…" : ready ? "No pending messages" : connections.length || query.isError
      ? "Teams unavailable" : query.data ? "Set up Teams" : "Loading Teams…"}</p>}
  </section>;
}

export function TeamsRoom({ room, onBack }: { room: TeamsRoomState; onBack: () => void }) {
  const { query, unread, widgetPending, markSeen, sound, toggleSound } = room;
  const [selection, setSelection] = useState("");
  const [mode, setMode] = useState<"messages" | "mentions">("messages");
  const [settings, setSettings] = useState(false);
  const { refetch } = query;
  const refresh = useCallback(() => { void refetch(); }, [refetch]);
  const current = query.data;
  const connections = current?.connections ?? [];
  const selected = connections.find(item => item.id === selection);
  const visible = selected ? [selected] : connections;
  const messages = visible.flatMap(connection => connection[mode].map(message => ({ connection, message })))
    .sort((left, right) => Date.parse(right.message.createdAt) - Date.parse(left.message.createdAt));
  const pendingIds = new Set(widgetPending.map(message => message.id));
  const pending = messages.map(({ message }) => message).filter(message => pendingIds.has(message.id));

  return <main className="office-shell" data-view="offices">
    <City />
    <div className="office-scene">
      <div className={`office-content ${styles.scene}`}>
        <section className={styles.building} aria-label="Microsoft Teams room">
          <OfficeFloor sign={null}>
            <div className={styles.room}>
              <header className={styles.header}>
                <button className="office-icon" type="button" title="Back to Building" aria-label="Back to Building" onClick={onBack}><ArrowLeft size={18}/></button>
                <h1><MessagesSquare size={22} aria-hidden="true"/> Teams</h1>
                <button className="office-icon" type="button" aria-label="Play a sound for new Teams messages" aria-pressed={sound}
                  title={sound ? "Mute Teams notifications" : "Play a sound for new Teams messages"} onClick={toggleSound}>{sound ? <Bell size={18}/> : <BellOff size={18}/>}</button>
                <button className="office-icon" type="button" aria-label="Refresh Teams" title="Refresh Teams" disabled={query.isFetching}
                  onClick={refresh}><RefreshCw size={17} className={query.isFetching ? "animate-spin" : undefined}/></button>
                <button className="office-btn" type="button" aria-expanded={settings} onClick={() => setSettings(!settings)}>
                  Connections <ChevronDown size={14}/>
                </button>
              </header>
              {settings && current && <section className={styles.settings} aria-label="Teams connections">
                <div>
                  <h2>Existing local source</h2>
                  <p>{current.local.status === "configured" ? "Reading from the configured Teams MCP connections."
                    : current.local.status === "invalid" ? "The local Teams connection file is invalid."
                      : "Add an existing read-only Teams MCP source in the local connection file."}</p>
                  <code>{current.local.configPath}</code>
                  <p>Each local connection uses its existing authorization. Its recent messages are sampled from up to five chats returned by the source.</p>
                </div>
                <div>
                  <h2>Microsoft sign-in</h2>
                  {current.providerError && <p role="alert">{current.providerError}</p>}
                  {current.providerAvailable ? <MicrosoftConnect service="teams" onConnected={refresh}/>
                    : <p>This Windows build supports the existing local source. Microsoft sign-in requires a supported private credential store.</p>}
                  {connections.filter(item => item.mode === "provider").map(item => <MicrosoftDisconnect service="teams" key={item.id} id={item.id.slice("provider:".length)} label={item.label} onDisconnected={refresh}/>)}
                </div>
              </section>}
              <div className={styles.filters}>
                <div className={styles.tabs} role="group" aria-label="Teams feed">
                  <button type="button" aria-pressed={mode === "messages"} onClick={() => setMode("messages")}><MessagesSquare size={15}/>Messages</button>
                  <button type="button" aria-pressed={mode === "mentions"} onClick={() => setMode("mentions")}><AtSign size={15}/>Mentions</button>
                </div>
                {connections.length > 1 && <select aria-label="Teams connection" value={selected?.id ?? ""} onChange={event => setSelection(event.target.value)}>
                  <option value="">All connections</option>
                  {connections.map(item => <option key={item.id} value={item.id}>{item.label} · {item.mode === "local" ? "Local MCP" : "Microsoft"}</option>)}
                </select>}
                <button className="office-btn" type="button" disabled={!pending.length} onClick={() => markSeen(pending)}>
                  <Check size={15}/>Mark visible as seen
                </button>
              </div>
              <div className={styles.content}>
                <p className={styles.refreshHint}>Checks for new activity every 15 minutes.</p>
                {query.isPending && <p role="status">Loading Teams…</p>}
                {query.isError && <p role="alert">{query.error.message}</p>}
                {current?.providerError && !settings && <p role="alert">{current.providerError}</p>}
                {visible.filter(item => item.detail).map(item => <p role="status" key={item.id}><strong>{item.label}</strong> · {item.detail}</p>)}
                {!messages.length && current && (connections.length ? <p>{mode === "messages" ? "No recent messages available." : "No recent mentions available."}</p>
                  : <div className={styles.empty}>
                    <MessagesSquare size={28} aria-hidden="true"/>
                    <p>{current.local.status === "invalid" ? "Check the local Teams connection file." : "Choose how to connect to Teams."}</p>
                    {!settings && <button className="office-btn primary" type="button" onClick={() => setSettings(true)}>Set up a connection</button>}
                  </div>)}
                {messages.length > 0 && <ol className={styles.messages}>{messages.map(({ connection, message }) => <li key={message.id}>
                  <article>
                    <header>
                      {unread.has(message.id) && <span className={styles.unread} role="img" aria-label="New or unread message"/>}
                      <strong>{message.author}</strong>
                      <span className={styles.context}>{message.conversation.name}{connections.length > 1 && ` · ${connection.label}`}</span>
                      <time dateTime={message.createdAt}>{new Date(message.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time>
                    </header>
                    <TeamsMessageContent message={message}/>
                  </article>
                </li>)}</ol>}
              </div>
            </div>
          </OfficeFloor>
        </section>
      </div>
    </div>
  </main>;
}
