import { getPreference, setPreference } from "../lib/machiya-storage";
import { ArrowUpRight, Bell, CheckCheck, Mail, MessagesSquare, Send } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MailRoomState } from "@/lib/mail-room";
import type { TeamsRoomState } from "@/lib/teams-room";
import type { TelegramRoomState } from "@/lib/telegram-room";
import { includesNotificationAccount, notificationFeed, notificationSettingsKey, notificationSourceLabels, notificationSources,
  readNotificationSettings, type AccountSource, type NotificationEntry, type NotificationSource } from "@/lib/notification-widget";
import { InboxWidgetSeenButton, InboxWidgetSettingsButton, InboxWidgetSettingsPanel, useInboxWidgetSettings } from "./inbox-widget-controls";
import { TeamsMessageContent } from "./teams-room";
import { RoomAudioButton } from "./room-message";
import { RoomFormattedText } from "./room-formatted-text";
import { StreamerMessageWidget } from "./streamer-messages";
import styles from "./notification-widget.module.css";

type Account = { id: string; label: string };
const sourceIcons = { telegram: Send, teams: MessagesSquare, mail: Mail };
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

function AccountPicker({ accounts, selection, onChange }: {
  accounts: Account[]; selection: string[] | null; onChange: (selection: string[] | null) => void;
}) {
  if (!accounts.length) return null;
  return <div className={styles.accounts}>
    <label><input type="checkbox" checked={selection === null}
      onChange={event => onChange(event.currentTarget.checked ? null : accounts.map(({ id }) => id))}/>All connected accounts</label>
    {selection !== null && accounts.map(account => <label key={account.id}>
      <input type="checkbox" checked={selection.includes(account.id)} onChange={event => onChange(event.currentTarget.checked
        ? [...selection, account.id] : selection.filter(id => id !== account.id))}/>{account.label}
    </label>)}
  </div>;
}

function NotificationContent({ entry }: { entry: NotificationEntry }) {
  if (entry.source === "mail") return entry.message.preview && <p className={styles.summary}>{entry.message.preview}</p>;
  if (entry.source === "teams") return <TeamsMessageContent message={entry.message}/>;
  const { text, formatting, audio } = entry.message;
  return <>
    {text && <p className={styles.text}><RoomFormattedText text={text} formatting={formatting}/></p>}
    {audio && <RoomAudioButton source="telegram" audio={audio}/>}
  </>;
}

