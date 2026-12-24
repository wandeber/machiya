"use client";

import { getPreference, setPreference, removePreference } from "../lib/machiya-storage";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, ArrowRight, Building, Building2, ChartNoAxesColumn, Check, ChevronDown, CircleStop, CopyPlus, Crown, Folder,
  History, LayoutGrid, Menu, MessagesSquare, Network, Pencil, MessageCircle, Plus, Radio, SquarePen, SendHorizontal, Users, X, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { fetchAgentDefinitions, questionInboxQueryKey } from "@/lib/api";
import { activityTree, conversationKey, elapsed, stateNames, type ActivityBranch, type ActivityDelivery, type ActivityItem } from "@/lib/activity";
import { activityProjectId, commonCompanyId, commonOffice, copyCompany, departmentSignal, deskPauseMs, newDepartment, office, officePose, projectFolderName, type Assignment, type Company, type CompanyDraft,
  type Channel, type Department, type OfficeProject, type ThreadSummary, type OfficeState } from "@/lib/office";
import { isNativeCodexQuota } from "@/lib/office-quota";
import { MenuButton } from "./menu-button";
import { NewChat } from "./conversation";
import type { ChatReceipt } from "@/lib/chat";
import { desktopConversationHash, openDesktopConversation, type DesktopConversation, type DesktopWindow } from "@/lib/desktop-console";
import { AgentCharacter, useAgentAppearances } from "./agent-character";
import { ActivityDetail, useActivitySnapshot } from "./activity-shell";
import { CommonOffice, CommonRoster, projectWindow } from "./office-common";
import { useConsoleSelection } from "./console-selection";
import { OfficeConversations, channelLabel, channelName, identityColors } from "./office-communications";
import { isVisit, PaperFlights, useExchanges, type Exchange } from "./office-exchanges";
import { City } from "./office-city";
import { DepartmentWindow, Facade, LightKey, OfficeFloor } from "./office-exterior";
import { useOfficeZoom } from "./office-zoom";
import { OfficeLines } from "./office-lines";
import { AssignDialog, CompanyEditor, OfficeDialog } from "./office-forms";
import { useOfficePresence } from "./office-presence";
import { OfficeScene, type SceneMember } from "./office-scene";
import { OfficeUsage, OfficeUsageBillboard, useOfficeQuota, type OfficeUsageSelection } from "./office-usage";
import { useOfficeTour } from "./office-tour";
import { tourSnapshot } from "@/lib/office-tour";
import { OfficeViewport } from "./office-viewport";
import { OfficeAttention } from "./office-attention";
import type { OfficeWidget, OfficeWidgetLayout } from "./office-widgets";
import type { BrowserOfficeControl } from "./browser-office-control";

type ConversationModal = { kind:"generalChats" } | { kind:"agentChat"; item: ActivityItem } | ({ kind:"channels" } & Channel);
type Modal =
  | ConversationModal
  | { kind:"directory"; all:boolean }
  | { kind:"newChat"; department?: Department }
  | { kind:"edit";draft:CompanyDraft;title:string;startAt:number }
  | { kind:"assign";departmentId?:string }
  | { kind:"history";departmentId?:string }
  | { kind:"stop";jobId:string };
const selectedKey = "machiya.office.company";
const directoryKey = ["office","companies"];
const desktopProjectKey = "machiya.desktop.project";
const desktopDepartmentKey = "machiya.desktop.department";

function conversationModal(modal: Modal | undefined): modal is ConversationModal {
  return modal?.kind === "agentChat" || modal?.kind === "channels" || modal?.kind === "generalChats";
}

type DesktopOffice = {
  mode: DesktopWindow;
  chat?: DesktopConversation;
  sceneRequest?: { outside: boolean };
  finishSceneRequest: () => void;
  openChat: (target: DesktopConversation) => void;
  recordChat: (target: DesktopConversation) => void;
  openOffice: () => void;
};

function CompanyIcon({ id, size = 20 }: { id?: string; size?: number }) {
  if (!id) return <Building2 size={size} aria-hidden="true"/>;
  const [light, dark] = identityColors(id);
  return <Building size={size} aria-hidden="true" style={{ color: `light-dark(${dark}, ${light})` }}/>;
}

function TeamHistory({company,jobs,departmentId,onOpen,onClose}: {
  company:Company; jobs:Assignment[]; departmentId?:string; onOpen:(runId:string,agentId:string)=>void; onClose:()=>void;
}) {
  const visible = jobs.filter(j => !departmentId || j.departmentId === departmentId);
  return <OfficeDialog title="Recent assignments" onClose={onClose}>
    <div className="office-form-body office-history">
      {!visible.length && <small>This team has no assignments yet.</small>}
      {visible.map(job => <details key={job.jobId}><summary>
        {channelName(company,job.departmentId)} · {job.status} · {new Date(job.startedAt).toLocaleString()}
      </summary>
        <p>{job.prompt}</p>
        {job.error && <p role="alert">{job.error}</p>}
        {job.members.map(m => <button key={m.agentId} className="office-text-btn" onClick={() => onOpen(job.runId,m.agentId)}>
          <ArrowUpRight size={14}/>{m.name} · {m.status}{m.resumed && " · Continued"}
        </button>)}
      </details>)}
    </div>
  </OfficeDialog>;
}

function Assistants({nodes,roots,open}: {nodes:ActivityBranch[];roots:Set<string>;open:(id:string)=>void}) {
  return <ul>{nodes.filter(b => !roots.has(b.item.id)).map(({item,children}) => <li key={item.id}>
    <button className="office-child" onClick={() => open(item.id)}>
      <AgentCharacter state={item.state} source={item.source} size={29}/>
      <span>{item.name}</span><small>{stateNames[item.state]}</small>
    </button>
    {!!children.length && <Assistants nodes={children} roots={roots} open={open}/>}
  </li>)}</ul>;
}

function officeTheme(name:string) {
  if (/\b(audio|sound|music|sonido|música|foley)\b/i.test(name)) return "audio";
  if (/\b(art|arte|artwork|design|graphics|visual|diseño|assets)\b/i.test(name)) return "gallery";
  return "studio";
}

const departmentKey = (department: Department) => department.id;

