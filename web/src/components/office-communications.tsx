"use client";

import { useInfiniteQuery, useMutation } from "@tanstack/react-query";
import {
  AppWindow, Archive, ArrowDown, ArrowLeft, ArrowRight, ChartNoAxesColumn, ChevronDown, Crown, Workflow, MapPin, Footprints, Hash, LockKeyhole,
  Mail, MessageCircleQuestion, MessagesSquare, MoreHorizontal, Plus, Search, SendHorizontal, SquarePen, UserRound, UsersRound, X
} from "lucide-react";
import { useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { activitySourceLabel, conversationKey, isCurrent, sourceNames, stateNames, type ActivityItem } from "@/lib/activity";
import { office, type Channel, type Company, type OfficePost, type ThreadSummary } from "@/lib/office";
import { updateDraft, useDraft } from "./chat-composer";
import { useReadingPosition } from "./reading-position";
import { ConversationCache } from "./office-cache";
import { ActivityConversation } from "./activity-shell";
import { AgentCharacter, useAgentAppearances } from "./agent-character";
import styles from "./office-communications.module.css";

type Directory = { company: Company; names: Map<string, string> };
type History = { posts: OfficePost[]; before?: number };
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const date = (at: number) => new Date(at).toLocaleDateString([], { weekday: "short", month: "long", day: "numeric", year: "numeric" });

export function channelName(company: Company, id: string) {
  return id === "*" ? "Everyone" : company.departments.find(d => d.id === id)?.name ?? "Former department";
}

function channelKey({ from, to, definitionId, recipientId }: Channel) {
  if (to === "*") return "*";
  const endpoints = recipientId ? [JSON.stringify([from, definitionId]), JSON.stringify([to, recipientId])] : [from, to];
  return JSON.stringify(endpoints.sort());
}

function memberName(names: Directory["names"], id?: string) {
  return names.get(id ?? "") ?? "Former member";
}

function participants(names: Directory["names"], channel: Channel) {
  return [
    { name: memberName(names, channel.definitionId), id: channel.definitionId ?? channel.from },
    { name: memberName(names, channel.recipientId), id: channel.recipientId ?? channel.to }
  ].sort((a, b) => a.name.localeCompare(b.name));
}

export function channelLabel({ company, names }: Directory, channel: Channel) {
  const { from, to, recipientId } = channel;
  if (recipientId) return participants(names, channel).map(member => member.name).join(" ↔ ");
  if (to === "*" || from === to) return channelName(company, to);
  return [channelName(company, from), channelName(company, to)].sort().join(" ↔ ");
}

function channelIcon(channel: Channel) {
  if (channel.recipientId) return LockKeyhole;
  return isShared(channel) ? UsersRound : Hash;
}

export function ChannelName({ directory, post }: { directory: Directory; post: Channel }) {
  const Icon = channelIcon(post);
  return <span className="office-channel-name"><Icon size={15} aria-hidden="true" />{channelLabel(directory, post)}</span>;
}

function isShared(channel: Channel) {
  return channel.from !== channel.to && channel.to !== "*";
}

function departmentExists(company: Company, id: string) {
  return company.departments.some(d => d.id === id);
}

function archivedChannel(company: Company, channel: Channel) {
  return channel.to !== "*" && (!departmentExists(company, channel.from) || !departmentExists(company, channel.to));
}

function channelDescription({ company }: Directory, channel: Channel) {
  if (channel.recipientId) {
    const offices = [...new Set([channelName(company, channel.from), channelName(company, channel.to)])].sort();
    return "Private conversation · " + offices.join(" & ");
  }
  if (archivedChannel(company, channel)) return "Archived channel";
  if (channel.to === "*") return "Company-wide channel";
  return isShared(channel) ? "Shared channel" : "Department channel";
}

const avatarColors = [
  ["#e6dbfd", "#482287"], ["#f9dbe7", "#88254e"], ["#cbeced", "#145967"],
  ["#f9e3ca", "#763d16"], ["#d9e3ff", "#294c96"], ["#dcebd0", "#34601d"]
];

function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0] ?? "").join("").toLocaleUpperCase();
}

export function identityColors(identity: string) {
  let hash = 0;
  for (const character of identity) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
  return avatarColors[hash % avatarColors.length];
}

