import { ArrowDownRight, ArrowLeft, Bell, CheckCheck } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import { InboxWidgetSeenButton, InboxWidgetSettingsButton, InboxWidgetSettingsPanel, type InboxWidgetSettings } from "./inbox-widget-controls";
import { City } from "./office-city";
import styles from "./notification-widget.module.css";

// Keep the messages, source labels and links out of the rendered tree, including
// the settings panel. Only the caller knows which pending item a button dismisses.
export function StreamerMessageWidget({ settings, count, onSeen, onSeenAll, onOpen }: {
  settings: InboxWidgetSettings; count: number; onSeen: (index: number) => void; onSeenAll: () => void; onOpen?: () => void;
}) {
  const controls = { ...settings, widget: "Notifications" as const };
  const shown = Math.min(count, settings.limit);
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const restoreFocus = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (restoreFocus.current === null) return;
    const buttons = list.current?.querySelectorAll("button");
    const next = buttons?.[Math.min(restoreFocus.current, shown - 1)] ?? heading.current;
    next?.focus({ preventScroll: true });
    restoreFocus.current = null;
  });
  const seenLabel = onOpen ? "Mark all loaded messages as seen in Machiya" : "Mark shown notifications as seen in Machiya";
  return <section className={styles.widget} aria-label="Notifications">
    <header className={styles.heading}>
      <h2 tabIndex={-1} ref={heading}><Bell size={16} aria-hidden="true"/>
        {onOpen ? <button type="button" onClick={onOpen} aria-label="Open messages">Messages <ArrowDownRight size={14} aria-hidden="true"/></button>
          : "Notifications"}
      </h2>
      {count > 0 && <span className={styles.count} role="status">{count} pending</span>}
      <div className={styles.actions}>
        <button type="button" disabled={!shown} aria-label={seenLabel} title={seenLabel} onClick={onSeenAll}>
          <CheckCheck size={16} aria-hidden="true"/>
        </button>
        <InboxWidgetSettingsButton settings={controls}/>
      </div>
    </header>
    <InboxWidgetSettingsPanel settings={controls}/>
    {shown ? <ol ref={list} className={styles.feed} tabIndex={0} aria-label="Pending notifications">
      {Array.from({ length: shown }, (_, index) => <li key={index} className={styles.messageBody}>
        <span>New notification</span>
        <InboxWidgetSeenButton label={`Mark notification ${index + 1} as seen in Machiya`} onClick={() => {
          if (list.current?.contains(document.activeElement)) restoreFocus.current = index;
          onSeen(index);
        }}/>
      </li>)}
    </ol> : <p className={styles.empty}>No pending notifications</p>}
  </section>;
}

export function StreamerMessageRoom({ pending, onBack }: { pending: boolean; onBack: () => void }) {
  return <main className={`office-shell ${styles.privateScene}`}>
    <City/>
    <section className={styles.privateRoom} aria-label="Messages">
      <Bell size={24} aria-hidden="true"/>
      <h1 aria-live="polite">{pending ? "New messages" : "No pending messages"}</h1>
      <p>Streamer mode hides message details.</p>
      <button className="office-btn" type="button" onClick={onBack}><ArrowLeft size={16}/>Back to Building</button>
    </section>
  </main>;
}
