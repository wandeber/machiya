import { ArrowDownRight, ArrowLeft, CheckCheck, LockKeyhole, RefreshCw, Send } from "lucide-react";
import { useState, type FormEvent } from "react";
import { telegramRoomRequest, useTelegramHistory, type TelegramRoomState, type TelegramSignInStep, type TelegramSnapshot } from "@/lib/telegram-room";
import { InboxWidgetSeenButton, InboxWidgetSettingsButton, InboxWidgetSettingsPanel, useInboxWidgetSettings } from "./inbox-widget-controls";
import { City } from "./office-city";
import { OfficeFloor } from "./office-exterior";
import { RoomAudioButton } from "./room-message";
import { RoomFormattedText } from "./room-formatted-text";
import { StreamerMessageWidget } from "./streamer-messages";
import styles from "./telegram-room.module.css";

export function TelegramRoomPreview({ room, onOpen, streamerMode }: { room: TelegramRoomState; onOpen: () => void; streamerMode?: boolean }) {
  const { query, widgetPending, markSeen, markAllSeen } = room;
  const settings = useInboxWidgetSettings("Telegram");
  if (streamerMode) return <StreamerMessageWidget settings={settings} count={widgetPending.length} onOpen={onOpen}
    onSeen={index => markSeen([widgetPending[index]])} onSeenAll={markAllSeen}/>;
  const snapshot = query.data;
  const ready = snapshot?.status === "connected";
  const unreadStatus = snapshot?.unread?.status;
  const available = !query.isError && ready && unreadStatus !== "unavailable" && unreadStatus !== undefined;
  const empty = available && widgetPending.length === 0;

  return <section className={styles.preview} aria-label="Telegram room preview">
    <header className={styles.previewHeading}>
      <button type="button" onClick={onOpen} aria-label="Open Telegram room" className={styles.previewDoor}>
        <Send size={15} aria-hidden="true"/><strong>Telegram</strong><ArrowDownRight className={styles.previewArrow} size={15} aria-hidden="true"/>
      </button>
      <div className={styles.previewActions}>
        {ready && widgetPending.length > 0 && <button type="button" className={styles.previewAction}
          aria-label="Mark all loaded Telegram messages as seen in Machiya"
          title="Mark all loaded messages as seen in Machiya" onClick={markAllSeen}><CheckCheck size={15} aria-hidden="true"/></button>}
        <InboxWidgetSettingsButton settings={settings}/>
      </div>
    </header>
    <InboxWidgetSettingsPanel settings={settings}/>
    {widgetPending.length > 0 ? <ol className={styles.previewItems} tabIndex={0} aria-label="Pending Telegram messages">
      {widgetPending.slice(0, settings.limit).map(message => <li key={message.id}>
        <article className={styles.previewMessage}>
          <header>
            <div className={styles.previewMessageMeta}>
              <strong>{message.author}</strong><span className={styles.previewContext}>{message.chatTitle}</span>
            </div>
            <InboxWidgetSeenButton label={`Mark Telegram message from ${message.author} in ${message.chatTitle} as seen in Machiya`}
              onClick={() => markSeen([message])}/>
          </header>
          {message.text && <p><RoomFormattedText text={message.text} formatting={message.formatting}/></p>}
          {message.audio && <RoomAudioButton source="telegram" audio={message.audio}/>}
        </article>
      </li>)}
    </ol> : <p className={empty ? styles.previewEmpty : styles.previewActivity} role="status">{query.isError ? "Unavailable" : available
      ? "No pending messages"
      : ready ? snapshot.syncing ? "Syncing Telegram…" : "Unread messages unavailable" : previewStatus(snapshot?.status)}</p>}
  </section>;
}

function previewStatus(status: TelegramSnapshot["status"] | undefined) {
  switch (status) {
    case "unavailable": case "error": return "Unavailable";
    case "connecting": return "Connecting…";
    case "setup": return "Set up Telegram";
    case "disconnected": case "sign-in": return "Sign in";
    default: return "Loading…";
  }
}