function Avatar({ name, identity, appearance, operator }: { name: string; identity: string; appearance?: string; operator?: boolean }) {
  const [background, foreground] = identityColors(identity);
  const colors = { "--avatar-bg": background, "--avatar-fg": foreground } as CSSProperties;
  return <span aria-hidden="true" className={styles.avatar} style={operator ? undefined : colors}>
    {operator ? <UserRound size={18} /> : appearance
      ? <AgentCharacter appearance={appearance} state="idle" size={36} pose="standing" /> : initials(name)}
  </span>;
}

function sameAuthor(previous: OfficePost, post: OfficePost) {
  return previous.from === post.from && previous.to === post.to && previous.lead === post.lead &&
    (previous.definitionId ?? previous.agentId) === (post.definitionId ?? post.agentId) && previous.author === post.author;
}

function replayIcon(company: Company, post: OfficePost) {
  if (archivedChannel(company, post) || !departmentExists(company, post.from)) return;
  if (!post.agentId) return isShared(post) ? Mail : undefined;
  if (!post.recipientId) return isShared(post) ? Mail : MoreHorizontal;
  const hasMember = (team: string, id?: string) => company.departments.find(d => d.id === team)?.members.some(m => m.definitionId === id);
  if (hasMember(post.from, post.definitionId) && hasMember(post.to, post.recipientId)) {
    return post.from === post.to ? Footprints : SendHorizontal;
  }
}

function Message({ post, grouped, directory, appearance, onReplay }: {
  post: OfficePost; grouped: boolean; directory: Directory; appearance?: string; onReplay: (post: OfficePost) => void;
}) {
  const { company, names } = directory;
  const Replay = replayIcon(company, post);
  const author = post.agentId ? post.author : "You";
  const sent = new Date(post.createdAt);
  const time = <time dateTime={sent.toISOString()} title={sent.toLocaleString()}>{clock(post.createdAt)}</time>;
  return <article className={styles.message} data-grouped={grouped} aria-label={grouped ? author : undefined}>
    <div className={styles.messageSide}>{grouped ? time : <Avatar name={author} operator={!post.agentId}
      identity={post.definitionId ?? post.agentId ?? author} appearance={appearance} />}</div>
    <div>
      {!grouped && <div className={styles.messageMeta}>
        <strong>{author}</strong>
        {post.lead && <span className={styles.lead}><Crown size={11} aria-hidden="true" />Lead</span>}
        <span className={styles.messageOffice}>{channelName(company, post.from)}</span>
        {post.recipientId && <span className={styles.messageOffice}>
          <ArrowRight size={12} aria-hidden="true" />{memberName(names, post.recipientId)}
          {post.recipientLead && <Crown size={11} aria-label="Lead" />}
        </span>}
        {time}
      </div>}
      <p>{post.text}</p>
    </div>
    {Replay && <button type="button" className={styles.replay} title="Replay on the office floor" aria-label="Replay on the office floor"
      onClick={() => onReplay(post)}><Replay size={16} aria-hidden="true" /></button>}
  </article>;
}

