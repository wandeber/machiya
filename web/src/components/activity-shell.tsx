"use client";

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity, ArrowDown, Box, Check, ChevronDown, ChevronRight, CircleDashed, CirclePause, CircleStop,
  CircleX, Clock3, Copy, Folder, History, Layers3, LayoutGrid, MessageSquareText, Pi, SquarePen, Radio, Search, SquareTerminal, Terminal, X
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  activityMessagesPath, activitySourceLabel, activityTree, conversationKey, elapsed, isCurrent, sourceNames, stateNames, type ActivityBranch, type ActivityItem,
  type ActivityPage, type ActivitySnapshot, type ActivitySource, type ActivityState
} from "@/lib/activity";
import { controlApiBase, fetchAgentMessages, fetchAgentQuestions, useNativeQuestions } from "@/lib/api";
import { useReadingPosition } from "./reading-position";
import { NewChat, ReplyBox } from "./conversation";
import { buildTranscript } from "@/lib/chat-transcript";
import type { PermissionRequest } from "@/lib/types";
import { QuestionCards } from "./user-questions";
import { Transcript } from "./chat-transcript";
import { useConsoleSelection } from "./console-selection";
import { AgentCharacter, useAgentAppearances } from "./agent-character";
import { ActivityBot } from "./activity-bot";
import { activityDismissAction } from "@/lib/activity-presence";

const sourceIcons = { codex: Terminal, "codex-cli": SquareTerminal, pi: Pi, openchamber: Box, control: Layers3 };
const stateIcons = { working: Activity, waiting: CirclePause, quota: Clock3, queued: Clock3, completed: Check, failed: CircleX, stopped: CircleStop, paused: CirclePause, unknown: CircleDashed };
const sources = Object.keys(sourceNames) as ActivitySource[];

