import { ArrowDownRight, Eye, Mail, Settings } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import type { MailRoomState } from "@/lib/mail-room";
import { mailWidgetMaximumLimit } from "@/lib/mail-widget";
import styles from "./mail-room-preview.module.css";

const limits = Array.from({ length: mailWidgetMaximumLimit }, (_, index) => index + 1);

export function MailRoomPreview({ room, onOpen, onOpenMessage }: {
  room: MailRoomState; onOpen: () => void; onOpenMessage: (messageId: string, connectionId: string) => void;
}) {
  const [settings, setSettings] = useState(false);
  const settingsId = useId();
  const openButton = useRef<HTMLButtonElement>(null);
  const rows = useRef<HTMLOListElement>(null);
  const nextFocus = useRef<number | null>(null);
  const { query, widgetFeed: { messages, unreadCount } } = room;
  const connections = query.data?.connections.filter(connection => connection.enabled !== false) ?? [];

  useLayoutEffect(() => {
    if (nextFocus.current === null) return;
    const buttons = rows.current?.querySelectorAll<HTMLButtonElement>(`.${styles.markSeen}`);
    const target = buttons?.[Math.min(nextFocus.current, buttons.length - 1)] ?? openButton.current;
    target?.focus({ preventScroll: true });
    nextFocus.current = null;
  }, [messages]);

  function markSeen(event: MouseEvent<HTMLButtonElement>, id: string, index: number) {
    if (event.currentTarget === document.activeElement) nextFocus.current = index;
    room.markSeen([id]);
  }

  return <section className={styles.preview} aria-label="Mail preview">
    <header className={styles.heading}>
      <button ref={openButton} className={styles.open} type="button" onClick={onOpen} aria-label="Open Mail">
        <Mail size={17} aria-hidden="true"/>
        <strong>Mail</strong>
        {unreadCount > 0 && <span className={styles.unread} role="status">{unreadCount} unread</span>}
        <ArrowDownRight className={styles.arrow} size={15} aria-hidden="true"/>
      </button>
      <button className={styles.settingsButton} type="button" aria-label="Mail widget settings" title="Mail widget settings"
        aria-expanded={settings} aria-controls={settings ? settingsId : undefined} onClick={() => setSettings(value => !value)}>
        <Settings size={15} aria-hidden="true"/>
      </button>
    </header>
    {settings && <div id={settingsId} className={styles.settings}>
      <label>Maximum emails <select value={room.widgetLimit}
        onChange={event => room.setWidgetLimit(Number(event.target.value))}>
        {limits.map(limit => <option key={limit} value={limit}>{limit}</option>)}
      </select></label>
    </div>}
    {messages.length > 0 ? <ol ref={rows} className={styles.items}>{messages.map(({ message, connectionId }, index) => {
      const subject = message.subject || "No subject";
      const sender = message.sender || "Unknown sender";
      return <li key={message.id}>
        <button className={styles.summary} type="button" aria-label={`Open email: ${subject}, from ${sender}`}
          onClick={() => onOpenMessage(message.id, connectionId)}>
          <strong title={subject}>{subject}</strong>
          <span className={styles.sender} title={sender}>{sender}</span>
          {message.preview && <span className={styles.excerpt}>{message.preview}</span>}
        </button>
        <button className={styles.markSeen} type="button" aria-label={`Mark as seen: ${subject}, from ${sender}`}
          title="Mark as seen in Machiya" onClick={event => markSeen(event, message.id, index)}>
          <Eye size={16} aria-hidden="true"/>
        </button>
      </li>;
    })}</ol> : <p>{query.isPending ? "Loading Mail…" : connections.some(item => item.status === "ready")
      ? "No pending mail" : query.isError || connections.length ? "Mail unavailable" : "Connect an Inbox"}</p>}
  </section>;
}