export function TelegramRoom({ room, onBack }: { room: TelegramRoomState; onBack: () => void }) {
  const { query } = room;
  const snapshot = query.data;
  const [picked, setPicked] = useState("");
  const [action, setAction] = useState("");
  const [error, setError] = useState("");
  const connected = snapshot?.status === "connected";
  const chats = connected ? snapshot.chats : [];
  const selected = chats.find(chat => chat.id === picked) ?? chats[0];
  const history = useTelegramHistory(selected?.protected ? undefined : selected?.id);

  async function run(label: string, task: () => Promise<unknown>) {
    setAction(label);
    setError("");
    try { await task(); }
    catch (failure) { setError((failure as Error).message); }
    finally { setAction(""); }
  }

  const mutate = (endpoint: string, method: string, body?: unknown) => run(endpoint, async () => {
    await telegramRoomRequest(endpoint, method, body);
    await query.refetch();
  });

  return <main className="office-shell" data-view="offices">
    <City />
    <div className="office-scene">
      <div className={`office-content ${styles.scene}`}>
        <section className={styles.building} aria-label="Telegram room">
          <OfficeFloor sign={null}>
            <div className={styles.room}>
              <header className={styles.header}>
                <button className="office-icon" type="button" aria-label="Back to Building" title="Back to Building" onClick={onBack}><ArrowLeft size={18}/></button>
                <h1><Send size={20} aria-hidden="true"/> Telegram</h1>
                {(connected || snapshot?.status === "unavailable") && <button className="office-icon" type="button" aria-label="Refresh Telegram" title="Refresh Telegram"
                  disabled={query.isFetching || !!action} onClick={() => void run("refresh", room.refresh)}><RefreshCw size={17} className={query.isFetching || action === "refresh" ? "animate-spin" : undefined}/></button>}
              </header>
              {connected && <div className={styles.connection}>
                <span><LockKeyhole size={13} aria-hidden="true"/> {snapshot.account || "Telegram account"} · Read only</span>
                {snapshot.syncing && <span role="status">Syncing…</span>}
                <button className="office-btn" type="button" disabled={!!action} onClick={() => { setPicked(""); void mutate("/connection", "DELETE"); }}>Disconnect</button>
              </div>}
              {(error || query.isError) && <p className={styles.status} role="alert">{error || query.error?.message}</p>}
              {snapshot?.detail && <p className={styles.status} role="status">{snapshot.detail}</p>}
              {snapshot?.keychainAccessRequired && <div className={styles.actions}>
                <button className="office-btn primary" type="button" disabled={!!action || query.isFetching}
                  onClick={() => void mutate("/registration/authorize", "POST")}>Authorize Keychain access</button>
              </div>}
              {query.isPending && <p className={styles.status} role="status">Loading Telegram…</p>}
              {snapshot?.status === "connecting" && <p className={styles.status} role="status">Connecting to Telegram…</p>}
              {snapshot?.status === "setup" && <TelegramRegistration disabled={!!action}
                onSubmit={registration => mutate("/registration", "POST", registration)}/>}
              {(snapshot?.status === "disconnected" || snapshot?.status === "error") && <div className={styles.connect}>
                <p>Sign in to your Telegram account to read recent chats in Machiya.</p>
                {snapshot.status === "disconnected" ? <div className={styles.actions}>
                  <button className="office-btn primary" type="button" disabled={!!action} onClick={() => void mutate("/sign-in", "POST")}>Connect Telegram</button>
                  <button className="office-btn" type="button" disabled={!!action} onClick={() => void mutate("/registration", "DELETE")}>Remove app credentials</button>
                </div>
                  : <button className="office-btn" type="button" disabled={!!action} onClick={() => void mutate("/connection", "DELETE")}>Reset connection</button>}
              </div>}
              {snapshot?.status === "sign-in" && snapshot.step && snapshot.challenge && <TelegramLogin key={snapshot.challenge} step={snapshot.step} disabled={!!action}
                onSubmit={value => mutate("/sign-in/answer", "POST", { challenge: snapshot.challenge, value })} onCancel={() => void mutate("/connection", "DELETE")}/>}
              {connected && !selected && !snapshot.syncing && <p className={styles.status}>No recent conversations.</p>}
              {selected && <div className={styles.content}>
                <label className={styles.picker}>Conversation<select value={selected.id} onChange={event => setPicked(event.target.value)}>
                  {chats.map(chat => <option key={chat.id} value={chat.id}>{chat.title}{chat.unread ? ` (${chat.unread} unread)` : ""}</option>)}
                </select></label>
                {selected.protected ? <p className={styles.status}>This chat restricts content previews.</p> : <>
                  {history.isPending && <p className={styles.status} role="status">Loading messages…</p>}
                  {history.isError && <p className={styles.status} role="alert">{history.error.message}</p>}
                  {history.data?.messages.length === 0 && <p className={styles.status}>No recent messages available.</p>}
                  {history.data?.messages.length ? <ol className={styles.messages}>{history.data.messages.map(message => <li key={message.id}>
                    <article><header><strong>{message.outgoing ? "You" : message.author || selected.title}</strong>
                      <time dateTime={message.at}>{new Date(message.at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}</time></header>
                      {message.text && <p><RoomFormattedText text={message.text} formatting={message.formatting}/></p>}
                      {message.audio && <RoomAudioButton source="telegram" audio={message.audio}/>}
                    </article>
                  </li>)}</ol> : null}
                </>}
              </div>}
            </div>
          </OfficeFloor>
        </section>
      </div>
    </div>
  </main>;
}

function TelegramRegistration({ disabled, onSubmit }: {
  disabled: boolean; onSubmit: (registration: { apiId: string; apiHash: string }) => Promise<void>;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const apiId = String(fields.get("apiId") ?? "").trim();
    const apiHash = String(fields.get("apiHash") ?? "").trim();
    form.reset();
    void onSubmit({ apiId, apiHash });
  }
  return <form className={styles.connect} onSubmit={submit} autoComplete="off">
    <p>Use your own application from <a href="https://my.telegram.org/apps" target="_blank" rel="noopener noreferrer">Telegram API development tools</a>.
      Your credentials are saved in macOS Keychain.</p>
    <label>API ID<input name="apiId" inputMode="numeric" pattern="[1-9][0-9]{0,9}" maxLength={10} required disabled={disabled}/></label>
    <label>API hash<input name="apiHash" type="password" autoComplete="off" spellCheck={false}
      pattern="[A-Fa-f0-9]{32}" maxLength={32} required disabled={disabled}/></label>
    <div className={styles.actions}>
      <button className="office-btn primary" type="submit" disabled={disabled}>Save app credentials</button>
    </div>
  </form>;
}

const signIn: Record<TelegramSignInStep, { label: string; type: string; autocomplete: string }> = {
  phone: { label: "Phone number, with country code", type: "tel", autocomplete: "tel" },
  code: { label: "Code from Telegram", type: "text", autocomplete: "one-time-code" },
  password: { label: "Telegram two-step verification password", type: "password", autocomplete: "current-password" },
  email: { label: "Email requested by Telegram", type: "email", autocomplete: "email" },
  "email-code": { label: "Code from your email", type: "text", autocomplete: "one-time-code" }
};

function TelegramLogin({ step, disabled, onSubmit, onCancel }: { step: TelegramSignInStep; disabled: boolean; onSubmit: (value: string) => Promise<void>; onCancel: () => void }) {
  const [value, setValue] = useState("");
  const field = signIn[step];
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !value) return;
    setValue("");
    void onSubmit(value);
  }
  return <form className={styles.connect} onSubmit={submit}>
    <label>{field.label}<input required maxLength={512} value={value} type={field.type} autoComplete={field.autocomplete} disabled={disabled}
      onChange={event => setValue(event.target.value)}/></label>
    <div className={styles.actions}>
      <button className="office-btn primary" type="submit" disabled={disabled || !value}>Continue</button>
      <button className="office-btn" type="button" disabled={disabled} onClick={onCancel}>Cancel</button>
    </div>
  </form>;
}