function Feed({ directory, channel, onReplay, onSent, onPostingFrom }: {
  directory: Directory; channel: Channel; onReplay: (post: OfficePost) => void;
  onSent: () => void; onPostingFrom: (from: string) => void;
}) {
  const { company } = directory;
  const { from, to, definitionId, recipientId } = channel;
  const key = "channel:" + JSON.stringify([company.id, channelKey(channel)]);
  const { text, sending } = useDraft(key);
  const reading = useReadingPosition(key);
  const [following, setFollowing] = useState(!reading.restoring);
  const conversation = useRef<HTMLDivElement>(null);
  const position = useRef({ follow: !reading.restoring, first: 0, height: 0 });
  const appearances = useAgentAppearances().data;
  const params = new URLSearchParams({ id: company.id, from, to });
  if (recipientId && definitionId) {
    params.set("definitionId", definitionId);
    params.set("recipientId", recipientId);
  }
  const history = useInfiniteQuery({
    queryKey: ["office", "thread", company.id, channelKey(channel)],
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => office<History>("/history?" + params + (pageParam ? "&before=" + pageParam : "")),
    getNextPageParam: page => page.before,
    refetchInterval: 2500,
    gcTime: 60000
  });
  const posts = history.data?.pages.slice().reverse().flatMap(page => page.posts) ?? [];
  const first = posts[0]?.id;
  const last = posts.at(-1)?.id;
  useLayoutEffect(() => {
    const node = conversation.current;
    if (!node || !first) return;
    const pos = position.current;
    if (!pos.first) reading.restore(node);
    if (pos.first && first < pos.first) node.scrollTop += node.scrollHeight - pos.height;
    else if (pos.follow) node.scrollTop = node.scrollHeight;
    pos.first = first;
    pos.height = node.scrollHeight;
  }, [first, last]);

  function followLatest() {
    const node = conversation.current;
    if (node) node.scrollTop = node.scrollHeight;
    position.current.follow = true;
    setFollowing(true);
  }

  const send = useMutation({
    mutationFn: (message: string) => office("/post", { id: company.id, from, to, text: message }),
    onMutate: message => updateDraft(key, { text: message, sending: true }),
    onError: (_error, message) => updateDraft(key, { text: message, sending: false }),
    onSuccess: () => {
      updateDraft(key, { text: "", sending: false });
      followLatest();
      onSent();
      void history.refetch();
    }
  });
  const archived = archivedChannel(company, channel);
  const label = channelLabel(directory, channel);
  const Icon = channelIcon(channel);
  const postingOffices = to === "*" ? company.departments : company.departments.filter(d => d.id === from || d.id === to);
  return <>
    <div className={styles.messageArea}>
      <div className={styles.history} role="region" tabIndex={0} ref={conversation} aria-label="Message history" onScroll={event => {
        const node = event.currentTarget;
        const follow = node.scrollHeight - node.clientHeight - node.scrollTop < 50;
        reading.save(node, follow);
        position.current.follow = follow;
        setFollowing(follow);
      }}>
        {history.hasNextPage && <button type="button" className={styles.loadEarlier} disabled={history.isFetching} onClick={() => {
          position.current.height = conversation.current?.scrollHeight ?? 0;
          void history.fetchNextPage();
        }}>{history.isFetchingNextPage ? "Loading earlier messages…" : "Load earlier messages"}</button>}
        {history.error && <div className={styles.historyError}>
          <p role="alert">{history.error.message}</p>
          <button type="button" onClick={() => void history.refetch()}>Retry</button>
        </div>}
        {history.isPending && <p className={styles.loading} role="status">Loading messages…</p>}
        {!posts.length && !history.isPending && !history.error && <div className={styles.emptyHistory}>
          <span className={styles.emptyIcon}><Icon size={27} aria-hidden="true" /></span>
          <strong>{label}</strong>
          <p>{recipientId ? "There are no messages in this private conversation yet." : archived
            ? "There are no messages in this archived channel." : "This is the beginning of the conversation."}</p>
        </div>}
        {posts.map((post, index) => {
          const previous = posts[index - 1];
          const day = date(post.createdAt);
          const newDay = !previous || day !== date(previous.createdAt);
          const grouped = !newDay && sameAuthor(previous, post) && post.createdAt - previous.createdAt < 5 * 60 * 1000;
          return <div key={post.id}>
            {newDay && <div className={styles.day}><span>{day}</span></div>}
            <Message post={post} grouped={grouped} directory={directory} appearance={appearances?.[post.definitionId ?? ""]} onReplay={onReplay} />
          </div>;
        })}
      </div>
      {posts.length > 0 && !following && <button className={styles.jump} type="button" onClick={() => {
        conversation.current?.focus({ preventScroll: true });
        followLatest();
      }}><ArrowDown size={14} aria-hidden="true" /> Jump to latest</button>}
    </div>
    {recipientId || archived ? <div className={styles.readOnly}>
      {recipientId ? <LockKeyhole size={15} aria-hidden="true" /> : <Archive size={16} aria-hidden="true" />}
      {recipientId ? "Message history is visible to the two members and you as operator." : "This channel is archived. Its history is still available."}
    </div> : <form className={styles.composer} onSubmit={event => {
      event.preventDefault();
      if (text.trim() && !sending) send.mutate(text);
    }}>
      <textarea aria-label={"Message " + label} rows={2} placeholder={"Message " + label + "…"} value={text}
        readOnly={sending} maxLength={2000} onChange={event => {
          updateDraft(key, { text: event.target.value, sending: false });
          if (send.error) send.reset();
        }} onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }} />
      {send.error && <p className={styles.sendError} role="alert">{send.error.message}</p>}
      <div className={styles.composerActions}>
        {postingOffices.length > 1 ? <label className={styles.postingFrom}>
          <span>Posting from</span>
          <span className={styles.postingSelect}>
            <select value={from} disabled={sending} onChange={event => onPostingFrom(event.target.value)}>
              {postingOffices.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
            <ChevronDown size={13} aria-hidden="true" />
          </span>
        </label> : <span className={styles.postingFrom}><UserRound size={14} aria-hidden="true" /> Posting as you</span>}
        <span className={styles.keyHint} aria-hidden="true">Shift + Enter for a new line</span>
        <button type="submit" className={styles.send} disabled={!text.trim() || sending}>
          <SendHorizontal size={16} aria-hidden="true" />{sending ? "Sending…" : "Send"}
        </button>
      </div>
    </form>}
  </>;
}