function Rooms({ departments, created, renderRoom, children }: {
  departments: Department[];
  created: boolean;
  renderRoom: (department: Department, enter: boolean, onEmpty?: () => void) => ReactNode;
  children: (rooms: ReactNode[]) => ReactNode;
}) {
  const [mounted, setMounted] = useState(created);
  const { visible, ids, dismiss } = useOfficePresence(departments, departmentKey);
  useEffect(() => setMounted(true), []);
  return children(visible.map(d => renderRoom(d, mounted, ids.has(d.id) ? undefined : () => dismiss(d.id))));
}

function Room({onEnter, enterOnMount, helpersReady, onEmpty, department:d, data, names, models, appearances, branches, roots, open, openAgentChat, show, onUsage, now, recentPosts, offline, showChannel, deliveries, pauseVisits}: {
  showChannel:(post:ThreadSummary)=>void;
  onEnter?:(id:string)=>void;
  appearances?: Record<string, string>;
  enterOnMount:boolean; helpersReady:boolean; onEmpty?:()=>void;
  department:Department; data:OfficeState; names:Map<string,string>; models:Map<string,string>; branches:Map<string,ActivityBranch>; roots:Set<string>;
  open:(id:string)=>void; show:(modal:Modal)=>void; now:number; recentPosts:Exchange[]; offline:boolean;
  openAgentChat:(item:ActivityItem)=>void;
  onUsage:(departmentId:string)=>void;
  deliveries?: ActivityDelivery[];
  pauseVisits?: boolean;
}) {
  const jobs = data.jobs.filter(j => j.departmentId === d.id);
  const recent = jobs[0];
  const running = recent?.status === "running";
  const sessions = new Map(data.sessions.filter(s => s.departmentId === d.id).map(s => [s.definitionId,s]));
  const members: SceneMember[] = d.members.filter(({definitionId}) => {
    const session = sessions.get(definitionId);
    return !session || !branches.get(session.agentId)?.item.withdrawnAt;
  }).map(({definitionId}) => {
    const session = sessions.get(definitionId);
    const branch = session && branches.get(session.agentId);
    const seat = recent?.members.find(m => m.definitionId === definitionId);
    const status = running && seat ? seat.status : session?.status;
    const signal = branch?.item.state;
    const current = signal === "paused" || signal === "quota" || signal === "waiting" || signal === "working" || signal === "queued";
    const finished = seat?.finishedAt && now - seat.finishedAt < deskPauseMs;
    const pose = officePose(status);
    const terminal = pose === "completed" || pose === "failed" || pose === "stopped";
    const state = offline && session ? "unknown" : current ? signal : terminal && !finished ? "idle"
      : pose === "working" && signal === "unknown" ? "unknown" : pose;
    const sent = (post:ThreadSummary) => post.from===d.id && post.definitionId===definitionId;
    const post = recentPosts.find(p => sent(p) || (p.to===d.id && p.recipientId===definitionId));
    const mail = data.pendingMail?.find(m => m.departmentId === d.id && m.definitionId === definitionId);
    const pending = mail && (data.recentPosts?.find(p => p.id === mail.postId) ?? data.threads.find(p => p.id === mail.postId));
    const outgoing = post && sent(post);
    const target = post?.recipientId && names.get(post.recipientId);
    const dialogue = post && (outgoing ? (target || channelName(data.company,post.to)) : post.author);
    return {definitionId,name:names.get(definitionId) ?? seat?.name ?? "Missing agent",state,lead:definitionId === d.leadId,
      conversationId:branch?.item.id,
      tasks:offline ? undefined : branch?.item.tasks,
      model:branch?.item.model || models.get(definitionId),
      goalActive:!offline && branch?.item.goalActive,
      voiceActive:!offline && branch?.item.voiceActive,
      questionPending:!offline && branch?.item.questionPending,
      visiting:outgoing && isVisit(post) && d.members.some(m => m.definitionId === post.recipientId) ? post.recipientId : undefined,
      signal:post && {
        key:post.token,
        kind:!post.recipientId ? "channel" : isVisit(post) ? (outgoing ? "talk" : "listen") : (outgoing ? "send" : "receive"),
        label:(outgoing ? "To " : "From ") + dialogue, open:() => showChannel(post)
      },
      mail:mail && {count:mail.count, open:pending ? () => showChannel(pending) : undefined},
      appearance:appearances?.[definitionId],selectable:!!session};
  });
  const children = [...sessions.values()].filter(s => names.has(s.definitionId)).flatMap(s => {
    const node = branches.get(s.agentId);
    const nodes = node?.children.filter(c => !roots.has(c.item.id)) ?? [];
    return nodes.length ? [{parent:s.definitionId,nodes}] : [];
  });
  const contact = recentPosts.find(p => !p.recipientId && (p.from===d.id || p.to===d.id));
  const team = () => show({kind:"channels",from:d.id,to:d.id});
  const lead = names.get(d.leadId);
  const addHelpers = (parent:string, nodes:ActivityBranch[]) => {
    for (const { item, children } of nodes) {
      if (roots.has(item.id)) continue;
      if (item.withdrawnAt) { addHelpers(parent, children); continue; }
      if (!item.voiceActive && !item.questionPending && !children.some(child => child.active) && !["working","queued","waiting","quota"].includes(item.state) && now - item.updatedAt > 600_000) continue;
      const resting = ["completed","failed","stopped"].includes(item.state) && now - item.updatedAt > deskPauseMs;
      members.push({definitionId:"subagent/" + conversationKey(item), name:item.name, model:item.model, state:offline ? "unknown" : resting ? "idle" : item.state,
        conversationId:item.id,
        tasks:offline ? undefined : item.tasks,
        goalActive:!offline && item.goalActive,
        voiceActive:!offline && item.voiceActive,
        questionPending:!offline && item.questionPending,
        session:{source:item.source,project:item.project,parent}, appearance:item.definitionId ? appearances?.[item.definitionId] : undefined,
        helper:{parent,open:() => openAgentChat(item)}});
      addHelpers(item.name,children);
    }
  };
  for (const { parent, nodes } of children) addHelpers(names.get(parent) ?? parent, nodes);
  const visitors = new Map<string,ActivityItem>();
  for (const { item, children, active } of branches.values()) {
    if (item.location?.companyId !== data.company.id || item.location.departmentId !== d.id) continue;
    if (item.withdrawnAt) { addHelpers(item.name, children); continue; }
    const age = now - item.updatedAt;
    if (!active && !item.voiceActive && !item.questionPending && age > 10 * 60_000) continue;
    const key = "guest/" + (item.agentId ?? item.id);
    visitors.set(key,item);
    members.push({definitionId:key, conversationId:item.id, tasks:offline ? undefined : item.tasks, name:item.name, model:item.model, state:offline ? "unknown" :
      !active && item.state !== "paused" && age > deskPauseMs ? "idle" : item.state, goalActive:!offline && item.goalActive,
      voiceActive:!offline && item.voiceActive, questionPending:!offline && item.questionPending,
      session:{source:item.source,project:item.project}});
    addHelpers(item.name,children);
  }
  const signal = departmentSignal(members.map(m => m.state), recent?.status, offline);
  if (onEnter) return <DepartmentWindow id={d.id} name={d.name} signal={signal} onEnter={onEnter}
    questionPending={members.some(member => member.questionPending)}/>;
  return <article className="office-room" inert={!!onEmpty} data-department={d.id} aria-label={d.name}>
    <MenuButton className="office-menu office-sign" panelClassName="office-popover" label={"Department · "+d.name} trigger={<>
      <strong>{d.name}</strong>
      <span data-job={recent?.status} data-active={signal.working > 0} data-waiting={signal.waiting} title={signal.caption}>
        <i/>{signal.waiting ? "Waiting" : signal.caption}
      </span>
      <ChevronDown size={16}/>
    </>}>
      <strong>{d.name}</strong>
      {d.goal && <p>{d.goal}</p>}
      <p><Crown size={14}/>{lead ?? "Missing agent"} · {d.members.length} {d.members.length===1?"member":"members"}</p>
      {running ? <button className="danger" onClick={() => show({kind:"stop",jobId:recent.jobId})}><CircleStop size={16}/>Stop assignment</button>
        : <button disabled={offline} onClick={() => show({kind:"assign",departmentId:d.id})}><SendHorizontal size={16}/>Assign goal</button>}
      <button onClick={team}><MessagesSquare size={16}/>Team channel</button>
      <button onClick={() => onUsage(d.id)}><ChartNoAxesColumn size={16}/>Limits &amp; usage</button>
      <button onClick={() => show({kind:"history",departmentId:d.id})}><History size={16}/>Assignment history</button>
      <button onClick={() => show({kind:"edit",title:"Edit team",draft:data.company,startAt:data.company.departments.indexOf(d)})}><Pencil size={16}/>Edit department</button>
      {!!children.length && <div className="office-assistants">{children.map(({parent,nodes}) => <div key={parent}>
        <strong><Users size={14}/>{names.get(parent)} · Subagents</strong>
        <Assistants nodes={nodes} roots={roots} open={open}/>
      </div>)}</div>}
    </MenuButton>
    <OfficeScene enterOnMount={enterOnMount} helpersReady={helpersReady} onEmpty={onEmpty} members={onEmpty ? [] : members}
      deliveries={deliveries} pauseVisits={offline || pauseVisits} calling={!!contact} theme={officeTheme(d.name)}
      routerLabel={"Open " + d.name + " channel"} onRouter={team}
      onNewChat={() => show({kind:"newChat", department:d})}
      onSelect={id => {
        const guest = visitors.get(id);
        if (guest) { openAgentChat(guest); return; }
        const session = sessions.get(id);
        if (!session) return;
        const item = branches.get(session.agentId)?.item;
        const member = members.find(member => member.definitionId === id);
        openAgentChat(item ?? {
          id:"control:" + session.agentId, agentId:session.agentId, runId:session.runId, definitionId:id,
          name:member?.name ?? "Agent", model:member?.model, project:projectFolderName(data.company.repo), source:"control",
          state:member?.state && member.state !== "idle" ? member.state : "unknown", updatedAt:now,
        });
      }}/>
    {recent?.error && <p role="alert">{recent.error}</p>}
  </article>;
}