async function readActivity<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(`${controlApiBase()}/api/control/activity${path}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), cache: "no-store"
  });
  if (!response.ok) throw new Error("Cannot read local activity.");
  return response.json();
}

async function dismissActivityFromOffice(conversationId: string): Promise<void> {
  const response = await fetch(`${controlApiBase()}/api/control/activity/presence`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "dismiss", conversation_id: conversationId })
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(body.error || "Cannot dismiss this conversation from the office.");
  }
}

export function useActivitySnapshot(all: boolean, enabled = true) {
  return useQuery({
    queryKey: ["activity", all], enabled,
    queryFn: ({ signal }) => readActivity<ActivitySnapshot>(all ? "?history=all" : "", signal),
    refetchInterval: all ? 6000 : 2500, refetchOnWindowFocus: "always", staleTime: 0, retry: false, networkMode: "always"
  });
}

export function ActivityShell({ onOpenConversation, onOpenChat }: {
  onOpenConversation: () => void;
  onOpenChat?: (item: ActivityItem) => void;
}) {
  const { setConnection, registerRefresh, selectRun, setSelectedAgentId } = useConsoleSelection();
  const appearances = useAgentAppearances().data;
  const [all, setAll] = useState(false);
  const [source, setSource] = useState<ActivitySource | null>(null);
  const [search, setSearch] = useState("");
  const [state, setState] = useState<ActivityState>();
  const [focus, setFocus] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [creating, create] = useState(false);
  const [limit, setLimit] = useState(30);
  const { data, isError, refetch } = useActivitySnapshot(all);
  useEffect(() => registerRefresh(() => { void refetch(); }), [registerRefresh, refetch]);
  useEffect(() => setConnection(isError ? "offline" : data ? "live" : "connecting"), [isError, data, setConnection]);
  useEffect(() => setLimit(30), [all, source, search, state]);
  const items = data?.items ?? [];
  const roots = useMemo(() => activityTree(items, source, search, focus ? undefined : state, all), [items, source, search, state, focus, all]);
  const active = roots.filter(root => root.active);
  const history = roots.filter(root => !root.active);
  function showThread(key: string) {
    const item = items.find(value => value.id === key || conversationKey(value) === key);
    if (item && onOpenChat) onOpenChat(item);
    else setSelected(key);
  }
  const focused = selected && items.find(item => item.id === selected || conversationKey(item) === selected);
  const now = data?.observedAt ?? Date.now();
  const filters = !!(search || source || state);
  const reset = () => { setSource(null); setSearch(""); setState(undefined); };
  const working = items.filter(item => item.state === "working").length;
  const waiting = items.filter(item => item.state === "waiting").length;

  return <main className="activity-shell" data-offline={isError}>
    <div className="activity-content">
      <header className="activity-heading">
        <div>
          <h1>Activity</h1>
          {data && <div className="activity-summary">
            <span data-state="working"><i />{working} working</span>
            <span data-state="waiting"><i />{waiting} waiting</span>
            <span>{items.length.toLocaleString("en")} sessions</span>
          </div>}
        </div>
        <div className="activity-tools">
          <button type="button" className="activity-create" title="New chat" aria-label="New chat" onClick={() => create(true)}>
            <SquarePen size={16}/><span>New chat</span>
          </button>
          <label className="activity-search"><Search size={16} />
            <input type="search" aria-label="Search sessions" placeholder="Name, project, profile or ID" value={search} onChange={event => setSearch(event.target.value)} />
          </label>
          <select aria-label="Time range" value={all ? "all" : "week"} onChange={event => setAll(event.target.value === "all")}>
            <option value="week">Last 7 days</option><option value="all">All history</option>
          </select>
        </div>
      </header>
      {isError && <div role="alert" className="activity-warning">
        {data ? "Connection lost. Showing the last known states." : "Activity unavailable. Open the console on localhost."}
        <button type="button" onClick={() => void refetch()}>Retry</button>
      </div>}
      {!data && !isError && <p role="status" className="activity-empty">Checking local sessions…</p>}
      {data && <>
        <div className="activity-sources" role="group" aria-label="Filter by source">
          {sources.map(key => {
            const own = items.filter(item => item.source === key);
            if (key === "control" && !own.length) return null;
            const Icon = sourceIcons[key];
            const count = own.filter(item => item.state === "working").length;
            const signal = data.sources[key];
            const status = signal === "unavailable" ? (own.length ? "Managed only" : "Index unavailable")
              : signal === "connected" ? "Connected" : key === "openchamber" ? "Local history" : "Local";
            return <button type="button" key={key} data-source={key} aria-pressed={source === key}
              onClick={() => setSource(key === source ? null : key)}>
              <span className="source-icon"><Icon size={20} strokeWidth={2.2} /></span>
              <span className="source-name">{sourceNames[key]}<small data-signal={signal}>{status}</small></span>
              <span className="source-count" data-busy={count > 0}><b>{count}</b> working</span>
            </button>;
          })}
        </div>
        <div className="activity-controls">
          {!focus && <div className="activity-status-filters" role="group" aria-label="Filter by status">
            {([undefined, "working", "waiting", "queued", "completed", "failed", "stopped", "paused", "unknown"] as const).map(value =>
              <button type="button" key={value || "all"} aria-pressed={state === value} onClick={() => setState(value)}>
                {value ? stateNames[value] : "All states"}
              </button>)}
          </div>}
          {filters && <button type="button" className="activity-reset" onClick={reset}><X size={14} />Clear filters</button>}
          <button type="button" className="activity-focus" aria-pressed={focus} onClick={() => { setFocus(!focus); setState(undefined); }}>
            <LayoutGrid size={14} />Focus mode
          </button>
        </div>
        {roots.length === 0 ? <div className="activity-empty">
          <CircleDashed size={27} />{filters ? "No matching sessions." : "No sessions in this period."}
          {!all && <button type="button" onClick={() => setAll(true)}>Show all history</button>}
        </div> : <div className="activity-columns" data-focus={focus}>
          <section aria-label="In progress">
            <div className="activity-section-heading"><Radio size={17} /><h2>In progress</h2>
              <span>{active.reduce((count, node) => count + node.active, 0)}</span>
            </div>
            {active.length === 0 && <div className="activity-empty">
              <ActivityBot source={source ?? "codex"} state="stopped" />
              {filters ? "No matching work in progress." : "All quiet. New work will appear here."}
            </div>}
            <div className="activity-teams">
              {active.map(root => <Team appearances={appearances} key={root.item.id} branch={root} now={now} onOpen={showThread} focus={focus} />)}
            </div>
          </section>
          {!focus && <section aria-label="Recent activity" className="activity-history">
            <div className="activity-section-heading"><History size={16} /><h2>Recent activity</h2>
              <span>{history.reduce((count, node) => count + node.count, 0)}</span>
            </div>
            <div className="history-list">
              {history.length === 0 && <p className="activity-empty">No other sessions.</p>}
              {history.slice(0, limit).map(root => <Team appearances={appearances} key={root.item.id} branch={root} now={now} onOpen={showThread} compact />)}
              {history.length > limit && <button type="button" className="activity-more" onClick={() => setLimit(limit + 30)}>Show more</button>}
            </div>
          </section>}
        </div>}
      </>}
      {creating && <NewChat close={() => create(false)} onStarted={result => {
        reset(); setFocus(false); setSelected(result.id); create(false);
      }}/>}
      {focused && <ActivityDetail key={focused.agentId ?? focused.id} item={focused} onClose={() => setSelected(undefined)}
        onRun={() => {
          if (focused.runId && focused.agentId) {
            selectRun(focused.runId);
            setSelectedAgentId(focused.agentId);
            onOpenConversation();
          }
        }} />}
    </div>
  </main>;
}

interface TeamProps {
  branch: ActivityBranch;
  appearances?: Record<string, string>;
  now: number;
  onOpen: (id: string) => void;
  compact?: boolean;
  focus?: boolean;
}

export function Team({ branch, now, onOpen, compact, focus, appearances }: TeamProps) {
  const project = branch.item.project;
  return <article className="activity-team">
    {!compact && <header><Folder size={14} />{project || sourceNames[branch.item.source]}
      <time dateTime={new Date(branch.latest).toISOString()}>{elapsed(branch.latest, now)}</time>
    </header>}
    <ul><Branch appearances={appearances} branch={branch} onOpen={onOpen} now={now} compact={compact} focus={focus} /></ul>
  </article>;
}

function Branch({ branch, now, onOpen, compact, focus, appearances }: TeamProps) {
  const { item, children } = branch;
  const [expanded, setExpanded] = useState<boolean>();
  const [showPast, setShowPast] = useState(false);
  const past = children.filter(child => !child.active);
  const fold = !compact && !showPast && (focus || past.length > 3);
  const visible = fold ? children.filter(child => child.active) : children;
  const open = expanded ?? (!compact || !branch.matches);
  const Icon = sourceIcons[item.source];
  const StateIcon = stateIcons[item.state];
  const source = activitySourceLabel(item);
  const outcome = item.withdrawnAt ? "Dismissed" : stateNames[item.state];
  const descendants = branch.count - Number(branch.matches);
  return <li className="activity-branch">
    <div className="activity-row" data-source={item.source} data-state={item.state} data-context={!branch.matches}>
      <button type="button" className="activity-session" onClick={() => onOpen(item.id)} title={[item.name, item.model, item.codexProfile, item.project].filter(Boolean).join(" · ")} aria-label={`View ${item.name}, ${outcome}${item.codexProfile ? ", " + item.codexProfile : ""}`}>
        {compact ? <span className="source-icon"><Icon size={16} /></span> : item.definitionId && appearances?.[item.definitionId] ? <AgentCharacter appearance={appearances[item.definitionId]} source={item.source} state={item.state}/> : <ActivityBot source={item.source} state={item.state} />}
        <span className="activity-identity"><b>{item.name}</b>
          <span>{compact ? [item.model, source, item.project].filter(Boolean).join(" · ") :
            <><Icon size={13} />{item.model || source}{item.model && <small>{source}</small>}</>}</span>
        </span>
        <span className="activity-outcome"><span className="activity-state"><StateIcon size={13} />{outcome}</span>
          {compact && <time dateTime={new Date(branch.latest).toISOString()}>{elapsed(branch.latest, now)}</time>}
        </span>
        {!compact && <MessageSquareText className="activity-text-icon" size={16} />}
      </button>
      {children.length > 0 && <button type="button" className="activity-expand" aria-expanded={open}
        aria-label={`${open ? "Collapse" : "Expand"} ${descendants} under ${item.name}`} onClick={() => setExpanded(!open)}>
        {!open && <span>{descendants}</span>}{open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
      </button>}
    </div>
    {open && children.length > 0 && <ul>
      {visible.map(child => <Branch appearances={appearances} branch={child} key={child.item.id} onOpen={onOpen} compact={compact} now={now} focus={focus} />)}
      {fold && past.length > 0 && <li><button type="button" className="activity-reveal" onClick={() => setShowPast(true)}>
        <ChevronDown size={14} />Show {past.reduce((total, child) => total + child.count, 0)} earlier
      </button></li>}
    </ul>}
  </li>;
}

export function useConversationId(id?: string, className?: string) {
  const [copy, setCopy] = useState<{ id: string; ok: boolean }>();
  const copied = copy?.id === id && copy?.ok;
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopy(undefined), 1800);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copyId() {
    if (!id) return;
    try {
      await navigator.clipboard.writeText(id);
      setCopy({ id, ok: true });
    } catch { setCopy({ id, ok: false }); }
  }
  return {
    button: id && <button type="button" className={className} onClick={copyId}
      aria-label={copied ? "Conversation ID copied" : "Copy conversation ID"} title={copied ? "Copied" : "Copy conversation ID"}>
      {copied ? <Check size={16}/> : <Copy size={16}/>}
    </button>,
    fallback: id && copy?.id === id && !copy.ok && <p role="status">Copy this ID manually <code style={{ userSelect: "all", overflowWrap: "anywhere" }}>{id}</code></p>
  };
}

export function ActivityDetail({ item, onClose, onRun, permissions }: {
  item: ActivityItem;
  onClose: () => void;
  onRun?: () => void;
  permissions?: PermissionRequest[];
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const identity = useConversationId(item.id);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={dialog} className="activity-detail" aria-labelledby={titleId} onCancel={onClose}
    onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div>
      <header>
        <div>
          <h2 id={titleId}>{item.name}</h2>
          <p>{[item.model, activitySourceLabel(item), item.withdrawnAt ? "Dismissed from office" : stateNames[item.state], item.project].filter(Boolean).join(" · ")}</p>
          {identity.fallback}
        </div>
        <div className="activity-detail-actions">
          {identity.button}
          {onRun && item.runId && item.agentId && <button type="button" onClick={onRun}
            aria-label="View run in Subagents" title="View run in Subagents"><MessageSquareText size={16}/></button>}
          <button type="button" onClick={onClose} aria-label="Close conversation"><X size={18} /></button>
        </div>
      </header>
      <ActivityConversation item={item} permissions={permissions} />
    </div>
  </dialog>;
}

export function ActivityConversation({ item, permissions }: { item: ActivityItem; permissions?: PermissionRequest[] }) {
  const cache = useQueryClient();
  const dismiss = useMutation({
    mutationFn: () => dismissActivityFromOffice(conversationKey(item)),
    onSuccess: () => cache.invalidateQueries({ queryKey: ["activity"] })
  });
  const action = activityDismissAction(item);
  const codexId = item.id.startsWith("codex:") ? item.id : undefined;
  const native = useNativeQuestions(!!item.questionPending && (!!codexId || item.source === "openchamber"), item.id);
  const questionIds = [...new Set([item.agentId, codexId].filter((id): id is string => !!id))];
  const questionKey = ["agent-questions", item.agentId, codexId, !!item.questionPending];
  const questions = useQuery({
    queryKey: questionKey, enabled: questionIds.length > 0, gcTime: 0, retry: false,
    queryFn: async ({ signal }) => (await Promise.all(questionIds.map(id => fetchAgentQuestions(id, signal))))
      .flat().sort((a, b) => a.created_at.localeCompare(b.created_at)),
    placeholderData: (previous, query) => query?.queryKey[1] === item.agentId && query?.queryKey[2] === codexId ? previous : undefined,
    refetchInterval: query => item.questionPending || query.state.data?.some(question => question.state === "pending") ? 3000 : false
  });
  const [historyOpen, setHistoryOpen] = useState(false);
  const pending = questions.data?.filter(question => question.state === "pending") ?? [];
  const previous = questions.data?.filter(question => question.state !== "pending") ?? [];
  const scroll = useRef<HTMLDivElement>(null);
  const olderAnchor = useRef<{ pages: number; distance: number } | null>(null);
  const reading = useReadingPosition(conversationKey(item));
  const followsLatest = useRef(!reading.restoring);
  const [awayFromLatest, setAwayFromLatest] = useState(reading.restoring);
  const live = isCurrent(item.state);
  const wasLive = useRef(live);
  const needsFinalRead = useRef(false);
  const updated = useRef(item.updatedAt);
  const { data, isError, isPending, refetch, fetchNextPage, hasNextPage, isFetching, isFetchingNextPage } = useInfiniteQuery({
    queryKey: ["activity-messages", item.id, !!item.hasTranscript], gcTime: 60_000, retry: false, networkMode: "always",
    initialPageParam: undefined as number | undefined,
    queryFn: async ({ signal, pageParam }): Promise<ActivityPage> => {
      if (!item.hasTranscript && item.agentId && (item.source === "codex-cli" || item.source === "pi")) {
        const rows = await fetchAgentMessages(item.agentId, 96);
        return { messages: rows.flatMap(row => {
          const role = row.role;
          if (role !== "user" && role !== "assistant" && role !== "tool") return [];
          return [{ role, text: row.text ?? "", metadata: row.metadata ?? undefined }];
        }) };
      }
      return readActivity<ActivityPage>(activityMessagesPath(item.id, pageParam), signal);
    },
    getNextPageParam: page => page.before,
    refetchInterval: live ? 5000 : false
  });
  const blocks = useMemo(() => buildTranscript(data?.pages.slice().reverse().flatMap(page => page.messages) ?? []), [data]);
  useLayoutEffect(() => {
    const pane = scroll.current;
    if (!pane || !data) return;
    if (reading.restore(pane)) return;
    if (olderAnchor.current && data.pages.length > olderAnchor.current.pages) {
      pane.scrollTop = pane.scrollHeight - olderAnchor.current.distance;
      olderAnchor.current = null;
    } else if (followsLatest.current && !olderAnchor.current) {
      pane.scrollTop = pane.scrollHeight;
    }
  }, [data, questions.data, native]);
  useEffect(() => {
    const pane = scroll.current;
    if (!pane) return;
    // A dialog or mobile conversation can become visible after the initial read.
    const observer = new ResizeObserver(() => {
      if (followsLatest.current && !olderAnchor.current) pane.scrollTop = pane.scrollHeight;
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    // Keep loaded pages while fetching the final reply after a live session ends.
    // A quick answer can finish between two snapshots without ever appearing live.
    if (!live && (wasLive.current || updated.current !== item.updatedAt)) needsFinalRead.current = true;
    updated.current = item.updatedAt;
    wasLive.current = live;
    if (needsFinalRead.current && !isFetching) {
      needsFinalRead.current = false;
      void refetch({ cancelRefetch: false });
    }
  }, [live, item.updatedAt, isFetching, refetch]);

  const loadEarlier = async () => {
    const pane = scroll.current;
    if (!pane || !data || isFetching) return;
    olderAnchor.current = { pages: data.pages.length, distance: pane.scrollHeight - pane.scrollTop };
    const result = await fetchNextPage({ cancelRefetch: false });
    if (result.isFetchNextPageError) olderAnchor.current = null;
  };

  return <>
    <div className="activity-presence">
      <span>{dismiss.error ? <span role="alert">{dismiss.error.message}</span> : action.description}</span>
      <button type="button" disabled={!action.enabled || dismiss.isPending} title={action.description}
        onClick={() => dismiss.mutate()}>{dismiss.isPending ? "Dismissing…" : action.label}</button>
    </div>
    <div className="activity-message-pane">
      <div className="activity-messages" role="region" aria-label="Message history" tabIndex={0} ref={scroll} onScroll={event => {
        const pane = event.currentTarget;
        const distance = pane.scrollHeight - pane.scrollTop;
        if (olderAnchor.current) olderAnchor.current.distance = distance;
        followsLatest.current = distance - pane.clientHeight <= 48;
        reading.save(pane, followsLatest.current);
        setAwayFromLatest(!followsLatest.current);
      }}>
        {hasNextPage && <button className="activity-history-button" type="button" disabled={isFetching} onClick={() => void loadEarlier()}>
          {isFetchingNextPage ? "Loading…" : "Load earlier messages"}
        </button>}
        {isPending ? <p className="activity-message-state" role="status">Loading messages…</p>
          : isError ? <p className="activity-message-state" role="status">{data ? "Could not refresh the conversation." : "Messages unavailable."}</p>
          : !blocks.length && <p className="activity-message-state">No public messages available.</p>}
        <Transcript blocks={blocks} permissions={permissions?.filter(request => request.agent_id === item.agentId)} />
        {previous.length > 0 && <details className="question-history" onToggle={event => setHistoryOpen(event.currentTarget.open)}>
          <summary>Past questions and reviews ({previous.length})</summary>
          {historyOpen && <QuestionCards requests={previous} />}
        </details>}
        {(pending.length > 0 || !!native?.length) && <QuestionCards requests={pending} native={native}
          onAnswered={() => { void cache.invalidateQueries({ queryKey: questionKey }); }} />}
        {item.questionPending && !native && !pending.length && !questions.isFetching && !questions.isError &&
          <p className="activity-message-state" role="status">A question is pending in {sourceNames[item.source]}. Open the original session to answer it.</p>}
        {questions.isError && <p role="alert">Could not load questions and reviews.</p>}
      </div>
      {awayFromLatest && <button className="activity-jump-button" type="button" aria-label="Jump to latest message"
        onClick={() => scroll.current?.scrollTo({ top: scroll.current.scrollHeight, behavior: "smooth" })}><ArrowDown size={16} /></button>}
    </div>
    <ReplyBox id={item.id} agentId={item.agentId} onSent={() => {
      followsLatest.current = true;
      scroll.current?.scrollTo({ top: scroll.current.scrollHeight });
    }}/>
  </>;
}