function ChannelGroup({ title, children }: { title: string; children: ReactNode }) {
  return <section className={styles.channelGroup} aria-label={title}>
    <h3>{title}</h3>
    {children}
  </section>;
}

function SharedChannelForm({ company, startFrom, onOpen, onCancel }: {
  company: Company; startFrom: string; onOpen: (channel: Channel) => void; onCancel: () => void;
}) {
  const [from, setFrom] = useState(startFrom);
  const [to, setTo] = useState(company.departments.find(d => d.id !== startFrom)?.id ?? "");
  return <form className={styles.sharedForm} onSubmit={event => {
    event.preventDefault();
    if (from && to && from !== to) onOpen({ from, to });
  }}>
    <label>From<select value={from} onChange={event => {
      const next = event.target.value;
      if (next === to) setTo(from);
      setFrom(next);
    }}>{company.departments.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
    <label>Share with<select value={to} onChange={event => setTo(event.target.value)}>
      {company.departments.filter(d => d.id !== from).map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
    </select></label>
    <div><button type="button" onClick={onCancel}>Cancel</button><button type="submit">Open channel</button></div>
  </form>;
}

type CompanyChannels = Directory & {
  threads: ThreadSummary[];
  onSent: () => void; onReplay: (post: OfficePost) => void;
};

function activityName(item: ActivityItem) {
  return item.name || sourceNames[item.source];
}

export function OfficeConversations({ workspace, companyChannels, initialChannel, initialItem, items,
  onClose, onRun, locate, onUsage, inline, detached, onPopOut, onSelect, onNewChat, workspacePicker }: {
  workspace: string;
  companyChannels?: CompanyChannels;
  initialChannel?: Channel;
  initialItem?: ActivityItem;
  items: ActivityItem[];
  onClose?: () => void;
  onRun?: (runId: string, agentId: string) => void;
  locate?: (item: ActivityItem) => (() => void) | undefined;
  onUsage?: (item: ActivityItem) => void;
  inline?: boolean;
  detached?: boolean;
  onPopOut?: (item: ActivityItem) => void;
  onSelect?: (target: { conversationKey?: string; channel?: Channel }) => void;
  onNewChat?: () => void;
  workspacePicker?: ReactNode;
}) {
  const [channel, select] = useState(initialChannel);
  const [selectedItem, selectItem] = useState(initialItem);
  const [filter, setFilter] = useState("");
  const [browsing, setBrowsing] = useState(!initialChannel && !initialItem);
  const dialog = useRef<HTMLDialogElement>(null);
  const navigation = useRef<HTMLElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const workspaceTitle = useRef<HTMLHeadingElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const appearances = useAgentAppearances().data;
  const selectedId = selectedItem && conversationKey(selectedItem);
  const current = items.find(item => conversationKey(item) === selectedId) ?? selectedItem;
  const showInOffice = current && !current.withdrawnAt && locate?.(current);
  const company = companyChannels?.company;
  const activeChannel = current ? undefined
    : channel?.to === "*" && company && !departmentExists(company, channel.from)
      ? { from: company.departments[0].id, to: "*" } : channel;
  const selectedKey = selectedId ?? (activeChannel && channelKey(activeChannel));
  const keyword = filter.trim().toLocaleLowerCase();
  const visible = useMemo(() => {
    const sessions = new Map(items.map(item => [conversationKey(item), item]));
    if (current) sessions.set(conversationKey(current), current);
    return [...sessions.values()].filter(item => {
      const description = [activityName(item), item.model, item.project, activitySourceLabel(item), item.withdrawnAt ? "Dismissed" : stateNames[item.state]].join(" ").toLocaleLowerCase();
      return keyword.split(/\s+/).every(word => description.includes(word));
    }).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  }, [items, current, keyword]);
  const active = visible.filter(item => isCurrent(item.state));
  const recent = visible.filter(item => !isCurrent(item.state));

  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node) return;
    node.showModal();
    return () => node.close();
  }, []);
  useLayoutEffect(() => {
    navigation.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selectedKey, browsing, filter]);
  useLayoutEffect(() => {
    (browsing ? workspaceTitle : title).current?.focus({ preventScroll: true });
  }, [browsing]);

  function closeDialog() {
    dialog.current?.close();
    onClose?.();
  }

  function sessionRow(item: ActivityItem) {
    const id = conversationKey(item);
    const name = activityName(item);
    const source = activitySourceLabel(item);
    const context = item.model ? [item.model, item.codexProfile].filter(Boolean).join(" · ") : source;
    return <button type="button" className={`${styles.channelLink} ${styles.sessionLink}`} key={id}
      aria-current={id === selectedId ? "true" : undefined} onClick={() => {
        selectItem(item);
        onSelect?.({ conversationKey: id });
        setBrowsing(false);
      }}>
      <Avatar name={name} identity={item.definitionId ?? id} />
      <span className={styles.channelLinkText}>
        <span>{name}</span>
        <small title={[item.model, source, item.withdrawnAt ? "Dismissed" : stateNames[item.state], item.project].filter(Boolean).join(" · ")}>{context} · {item.withdrawnAt ? "Dismissed" : stateNames[item.state]}</small>
      </span>
      {item.questionPending ? <MessageCircleQuestion aria-label="Pending question" size={16}/> : isCurrent(item.state) && <span className={styles.sessionSignal} data-state={item.state} aria-hidden="true" />}
    </button>;
  }

  const channelTitle = activeChannel && companyChannels && channelLabel(companyChannels, activeChannel);
  const Icon = activeChannel ? channelIcon(activeChannel) : MessagesSquare;
  const display = {
    className: inline ? `${styles.dialog} ${styles.inline}` : styles.dialog,
    "data-office-conversations": "",
    "data-conversation-id": selectedId,
    "data-channel": activeChannel ? JSON.stringify(activeChannel) : undefined,
    "data-browsing": browsing,
    "aria-label": workspace + " conversations"
  };
  const contents = <>
    {!detached && <aside className={styles.sidebar}>
      <div className={styles.workspace}>
        <span className={styles.workspaceMark} aria-hidden="true">{initials(workspace)}</span>
        <h2 tabIndex={-1} ref={workspaceTitle} title={workspace}>{workspace}</h2>
        {onNewChat && <button type="button" className={styles.composeChat} aria-label="New chat" title="New chat" onClick={onNewChat}>
          <SquarePen size={17} aria-hidden="true" />
        </button>}
        {onClose && <button type="button" className={styles.mobileClose} aria-label="Close conversations" title="Close conversations" onClick={closeDialog}>
          <X size={20} aria-hidden="true" />
        </button>}
      </div>
      {workspacePicker}
      <div className={styles.search}>
        <Search size={16} aria-hidden="true" />
        <input ref={search} aria-label="Find a conversation" placeholder="Find a conversation…" value={filter}
          onChange={event => setFilter(event.target.value)} />
        {filter && <button type="button" aria-label="Clear search" onClick={() => { setFilter(""); search.current?.focus(); }}>
          <X size={15} aria-hidden="true" />
        </button>}
      </div>
      <nav className={styles.navigation} ref={navigation} aria-label="Conversations">
        {companyChannels && <ChannelNavigation directory={companyChannels} channel={channel} activeChannel={activeChannel}
          keyword={keyword} onOpen={target => {
            select(target);
            selectItem(undefined);
            onSelect?.({ channel: target });
            setBrowsing(false);
          }} onOpenShared={() => { setFilter(""); title.current?.focus({ preventScroll: true }); }}
          hasMatchingSessions={visible.length > 0} />}
        {companyChannels ? visible.length > 0 && <ChannelGroup title="Agent conversations">
          {[...active, ...recent].map(sessionRow)}
        </ChannelGroup> : <>
          {active.length > 0 && <ChannelGroup title="Active">{active.map(sessionRow)}</ChannelGroup>}
          {recent.length > 0 && <ChannelGroup title="Recent">{recent.map(sessionRow)}</ChannelGroup>}
          {!visible.length && <p className={styles.emptyGroup} role="status">
            {keyword ? "No conversations match your search" : "No agent conversations yet"}
          </p>}
        </>}
      </nav>
      {companyChannels && <div className={styles.operator}>
        <Avatar name="You" identity="operator" operator />
        <span><strong>You</strong><small>Operator</small></span>
      </div>}
    </aside>}
    <section className={styles.channel} aria-labelledby={titleId}>
      <header className={styles.channelHeader}>
        {!detached && <button type="button" className={styles.back} title="Browse conversations" aria-label="Browse conversations" onClick={() => setBrowsing(true)}>
          <ArrowLeft size={20} aria-hidden="true" />
        </button>}
        {current ? <Avatar name={activityName(current)} identity={current.definitionId ?? current.id}
          appearance={appearances?.[current.definitionId ?? ""]} />
          : <span className={styles.channelMark}><Icon size={22} aria-hidden="true" /></span>}
        <div className={styles.channelTitle}>
          <h2 id={titleId} ref={title} tabIndex={-1}>{current ? activityName(current) : channelTitle ?? "Conversations"}</h2>
          {current ? <p>{[current.model, activitySourceLabel(current), current.withdrawnAt ? "Dismissed" : stateNames[current.state], current.project].filter(Boolean).join(" · ")}</p>
            : activeChannel && companyChannels && <p>{channelDescription(companyChannels, activeChannel)}</p>}
          {current && onUsage && <ConversationCache threadId={current.id} open={() => onUsage(current)} />}
        </div>
        {current && onUsage && <button type="button" className={styles.close} aria-label="Thread usage"
          title="Thread usage" onClick={() => onUsage(current)}>
          <ChartNoAxesColumn size={17} aria-hidden="true" />
        </button>}
        {showInOffice && <button type="button" className={styles.close} aria-label="Show in office"
          title="Show in office" onClick={() => { closeDialog(); showInOffice(); }}>
          <MapPin size={17} aria-hidden="true" />
        </button>}
        {current?.runId && current.agentId && onRun && <button type="button" className={styles.close}
          aria-label="View run in Subagents" title="View run in Subagents"
          onClick={() => { closeDialog(); onRun(current.runId!, current.agentId!); }}>
          <Workflow size={17} aria-hidden="true" />
        </button>}
        {current && onPopOut && <button type="button" className={styles.close} aria-label="Open conversation in a new window"
          title="Open conversation in a new window" onClick={() => onPopOut(current)}>
          <AppWindow size={18} aria-hidden="true" />
        </button>}
        {onClose && <button type="button" className={styles.close} aria-label="Close conversations" title="Close conversations" onClick={closeDialog}>
          <X size={20} aria-hidden="true" />
        </button>}
      </header>
      {current ? <div className={styles.commonThread}>
        <ActivityConversation key={selectedId} item={current} />
      </div> : activeChannel && companyChannels ? <Feed key={selectedKey} channel={activeChannel} directory={companyChannels}
        onReplay={post => { dialog.current?.close(); companyChannels.onReplay(post); }} onSent={companyChannels.onSent}
        onPostingFrom={from => {
          const to = activeChannel.to === "*" || from === activeChannel.from ? activeChannel.to : activeChannel.from;
          const target = { from, to };
          select(target);
          onSelect?.({ channel: target });
        }} /> : <div className={styles.commonEmpty}>
        <span className={styles.emptyIcon}><MessagesSquare size={27} aria-hidden="true" /></span>
        <strong>{items.length ? "Choose a conversation" : "No conversations yet"}</strong>
        <p>{items.length ? "Select an agent conversation to read its messages and reply." : "Agent conversations will appear here as they start."}</p>
      </div>}
    </section>
  </>;
  return inline ? <div {...display} data-detached={detached}>{contents}</div>
    : <dialog ref={dialog} {...display} onCancel={event => { event.preventDefault(); closeDialog(); }}>{contents}</dialog>;
}