export function NotificationWidget({ telegram, teams, mail, onOpen, onOpenMail, streamerMode }: {
  telegram: TelegramRoomState; teams: TeamsRoomState; mail: MailRoomState;
  onOpen: (source: NotificationSource) => void; onOpenMail: (id: string, connectionId: string) => void; streamerMode?: boolean;
}) {
  const controls = useInboxWidgetSettings("Notifications");
  const [settings, setSettings] = useState(() => {
    try { return readNotificationSettings(getPreference(localStorage, notificationSettingsKey)); }
    catch { return readNotificationSettings(null); }
  });
  const heading = useRef<HTMLHeadingElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const restoreFocus = useRef<number | null>(null);
  const pending = notificationFeed({ telegram: telegram.widgetPending, teams: teams.widgetEntries, mail: mail.widgetFeed.pending }, settings);
  const shown = pending.slice(0, controls.limit);

  useEffect(() => {
    if (streamerMode) return;
    try { setPreference(localStorage, notificationSettingsKey, JSON.stringify(settings)); }
    catch { /* The widget can use the preferences in memory. */ }
  }, [settings, streamerMode]);

  useLayoutEffect(() => {
    if (restoreFocus.current === null) return;
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>("[data-notification-seen] > button");
    const next = buttons?.[Math.min(restoreFocus.current, buttons.length - 1)] ?? heading.current;
    next?.focus({ preventScroll: true });
    restoreFocus.current = null;
  }, [shown]);

  function markSeen(entries: readonly NotificationEntry[]) {
    const telegramMessages = entries.flatMap(entry => entry.source === "telegram" ? [entry.message] : []);
    const teamsMessages = entries.flatMap(entry => entry.source === "teams" ? [entry.message] : []);
    const mailIds = entries.flatMap(entry => entry.source === "mail" ? [entry.message.id] : []);
    if (telegramMessages.length) telegram.markSeen(telegramMessages);
    if (teamsMessages.length) teams.markSeen(teamsMessages);
    if (mailIds.length) mail.markSeen(mailIds);
  }

  if (streamerMode) return <StreamerMessageWidget settings={controls} count={pending.length}
    onSeen={index => markSeen([shown[index]])} onSeenAll={() => markSeen(shown)}/>;

  const teamsConnections = teams.query.data?.connections ?? [];
  const mailConnections = mail.query.data?.connections.filter(connection => connection.enabled !== false) ?? [];
  const accounts = {
    teams: teamsConnections.map(connection => ({ id: connection.id, label: `${connection.accountLabel || connection.label} · ${connection.mode === "local" ? "Local" : "Microsoft"}` })),
    mail: mailConnections,
  };
  const activeTeams = teamsConnections.filter(connection => includesNotificationAccount(settings.accounts.teams, connection.id));
  const activeMail = mailConnections.filter(connection => includesNotificationAccount(settings.accounts.mail, connection.id));
  const telegramSnapshot = telegram.query.data;
  const statuses = {
    telegram: telegram.query.isError || telegramSnapshot?.status === "unavailable" || telegramSnapshot?.status === "error"
      ? "Unavailable" : telegram.query.isPending ? "Loading…" : telegramSnapshot?.status === "connecting" ? "Connecting…"
      : telegramSnapshot?.status !== "connected" ? "Not connected" : telegramSnapshot.unread?.status === "ready" ? undefined
      : telegramSnapshot.unread?.status === "partial" ? "Partial results" : telegramSnapshot.syncing ? "Syncing…" : "Unread unavailable",
    teams: teams.query.isError ? "Unavailable" : teams.query.isPending ? "Loading…" : !teamsConnections.length ? "Not connected"
      : !activeTeams.length ? "No accounts selected" : activeTeams.every(connection => connection.status === "ready") ? undefined
      : activeTeams.some(connection => connection.status === "ready" || connection.status === "partial") ? "Partial results" : "Unavailable",
    mail: mail.query.isError ? "Unavailable" : mail.query.isPending ? "Loading…" : !mailConnections.length ? "Not connected"
      : !activeMail.length ? "No accounts selected" : activeMail.every(connection => connection.status === "ready") ? undefined
      : activeMail.some(connection => connection.status === "ready") ? "Partial results" : "Unavailable",
  };
  const anyEnabled = notificationSources.some(source => settings.enabled[source]);

  return <section className={styles.widget} aria-label="Notifications">
    <header className={styles.heading}>
      <h2 ref={heading} tabIndex={-1}><Bell size={16} aria-hidden="true"/>Notifications</h2>
      {pending.length > 0 && <span className={styles.count} role="status">{pending.length} pending</span>}
      <div className={styles.actions}>
        <button type="button" aria-label="Mark shown notifications as seen in Machiya"
          title="Mark shown as seen in Machiya" disabled={!shown.length} onClick={() => markSeen(shown)}>
          <CheckCheck size={16} aria-hidden="true"/>
        </button>
        <InboxWidgetSettingsButton settings={controls}/>
      </div>
    </header>
    <InboxWidgetSettingsPanel settings={controls}>
      <div className={styles.settings}>
        {notificationSources.map(source => <fieldset key={source}>
          <legend>{notificationSourceLabels[source]}</legend>
          <label><input type="checkbox" checked={settings.enabled[source]}
            onChange={event => {
              const checked = event.currentTarget.checked;
              setSettings(current => ({ ...current, enabled: { ...current.enabled, [source]: checked } }));
            }}/>Show in notifications</label>
          {settings.enabled[source] && <>
            {statuses[source] && <p className={styles.sourceStatus} role="status">{statuses[source]}</p>}
            {source === "telegram"
              ? telegramSnapshot?.status === "connected" && <p>{telegramSnapshot.account || "Telegram account"}</p>
              : <AccountPicker accounts={accounts[source]} selection={settings.accounts[source]} onChange={selection =>
                setSettings(current => ({ ...current, accounts: { ...current.accounts, [source]: selection } }))}/>}
          </>}
          <button type="button" className={styles.sourceLink} onClick={() => onOpen(source)}>
            Open {notificationSourceLabels[source]} <ArrowUpRight size={13} aria-hidden="true"/>
          </button>
        </fieldset>)}
      </div>
    </InboxWidgetSettingsPanel>
    {shown.length ? <ol ref={list} className={styles.feed} tabIndex={0} aria-label="Pending notifications">
      {shown.map((entry, index) => {
        const label = notificationSourceLabels[entry.source];
        const Icon = sourceIcons[entry.source];
        const author = entry.source === "mail" ? entry.message.sender || "Unknown sender" : entry.message.author;
        const title = (entry.source === "teams" ? entry.message.conversation.name :
          entry.source === "telegram" ? entry.message.chatTitle : entry.message.subject || "No subject").trim() ||
          (entry.source === "mail" ? "No subject" : author);
        const showAuthor = author.trim() && title.trim().normalize() !== author.trim().normalize();
        const seenLabel = entry.source === "mail" ? title : author;
        const date = new Date(entry.at);
        const time = Number.isFinite(date.getTime()) ? shortDate.format(date) : "—";
        return <li key={`${entry.source}/${entry.message.id}`}>
          <article>
            <header className={styles.messageHeader}>
              <div className={styles.messageHeading}>
                <span className={styles.source} data-source={entry.source} role="img" aria-label={label} title={label}>
                  <Icon size={13} aria-hidden="true"/>
                </span>
                <strong className={styles.messageTitle} title={title}>
                  {entry.source === "mail" ? <button type="button" className={styles.mailSubject}
                    onClick={() => onOpenMail(entry.message.id, entry.connectionId)}>
                    <bdi>{title}</bdi>
                  </button> : <bdi>{title}</bdi>}
                </strong>
                <time dateTime={entry.at} title={date.toLocaleString()}>{time}</time>
              </div>
              {showAuthor && <span className={styles.messageAuthor} title={author}><bdi>{author}</bdi></span>}
            </header>
            <div className={styles.messageBody}>
              <div className={styles.messageContent}><NotificationContent entry={entry}/></div>
              <span data-notification-seen="">
                <InboxWidgetSeenButton label={`Mark ${label} notification as seen: ${seenLabel}`} onClick={() => {
                  if (list.current?.contains(document.activeElement)) restoreFocus.current = index;
                  markSeen([entry]);
                }}/>
              </span>
            </div>
          </article>
        </li>;
      })}
    </ol> : <p className={styles.empty}>{anyEnabled ? "No pending notifications" : "All sources are off"}</p>}
  </section>;
}