export function OfficeShell({onOpenConversation,navigation,browser,desktop,widgets=[]}:{
  onOpenConversation:()=>void; navigation:ReactNode; browser?:BrowserOfficeControl; desktop?:DesktopOffice; widgets?:OfficeWidget[];
}) {
  const desktopChat = desktop?.chat;
  const detached = desktop?.mode === "chat";
  const {setConnection,registerRefresh,selectRun,setSelectedAgentId,projectDir} = useConsoleSelection();
  const cache = useQueryClient();
  const [createdCompany,setCreatedCompany] = useState<string>();
  const autoNavigating = useRef(false);
  const [selectedProject, setProject] = useState<OfficeProject | undefined>(() => {
    if (desktop?.mode !== "main") return;
    try {
      const saved = getPreference(sessionStorage, desktopProjectKey);
      if (saved) return JSON.parse(saved) as OfficeProject;
    } catch { /* An outdated project selection should not prevent startup. */ }
  });
  const [selectedDepartment, setDepartment] = useState<string | undefined>(() =>
    desktop?.mode === "main" ? getPreference(sessionStorage, desktopDepartmentKey) ?? undefined : undefined);
  const [selected,setSelected] = useState(() => detached ? null : getPreference(localStorage, selectedKey));
  const [modal, setModal] = useState<Modal>();
  const [usageSelection,setUsageSelection] = useState<OfficeUsageSelection>();
  const [connections,setConnections] = useState(false);
  const [editingWidgets, setEditingWidgets] = useState(false);
  const widgetEditorId = useId();
  const [chat,open] = useState<string>();
  const [locating, setLocating] = useState<{ room: string; id: string }>();
  const [started, setStarted] = useState<ChatReceipt>();
  useEffect(() => {
    if (!started) return;
    const timer = setTimeout(() => setStarted(undefined), 12_000);
    return () => clearTimeout(timer);
  }, [started]);
  const [replay,setReplay] = useState<{post:ThreadSummary;until:number}>();
  const floor = useRef<HTMLDivElement>(null);
  const shell = useRef<HTMLElement>(null);
  const [dialogRevision, setDialogRevision] = useState<string>();
  const preparedIntent = useRef<string>(undefined);
  const directory = useQuery({queryKey:directoryKey,queryFn:() => office<{companies:Company[];directory:string}>(""),refetchInterval:10000});
  const catalog = useQuery({queryKey:["office","agents"],queryFn:fetchAgentDefinitions,refetchInterval:20000});
  const companies = directory.data?.companies ?? [];
  const workspaceId = desktopChat?.companyId ?? selected;
  const id = companies.find(c => c.id === workspaceId)?.id;
  const common = !id && !!directory.data;
  const state = useQuery({queryKey:["office","state",id],queryFn:() => office<OfficeState>("/state?id="+id),
    enabled:!!id,refetchInterval:2000,retry:false,refetchOnWindowFocus:"always"});
  const data = state.data;
  const company = data?.company;
  const appearances = useAgentAppearances().data;
  const activity = useActivitySnapshot(false, common || !!data);
  const [officeOpenedAt] = useState(Date.now);
  const freshDeliveries = useMemo(() => activity.data?.deliveries?.filter(delivery => delivery.observedAt >= officeOpenedAt),
    [activity.data?.deliveries, officeOpenedAt]);
  const shared = useMemo(() => common && activity.data ? commonOffice(activity.data.items, activity.data.observedAt) : undefined,
    [common, activity.data]);
  const project = desktopChat?.companyId
    ? shared?.projects.find(p => p.id === desktopChat.projectId)
    : shared?.projects.find(p => p.id === selectedProject?.id) ?? selectedProject;
  useEffect(() => {
    if (desktop?.mode !== "main" || desktopChat || autoNavigating.current) return;
    if (selectedProject) setPreference(sessionStorage, desktopProjectKey, JSON.stringify(selectedProject));
    else removePreference(sessionStorage, desktopProjectKey);
    if (selectedDepartment) setPreference(sessionStorage, desktopDepartmentKey, selectedDepartment);
    else removePreference(sessionStorage, desktopDepartmentKey);
  }, [desktop?.mode, desktopChat, selectedDepartment, selectedProject]);
  const scope = { companyId: id ?? commonCompanyId, projectId: project?.id };
  const show = (next: Modal | undefined) => {
    if (!desktop || !conversationModal(next)) {
      setModal(next);
      return;
    }
    setModal(undefined);
    open(undefined);
    setDesktopPreview(next.kind === "agentChat" ? next.item : undefined);
    desktop.openChat({ ...scope,
      projectId: next.kind === "agentChat" && project?.id !== activityProjectId(next.item) ? undefined : scope.projectId,
      conversationKey: next.kind === "agentChat" ? conversationKey(next.item) : undefined,
      channel: next.kind === "channels" ? next : undefined
    });
  };
  const focusOffice = useCallback((out: boolean, target?: string, automatic = false) => {
    autoNavigating.current = automatic;
    if (common) setProject(out ? undefined : shared?.projects.find(p => projectWindow(p) === target));
    else setDepartment(out ? undefined : target);
  }, [common, shared]);
  const {stage, outside, zoom, showOutside, camera, changing} = useOfficeZoom(common ? commonCompanyId : company?.id,
    company?.departments.length ?? 1, !!modal || !!chat || !!usageSelection || !!desktopChat, focusOffice);
  const sceneRequest = desktop?.sceneRequest;
  const finishSceneRequest = desktop?.finishSceneRequest;
  useEffect(() => {
    if (!sceneRequest || desktopChat || (!common && !company)) return;
    showOutside(sceneRequest.outside);
    setModal(undefined);
    open(undefined);
    setUsageSelection(undefined);
    camera.reset();
    finishSceneRequest?.();
  }, [sceneRequest, finishSceneRequest, desktopChat, common, company, showOutside]);
  const visibleDepartment = !outside && (company?.departments.find(room => room.id === selectedDepartment)
    ?? (company?.departments.length === 1 ? company.departments[0] : undefined));
  const usageScope: OfficeUsageSelection = {
    client: "codex",
    companyId: company?.id ?? (common && !outside ? "unassigned" : undefined),
    departmentId: visibleDepartment ? visibleDepartment.id : undefined,
    projectId: !outside && project ? project.id || "no-project" : undefined,
    projectName: !outside ? project?.name : undefined,
  };
  const usageLabel = visibleDepartment ? visibleDepartment.name : company?.name ?? (!outside ? project?.name ?? "General" : "All sessions");
  useEffect(() => {
    if (outside) { setConnections(false); setReplay(undefined); setCreatedCompany(undefined); }
  }, [outside]);
  const expanded = modal?.kind === "directory" && modal.all;
  const [desktopPreview, setDesktopPreview] = useState<ActivityItem>();
  const activeDesktopItem = desktopChat?.conversationKey
    ? activity.data?.items.find(i => conversationKey(i) === desktopChat.conversationKey) : undefined;
  const history = useActivitySnapshot(true, expanded || Boolean(desktopChat?.conversationKey && !activeDesktopItem));
  const desktopItem = activeDesktopItem ?? (desktopChat?.conversationKey
    ? history.data?.items.find(i => conversationKey(i) === desktopChat.conversationKey) : undefined)
    ?? (desktopPreview && conversationKey(desktopPreview) === desktopChat?.conversationKey ? desktopPreview : undefined);
  const { branches, companySessions } = useMemo(() => {
    const index = new Map<string,ActivityBranch>();
    const companySessions: ActivityItem[] = [];
    if (common || !id) return { branches:index, companySessions };
    const assigned = new Set([
      ...(data?.sessions ?? []).map(session => session.agentId),
      ...(data?.jobs ?? []).flatMap(job => job.members.map(member => member.agentId)),
    ]);
    function visit(node:ActivityBranch, inherited = false) {
      // Keep the hierarchy during a feed outage without replaying stale work.
      if (activity.isError) node.item = {...node.item, state:"unknown"};
      if (node.item.agentId || node.item.location) index.set(node.item.agentId ?? node.item.id,node);
      const { item } = node;
      const belongs = item.location ? item.location.companyId === id : inherited || !!item.agentId && assigned.has(item.agentId);
      if (belongs) companySessions.push(item);
      node.children.forEach(child => visit(child, belongs));
    }
    activityTree(activity.data?.items ?? [],null,"",undefined,true).forEach(node => visit(node));
    return { branches:index, companySessions };
  },[activity.data, activity.isError, common, data?.sessions, data?.jobs, id]);
  const generalSessions = useMemo(() => shared?.sessions.filter(item => !project || activityProjectId(item) === project.id) ?? [],
    [shared, project]);
  const tourData = useMemo(() => {
    if (!activity.data || directory.isError || activity.isError || (!shared && !data) || (!common && state.isError)) return;
    return tourSnapshot(shared ? shared.present.map(entry => entry.item) : companySessions.filter(item => !item.withdrawnAt),
      shared?.sessions ?? [], freshDeliveries ?? [], data);
  }, [shared, companySessions, freshDeliveries, activity.data, data, directory.isError, activity.isError, state.isError, common]);
  const tour = useOfficeTour({
    scope: id ?? commonCompanyId, stage, outside, camera, zoom, changing, autoNavigating, snapshot: tourData,
    room: common ? project && projectWindow(project) : selectedDepartment ?? (visibleDepartment ? visibleDepartment.id : undefined),
    paused: !!(desktopChat || modal || chat || usageSelection || editingWidgets || browser?.intent || sceneRequest || replay)
  });
  const quotaItems = useMemo(() => {
    if (common) return outside ? activity.data?.items : generalSessions;
    if (!visibleDepartment) return companySessions;
    return companySessions.filter(item => item.location?.departmentId === visibleDepartment.id
      || visibleDepartment.members.some(member => member.definitionId === item.definitionId));
  }, [common, outside, activity.data?.items, generalSessions, companySessions, visibleDepartment]);
  const quota = useOfficeQuota(usageScope, quotaItems, activity.data?.deliveries);
  const roots = new Set((data?.sessions ?? []).flatMap(s => branches.get(s.agentId)?.item.id ?? []));
  const arrival = started && activity.data?.items.find(i => i.id === started.id || (started.agentId && i.agentId === started.agentId));
  const focused = activity.data?.items.find(i => i.id === chat || conversationKey(i) === chat) ??
    (expanded || desktopChat ? history.data?.items.find(i => i.id === chat || conversationKey(i) === chat) : undefined);
  const names = new Map(catalog.data?.agents.map(a => [a.definition_id,a.name]));
  const models = new Map(catalog.data?.agents.map(a => [a.definition_id,a.model]));
  const now = Math.max(state.dataUpdatedAt, state.errorUpdatedAt) || Date.now();
  const replaying = replay && replay.post.companyId===id && now<replay.until ? replay.post : undefined;
  const recent = useExchanges(outside ? undefined : id, data?.recentPosts ?? data?.threads, replay);
  const offline = directory.isError || (common ? activity.isError : state.isError || catalog.isError);
  const close = () => show(undefined);
  const openAgentChat = (item: ActivityItem) => show({kind:"agentChat",item});
  const showChannel = (post:ThreadSummary) => show({kind:"channels",from:post.from,to:post.to,
    definitionId:post.definitionId,recipientId:post.recipientId});
  const play = (post:ThreadSummary) => {
    close();
    setReplay({post,until:Date.now()+10000});
    if (desktopChat && desktop) {
      desktop.openOffice();
      showOutside(false);
      setDepartment(post.from);
      return;
    }
    if (outside) { zoom(false, post.from); return; }
    const node = floor.current?.querySelector('[data-department="' + CSS.escape(post.from) + '"]');
    if (node) void camera.frame(node, 540, true);
  };
  useEffect(() => {
    if (!replaying || outside || desktopChat || !desktop) return;
    const room = floor.current?.querySelector('[data-department="' + CSS.escape(replaying.from) + '"]');
    if (room) void camera.frame(room, 540, true);
  }, [replaying, outside, desktopChat, desktop?.mode]);
  const choose = (key:string, created = false) => {
    autoNavigating.current = false;
    setProject(undefined);
    setDepartment(undefined);
    if (key === commonCompanyId && common && outside) zoom(false);
    setCreatedCompany(created ? key : undefined);
    setPreference(localStorage, selectedKey,key);
    setSelected(key); setStarted(undefined); setConnections(false); close(); open(undefined);setReplay(undefined);
  };
  const refresh = () => {void state.refetch();};
  const stop = useMutation({mutationFn:(jobId:string) => office("/stop",{id,jobId}),onSuccess:() => {refresh();close();}});
  const onRun = (runId:string,agentId:string) => {
    selectRun(runId);setSelectedAgentId(agentId);onOpenConversation();
  };
  const create = () => show({kind:"edit",title:"New company",startAt:0,
    draft:{name:"",goal:"",repo:projectDir || directory.data?.directory || "",departments:[newDepartment()]}});
  const saved = (company:Company) => {
    cache.setQueryData(directoryKey,{directory:directory.data?.directory,companies:companies.some(c => c.id === company.id)
      ? companies.map(c => c.id===company.id ? company : c) : [...companies,company]});
    choose(company.id, !companies.some(c => c.id === company.id));
    void cache.invalidateQueries({queryKey:["office"]});
  };
  const resumeRegistration = browser?.resume;
  useEffect(() => {
    if (!resumeRegistration) return;
    resumeRegistration.current = () => {
      const dialog = shell.current?.querySelector<HTMLDialogElement>("dialog[data-office-conversations][open]");
      return {
        projectId: project?.id,
        camera: camera.pose,
        conversation: dialog ? {
          conversationId: dialog.dataset.conversationId,
          channel: dialog.dataset.channel ? JSON.parse(dialog.dataset.channel) as Channel : undefined
        } : undefined
      };
    };
    return () => { resumeRegistration.current = undefined; };
  }, [project?.id, resumeRegistration]);

  // Apply the normal Office selection first, then acknowledge its rendered
  // destination. A change of company may need a fresh state/activity fetch.
  useEffect(() => {
    const intent = browser?.intent;
    if (!intent) return;
    if (intent.expiresAt <= Date.now()) {
      browser.finish(intent.id, "The office view did not become ready in time.");
      return;
    }
    const target = intent.target;
    const workspaceId = target?.companyId;
    if (directory.isError) {
      browser.finish(intent.id, "The office data could not be loaded.");
      return;
    }
    if (!directory.data) return;
    if (workspaceId && workspaceId !== commonCompanyId && !companies.some(c => c.id === workspaceId)) {
      browser.finish(intent.id, "That company is no longer available.");
      return;
    }
    if (workspaceId && workspaceId !== (id ?? commonCompanyId)) {
      if (workspaceId !== selected) choose(workspaceId);
      return;
    }
    if (state.isError || activity.isError || (!common && catalog.isError)) {
      browser.finish(intent.id, "The selected office could not be loaded.");
      return;
    }
    if (common ? !shared : !company || !data || !catalog.data) return;
    const conversationId = target?.view === "agent_chat" ? target.conversationId : intent.resume?.conversation?.conversationId;
    if (conversationId && !activity.data) return;
    const item = conversationId && activity.data?.items.find(i => conversationKey(i) === conversationId);
    if (conversationId && !item) {
      browser.finish(intent.id, "That conversation is no longer in the office activity feed.");
      return;
    }
    const departmentId = target?.view === "department" ? target.departmentId : undefined;
    if (departmentId && !company?.departments.some(d => d.id === departmentId)) {
      browser.finish(intent.id, "That department is no longer available.");
      return;
    }
    const restoreChat = intent.resume?.conversation;
    const channel = restoreChat?.channel ?? (target?.view === "company_chat" && company
      ? { from: company.departments[0].id, to: "*" } : undefined);
    const wantsDialog = Boolean(restoreChat || item || target?.view === "company_chat");
    if (preparedIntent.current !== intent.id) {
      preparedIntent.current = intent.id;
      if (intent.resume?.projectId) setProject(shared?.projects.find(p => p.id === intent.resume?.projectId));
      else if (workspaceId === commonCompanyId && (!item || (project && activityProjectId(item) !== project.id))) setProject(undefined);
      if (target?.view === "building" || departmentId) showOutside(!departmentId);
      if (target?.view === "building" || departmentId) setDepartment(departmentId);
      open(undefined);
      setUsageSelection(undefined);
      setDialogRevision(intent.id);
      show(item ? { kind:"agentChat", item } : channel ? { kind:"channels", ...channel }
        : wantsDialog ? { kind:"generalChats" } : undefined);
      return;
    }
    if (!shell.current || dialogRevision !== intent.id || (target?.view === "building" && !outside) || (departmentId && outside)) return;
    const node = shell.current;
    const dialog = node.querySelector<HTMLElement>("dialog[data-office-conversations][open], .desktop-conversations-view [data-office-conversations]");
    if (wantsDialog !== Boolean(dialog) || (item && dialog?.dataset.conversationId !== conversationId)) return;
    if (channel && !dialog?.dataset.channel) return;
    const room = departmentId && node.querySelector<HTMLElement>('[data-department="' + CSS.escape(departmentId) + '"]:not([inert])');
    if (departmentId && !room) return;
    if (room) {
      void camera.frame(room, 550, true);
      room.querySelector<HTMLButtonElement>(".office-sign > button")?.focus({ preventScroll:true });
    } else if (target?.view === "building") void camera.fit();
    else if (intent.resume?.camera) camera.restore(intent.resume.camera);
    const frame = requestAnimationFrame(() => browser.finish(intent.id));
    return () => cancelAnimationFrame(frame);
  });
  const busy = data?.jobs.filter(j => j.status==="running").map(j => j.departmentId) ?? [];
  useEffect(() => registerRefresh(() => {
    void cache.invalidateQueries({queryKey:["office"]});
    void cache.invalidateQueries({queryKey:["activity"]});
    void cache.invalidateQueries({queryKey:questionInboxQueryKey});
  }),[registerRefresh,cache]);
  useEffect(() => setConnection(offline ? "offline" : directory.data ? "live" : "connecting"),[offline,directory.data,setConnection]);
  const notice = replaying ?? recent.at(-1) ?? data?.threads[0];
  const switcher = <div className="office-switch">
    <button aria-pressed={common && project === undefined} onClick={() => choose(commonCompanyId)}>
      <CompanyIcon size={16}/>Company · All projects{common && project === undefined && <Check size={16}/>}
    </button>
    {companies.map(c => <button key={c.id} title={c.repo} aria-pressed={c.id===id} onClick={() => choose(c.id)}>
      <CompanyIcon id={c.id} size={16}/>{c.name} · {projectFolderName(c.repo)}{c.id===id && <Check size={16}/>}
    </button>)}
  </div>;
  const showRoster = () => show({kind:"directory", all:false});
  const newChat = () => show({kind:"newChat"});
  const createChat = <button type="button" aria-label="New chat" title="New chat" onClick={newChat}>
    <SquarePen size={20} aria-hidden="true"/>
  </button>;
  const zoomButton = <button type="button" className="office-zoom" onClick={() => zoom(!outside)}
    aria-label={outside ? "Zoom in to offices" : "Zoom out to building"}
    title={outside ? "Zoom in to offices (+)" : "Zoom out to building (−)"}
    aria-keyshortcuts={outside ? "Plus" : "Minus"}>
    {outside ? <ZoomIn size={20} aria-hidden="true"/> : <ZoomOut size={20} aria-hidden="true"/>}
  </button>;
  const usageSign = <OfficeUsageBillboard selection={usageScope} label={usageLabel} {...quota}
    onDetails={() => setUsageSelection({ ...usageScope, limitId: quota.account?.id,
      client: !quota.account || isNativeCodexQuota(quota.account) ? "codex" : undefined })}/>;
  const room = (d: Department, enter = false, onEmpty?: () => void) => company && data && (
    <Room key={d.id} enterOnMount={enter} helpersReady={!!(catalog.data && activity.data) || !data.sessions.length}
      onEmpty={onEmpty} department={d} data={data} names={names} models={models} appearances={appearances} branches={branches} roots={roots} open={open}
      offline={offline} openAgentChat={openAgentChat} show={show} now={now} recentPosts={recent} showChannel={showChannel}
      onUsage={departmentId => setUsageSelection({companyId:company.id,departmentId})}
      deliveries={freshDeliveries} pauseVisits={!!modal || !!chat}
      onEnter={outside ? department => zoom(false, department) : undefined}/>
  );
  function locate(item: ActivityItem) {
    const person = tourData?.people.get(conversationKey(item));
    if (!person) return;
    return () => {
      if (desktopChat) {
        setSelected(scope.companyId);
        desktop?.openOffice();
      }
      showOutside(false);
      focusOffice(false, person.room);
      setLocating({ room: person.room, id: person.item.id });
    };
  }
  useEffect(() => {
    if (!locating || desktopChat || outside) return;
    const frame = requestAnimationFrame(() => {
      const room = stage.current?.querySelector('[data-department="' + CSS.escape(locating.room) + '"]:not([inert])');
      const agent = room?.querySelector('[data-office-conversation="' + CSS.escape(locating.id) + '"]');
      if (agent || room) void camera.frame(agent ?? room!, 540, true);
      setLocating(undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [locating, desktopChat, outside, camera, stage]);
  const conversationView = conversationModal(modal) ? modal : undefined;
  const showConversations = desktopChat || conversationView;
  const invalidWorkspace = desktopChat?.companyId && desktopChat.companyId !== commonCompanyId && directory.data && !id;
  const desktopPending = desktopChat && !offline && (!directory.data || !activity.data || (!!id && !data)
    || (desktopChat.conversationKey && !desktopItem && history.isPending));
  const desktopUnavailable = desktopChat && (invalidWorkspace || (offline && (!activity.data || (!!id && !data)))
    || Boolean(desktopChat.conversationKey && !desktopPending && !desktopItem));
  const conversations = showConversations && !desktopPending && !desktopUnavailable &&
    <OfficeConversations key={desktopChat ? desktopConversationHash(desktopChat) : dialogRevision}
      workspace={company?.name ?? project?.name ?? "General"}
      inline={!!desktopChat} detached={detached}
      initialItem={desktopChat ? desktopItem : conversationView?.kind === "agentChat" ? conversationView.item : undefined}
      initialChannel={desktopChat ? desktopChat.channel : conversationView?.kind === "channels" ? conversationView : undefined}
      items={company ? companySessions : generalSessions}
      onUsage={item => setUsageSelection({companyId:company?.id,threadId:item.id,threadName:item.name})}
      companyChannels={company && data ? {company,names,threads:data.threads,onSent:refresh,onReplay:play} : undefined}
      onClose={desktopChat ? undefined : close}
      onSelect={desktopChat && desktop && !detached ? target => desktop.recordChat({ ...scope, ...target }) : undefined}
      onPopOut={desktopChat && !detached ? item => openDesktopConversation({ ...scope, conversationKey:conversationKey(item) }) : undefined}
      onNewChat={desktopChat && !detached ? newChat : undefined}
      workspacePicker={desktopChat && !detached && companies.length > 0 && <select className="desktop-workspace-picker" aria-label="Conversation workspace"
        value={scope.companyId} onChange={event => {
          choose(event.target.value);
          desktop?.openChat({companyId:event.target.value});
        }}>
        <option value={commonCompanyId}>General</option>
        {companies.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>}
      onRun={detached ? undefined : onRun}
      locate={detached ? undefined : locate}/>;

  const startConversation = modal?.kind === "newChat" && <NewChat close={close}
    projectId={project?.id} initialProject={company?.repo ?? (!project ? projectDir || undefined : undefined)}
    room={company && modal.department ? { companyId:company.id, departmentId:modal.department.id, name:modal.department.name } : undefined}
    onStarted={receipt => {
      close();
      if (company && !modal.department) {
        choose(commonCompanyId);
        if (desktopChat) desktop?.openChat({companyId:commonCompanyId});
      } else if (common && project && receipt.projectId !== project.id) {
        setProject(undefined);
        if (desktopChat) desktop?.openChat({companyId:commonCompanyId});
      }
      if (outside && !desktopChat) zoom(false);
      setStarted(receipt);
    }}/>;
  const arrivalPrompt = started && !modal && !chat && <aside className="office-arrival" role="status">
    <button type="button" disabled={!arrival} onClick={() => {
      if (arrival) {
        if (desktopChat) openAgentChat(arrival);
        else open(conversationKey(arrival));
      }
      setStarted(undefined);
    }}>
      <SquarePen size={15}/>{arrival ? "Open chat · " + arrival.name : "Starting conversation…"}
    </button>
    <button type="button" aria-label="Dismiss" onClick={() => setStarted(undefined)}><X size={14}/></button>
  </aside>;
  const conversationDetail = focused && <ActivityDetail key={focused.agentId ?? focused.id} item={focused} onClose={() => open(undefined)}
    onRun={focused.runId && focused.agentId ? () => onRun(focused.runId!,focused.agentId!) : undefined}/>;
  const widgetLayout: OfficeWidgetLayout | undefined = desktop?.mode === "main" && !desktopChat ? {
    widgets, editing: editingWidgets, editorId: widgetEditorId,
  } : undefined;
  const widgetEditButton = widgetLayout && <button type="button" title={editingWidgets ? "Finish editing layout" : "Edit layout"}
    aria-label={editingWidgets ? "Done editing layout" : "Edit layout"} aria-controls={widgetEditorId}
    onClick={() => setEditingWidgets(current => !current)}>
    {editingWidgets ? <Check size={20} aria-hidden="true"/> : <LayoutGrid size={20} aria-hidden="true"/>}
  </button>;
  const usage = usageSelection && <OfficeUsage selection={usageSelection} sessions={activity.data?.items} onClose={() => setUsageSelection(undefined)}/>;
  return <main ref={shell} className="office-shell" data-view={outside ? "building" : "offices"} data-conversations={!!desktopChat}>
    {desktopChat ? <div className="desktop-conversations-view">
      {desktopPending && <p className="desktop-conversations-status" role="status">Loading conversations…</p>}
      {desktopUnavailable && <div className="desktop-conversations-status">
        <p role="status">{invalidWorkspace ? "This workspace is no longer available."
          : offline || history.isError ? "Could not load this conversation." : "This conversation is unavailable."}</p>
        {!detached && <button type="button" onClick={() => desktop?.openChat(scope)}>Browse conversations</button>}
      </div>}
      {conversations}
      {startConversation}
      {arrivalPrompt}
      {conversationDetail}
      {usage}
    </div> : <>
    <City/>
    <OfficeAttention control={browser?.inbox} draggable={desktop?.mode === "main" && window.__AGENT_CONTROL_PLATFORM__ === "macos"}>
      {navigation && <MenuButton label="Machiya" trigger={<Menu size={20}/>} className="office-menu office-navigation" panelClassName="office-popover">
        {navigation}
      </MenuButton>}
      {company && data ? <>
        <MenuButton className="office-menu office-company" panelClassName="office-popover" label={"Company and project · " + company.name}
          trigger={<Building size={20} aria-hidden="true"/>}>
          <strong>{company.name}</strong>
          {company.goal && <p>{company.goal}</p>}
          <p><Folder size={14}/>{company.repo}</p>
          {switcher}
          <button onClick={() => show({kind:"edit",draft:company,title:"Edit company",startAt:0})}><Pencil size={16}/>Edit company</button>
          <button onClick={() => show({kind:"edit",title:"Add department",startAt:company.departments.length,
            draft:{...company,departments:[...company.departments,newDepartment()]}})}><Plus size={16}/>Add department</button>
          <button onClick={() => show({kind:"edit",draft:copyCompany(company),title:"Duplicate into another project",startAt:0})}><CopyPlus size={16}/>Duplicate</button>
          <button onClick={create}><Plus size={16}/>New company</button>
          <button onClick={() => show({kind:"history"})}><History size={16}/>Assignment history</button>
          <button aria-pressed={connections} onClick={() => { if (outside) zoom(false); setConnections(!connections); }}><Network size={16}/>{connections?"Hide":"Show"} connections</button>
        </MenuButton>
        <span className="office-project truncate-start" title={company.repo}>{projectFolderName(company.repo)}</span>
        <div className="office-hud-tools">
          {zoomButton}
          {widgetEditButton}
          {createChat}
          {(connections || replaying) && <button className="office-optout" aria-label="Hide connections" onClick={() => {setConnections(false);setReplay(undefined);}}>
            <Network size={20}/><span>{replaying ? "Replay" : "Connections"}</span><X size={14}/>
          </button>}
          <button aria-label="Channels" title="Channels" onClick={() => show({kind:"channels",from:company.departments[0].id,to:"*"})}>
            <MessagesSquare size={20}/><span>Channels</span>
          </button>
          <button className="office-go" aria-label="Assign work" title={busy.length === company.departments.length ? "All departments are busy" : "Assign work"}
            disabled={offline || busy.length === company.departments.length} onClick={() => show({kind:"assign"})}>
            <SendHorizontal size={20}/><span>Assign work</span>
          </button>
        </div>
      </> : <>
        <MenuButton className="office-menu office-company" panelClassName="office-popover" label="Company and project · Company" trigger={<CompanyIcon/>}>
          <p>Sessions outside your project companies appear here automatically.</p>
          {switcher}
          {!!shared?.projects.length && <>
            <strong>On the floor</strong>
            <div className="office-switch">{shared.projects.map(p =>
              <button key={p.id} onClick={() => outside ? zoom(false, projectWindow(p)) : setProject(p)}>
                {project?.id === p.id ? <Check size={16}/> : <Folder size={16}/>}{p.name}
              </button>)}</div>
          </>}
          <button onClick={showRoster} disabled={!activity.data}><History size={16}/>Sessions and history</button>
          <button disabled={!catalog.data} onClick={create}><Plus size={16}/>New company</button>
        </MenuButton>
        {common && project && <span className="office-project truncate-start" title={project.name}>{project.name}</span>}
        {common && <div className="office-hud-tools">
          {project !== undefined && <button className="office-optout" title="All projects" aria-label="All projects" onClick={() => setProject(undefined)}>
            <X size={20}/><span>All projects</span>
          </button>}
          {zoomButton}
          {widgetEditButton}
          {createChat}
        </div>}
      </>}
    </OfficeAttention>
    <div className="office-scene">
    <OfficeViewport stage={stage} camera={camera} scene={(id ?? commonCompanyId) + (outside ? "/building" : "/floor")} controls={tour.control}>
      {offline && <div role="alert">{directory.error?.message ?? (common ? activity.error?.message : state.error?.message ?? catalog.error?.message) ?? "Office offline"}</div>}
      {!offline && (!directory.data || (common ? !activity.data : !catalog.data || !company)) && <p role="status">Opening offices…</p>}
      {common && shared && activity.data && <>
        <CommonOffice floor={shared} signals={activity.data.sources} project={project} offline={offline} appearances={appearances} outside={outside}
          usageSign={usageSign} widgetLayout={widgetLayout}
          deliveries={freshDeliveries} pauseVisits={!!modal || !!chat}
          enter={target => zoom(false, target)} showRoster={showRoster} open={key => {
            const item = generalSessions.find(session => conversationKey(session) === key);
            if (item) openAgentChat(item);
          }} onNewChat={newChat} onRouter={() => show({kind:"generalChats"})}/>
      </>}
      {company && data && <>
        <div className="office-building" key={company.id}>
          {outside ? <Facade name={company.name} count={company.departments.length} sign={usageSign} widgetLayout={widgetLayout}>
            {company.departments.map(d => room(d))}
          </Facade> :
            <Rooms departments={company.departments} created={createdCompany === company.id} renderRoom={room}>
              {rooms => <OfficeFloor sign={usageSign} floor={floor} widgetLayout={widgetLayout} overlay={<>
                <PaperFlights exchanges={recent} floor={floor}/>
                {connections && <OfficeLines floor={floor} threads={data.threads} recent={recent}
                  label={post=>channelLabel({company,names},post)} onOpen={showChannel}/>}
              </>}>{rooms}</OfficeFloor>}
            </Rooms>}
          <div className="office-radio">
            {outside && !offline ? <LightKey/> : <span data-online={!offline}>
              <i/>{offline ? "Offline" : busy.length ? busy.length + (busy.length === 1 ? " assignment" : " assignments") : "Connected"}
            </span>}
            {notice && <button onClick={() => showChannel(notice)} data-live={recent.some(p => p.id === notice.id)} title="Open conversation">
              {notice.recipientId ? <MessageCircle size={14}/> : <Radio size={16}/>}
              {replaying && <b>Replay</b>}
              <strong>{notice.agentId ? notice.author : "You"}</strong>
              <ArrowRight size={14}/>
              <strong>{notice.recipientId ? names.get(notice.recipientId) ?? "Former member" : channelName(company,notice.to)}</strong>
              <small>{elapsed(notice.createdAt,now)}</small>
            </button>}
          </div>
        </div>
      </>}
    </OfficeViewport>
    {tour.notice}
      {common && shared && activity.data && <>
        {modal?.kind==="directory" && <CommonRoster project={project} snapshot={expanded && history.data ? history.data : activity.data}
          all={expanded && !!history.data} pending={expanded && history.isPending} error={expanded && history.isError}
          onAll={() => expanded ? void history.refetch() : show({kind:"directory",all:true})} open={open} onClose={close}/>}
      </>}
      {company && data && <>
        {modal?.kind==="assign" && catalog.data && <AssignDialog company={company} catalog={catalog.data} departmentId={modal.departmentId} busy={busy} onChange={refresh} onClose={close}/>}
        {modal?.kind==="history" && <TeamHistory company={company} jobs={data.jobs} departmentId={modal.departmentId} onOpen={onRun} onClose={close}/>}
        {modal?.kind==="stop" && <OfficeDialog title="Stop this assignment?" onClose={close}>
          <div className="office-form-body">Active members will be interrupted and later stages will be skipped.
            {stop.error && <p role="alert">{stop.error.message}</p>}
            <button type="button" className="office-btn danger" disabled={stop.isPending} onClick={() => stop.mutate(modal.jobId)}>Stop assignment</button>
          </div>
        </OfficeDialog>}
      </>}
      {conversations}
      {startConversation}
      {arrivalPrompt}
      {conversationDetail}
      {modal?.kind==="edit" && catalog.data && <CompanyEditor initial={modal.draft} title={modal.title} startAt={modal.startAt} catalog={catalog.data} onSaved={saved} onClose={close}/>}
      {usage}
    </div>
    </>}
  </main>;
}