function ChannelNavigation({ directory, channel, activeChannel, keyword, onOpen, onOpenShared, hasMatchingSessions }: {
  directory: CompanyChannels; channel?: Channel; activeChannel?: Channel; keyword: string;
  onOpen: (target: Channel) => void; onOpenShared: () => void; hasMatchingSessions: boolean;
}) {
  const { company, names, threads } = directory;
  const [openingShared, setOpeningShared] = useState(false);
  const sharedButton = useRef<HTMLButtonElement>(null);
  const selectedKey = activeChannel && channelKey(activeChannel);
  const postingFrom = channel && departmentExists(company, channel.from) ? channel.from : company.departments[0].id;
  const publicThreads = threads.filter(p => !p.recipientId);
  const shared = publicThreads.filter(p => isShared(p) && !archivedChannel(company, p));
  const direct = threads.filter(p => p.recipientId);
  const archived = publicThreads.filter(p => archivedChannel(company, p));
  const sharedChannels = activeChannel && isShared(activeChannel) && !activeChannel.recipientId && !archivedChannel(company, activeChannel)
    && !shared.some(p => channelKey(p) === selectedKey) ? [activeChannel, ...shared] : shared;
  function matches(target: Channel) {
    const label = channelLabel(directory, target);
    const offices = target.recipientId ? [channelName(company, target.from), channelName(company, target.to)] : [];
    const words = [label, channelDescription(directory, target), ...offices].join(" ").toLocaleLowerCase();
    return keyword.split(/\s+/).every(term => words.includes(term.replace(/^#/, "")));
  }

  function row(target: Channel) {
    const key = channelKey(target);
    const Icon = channelIcon(target);
    return <button type="button" className={styles.channelLink} key={key} aria-current={key === selectedKey ? "true" : undefined}
      onClick={() => onOpen(target)}>
      {target.recipientId ? <span className={styles.pair} aria-hidden="true">
        {participants(names, target).map(({ name, id }, index) => <Avatar key={index} name={name} identity={id} />)}
      </span> : <Icon size={17} aria-hidden="true" />}
      <span className={styles.channelLinkText}>
        <span>{channelLabel(directory, target)}</span>
        {target.recipientId && <small>{[...new Set([channelName(company, target.from), channelName(company, target.to)])].sort().join(" · ")}</small>}
      </span>
    </button>;
  }

  const channels = [{ from: postingFrom, to: "*" }, ...company.departments.map(d => ({ from: d.id, to: d.id }))].filter(matches);
  const sharedMatches = sharedChannels.filter(matches);
  const directMatches = direct.filter(matches);
  const archivedMatches = archived.filter(matches);
  return <>
    {(channels.length > 0 || !keyword) && <ChannelGroup title="Channels">{channels.map(row)}</ChannelGroup>}
    {(sharedMatches.length > 0 || !keyword) && <ChannelGroup title="Shared channels">
      {company.departments.length > 1 && <button ref={sharedButton} type="button" className={styles.newShared} title="Open a shared channel"
        aria-label="Open a shared channel" aria-expanded={openingShared} onClick={() => setOpeningShared(!openingShared)}>
        {openingShared ? <X size={16} aria-hidden="true" /> : <Plus size={16} aria-hidden="true" />}
      </button>}
      {openingShared && <SharedChannelForm company={company} startFrom={postingFrom} onOpen={target => {
        setOpeningShared(false);
        onOpen(target);
        onOpenShared();
      }} onCancel={() => { setOpeningShared(false); sharedButton.current?.focus(); }} />}
      {sharedMatches.map(row)}
      {!sharedChannels.length && !openingShared && <p className={styles.emptyGroup}>No shared channels yet</p>}
    </ChannelGroup>}
    {(directMatches.length > 0 || !keyword) && <ChannelGroup title="Direct messages">
      {directMatches.map(row)}
      {!direct.length && <p className={styles.emptyGroup}>No direct messages yet</p>}
    </ChannelGroup>}
    {archivedMatches.length > 0 && <ChannelGroup title="Archived">{archivedMatches.map(row)}</ChannelGroup>}
    {keyword && !hasMatchingSessions && !channels.length && !sharedMatches.length && !directMatches.length && !archivedMatches.length &&
      <p className={styles.emptyGroup} role="status">No conversations match your search</p>}
  </>;
}
