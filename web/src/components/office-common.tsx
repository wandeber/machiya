import { History, Search } from "lucide-react";
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { activityTree, conversationKey, sourceNames, type ActivityDelivery, type ActivitySnapshot, type ActivitySource } from "@/lib/activity";
import { activityProjectId, commonOffice, departmentSignal, type OfficeProject } from "@/lib/office";
import { Team as ActivityTeam } from "./activity-shell";
import { DepartmentWindow, Facade, LightKey, OfficeFloor } from "./office-exterior";
import { OfficeDialog } from "./office-forms";
import { OfficeScene, type SceneMember } from "./office-scene";
import type { OfficeWidgetLayout } from "./office-widgets";

const sources: ActivitySource[] = ["codex", "codex-cli", "pi", "openchamber", "control"];

export const projectWindow = (project: OfficeProject) => "project/" + project.id;

export function CommonOffice({ floor, signals, project, offline, outside, enter, showRoster, open, appearances, onNewChat, onRouter, deliveries, pauseVisits, usageSign, widgetLayout }: {
  floor: ReturnType<typeof commonOffice>; signals: ActivitySnapshot["sources"]; project?: OfficeProject;
  offline: boolean; outside: boolean; enter: (target: string) => void; showRoster: () => void;
  open: (id: string) => void; appearances?: Record<string, string>; onNewChat?: () => void; onRouter: () => void;
  deliveries?: ActivityDelivery[]; pauseVisits?: boolean;
  usageSign: ReactNode; widgetLayout?: OfficeWidgetLayout;
}) {
  const members = useMemo(() => floor.present.filter(({item}) => !project || activityProjectId(item) === project.id)
    .map<SceneMember>(({item, parent, state}) => ({
    definitionId: conversationKey(item),
    conversationId: item.id,
    name: item.name || sourceNames[item.source],
    state: offline ? "unknown" : state, model: item.model,
    tasks: offline ? undefined : item.tasks,
    goalActive: !offline && item.goalActive,
    voiceActive: !offline && item.voiceActive,
    questionPending: !offline && item.questionPending,
    session: { source: item.source, project: item.project, parent },
    appearance: item.definitionId ? appearances?.[item.definitionId] : undefined,
  })), [floor, project, offline, appearances]);
  const signal = departmentSignal(members.map(m => m.state), undefined, offline);
  const title = project?.name ?? "General";
  const room = project ? projectWindow(project) : "general";
  const windows = floor.projects;
  return <section className="office-building office-common">
    {outside ? <Facade name="Company" count={windows.length || 1} sign={usageSign} widgetLayout={widgetLayout}>
      {windows.length ? windows.map(group => <DepartmentWindow key={group.id} id={projectWindow(group)}
        name={group.name} project onEnter={enter} questionPending={!offline && group.questionPending}
        signal={departmentSignal(group.states, undefined, offline)}/>)
        : <DepartmentWindow id="general" name="General" signal={signal} onEnter={enter}/>}
    </Facade> :
      <OfficeFloor sign={usageSign} widgetLayout={widgetLayout}>
        <article key={room} className="office-room" data-department={room} aria-label={title}>
          <div className="office-sign">
            <button type="button" onClick={showRoster} aria-label={title + " · Sessions and history"} title="Sessions and history">
              <strong className="truncate-start" title={title}>{title}</strong>
              <span data-active={signal.working > 0} data-waiting={signal.waiting} title={signal.caption}>
                <i/>{signal.waiting && !signal.working ? "Waiting" : signal.caption}
              </span>
              <History size={16}/>
            </button>
          </div>
          <OfficeScene theme="gallery" onRouter={onRouter} routerLabel={"Open " + title + " conversations"}
            members={members} deliveries={deliveries} pauseVisits={offline || pauseVisits} onSelect={open} onNewChat={onNewChat}/>
        </article>
      </OfficeFloor>}
    <div className="office-radio office-sources">
      {outside && !offline ? <LightKey/> : sources.map(source => {
        const status = offline ? "unavailable" : signals[source];
        if (source === "control" && !members.some(m => m.session?.source === "control")) return null;
        return <span key={source} data-online={status !== "unavailable"} title={sourceNames[source] + " · " + status}>
          <i aria-hidden="true"/>{sourceNames[source]}{status === "unavailable" && <span className="sr-only"> offline</span>}
        </span>;
      })}
    </div>
    {!members.length && !offline && <p className="office-quiet">New sessions appear here automatically.</p>}
  </section>;
}

export function CommonRoster({ snapshot, project, all, pending, error, onAll, onClose, open }: {
  snapshot: ActivitySnapshot; all: boolean; pending: boolean; error: boolean;
  project?: OfficeProject;
  onAll: () => void; onClose: () => void; open: (id: string) => void;
}) {
  const [query, search] = useState("");
  const [limit, setLimit] = useState(30);
  const recent = useMemo(() => commonOffice(snapshot.items, snapshot.observedAt).sessions
    .filter(item => !project || activityProjectId(item) === project.id), [snapshot, project]);
  const roots = useMemo(() => activityTree(recent, null, query, undefined, all), [recent, query, all]);
  return <OfficeDialog title={(project?.name ?? "General") + " · Sessions"} onClose={onClose} className="office-roster">
    <div className="office-form-body">
      <label className="office-row">
        <Search size={16}/>
        <input type="search" autoFocus aria-label="Find a session" placeholder="Search by name, project or source"
          value={query} onChange={event => { search(event.target.value); setLimit(30); }}/>
      </label>
      <small>Unassigned conversations · {all ? "All history" : "Last 7 days and active sessions"}</small>
      <div className="history-list">
        {roots.slice(0, limit).map(root => <ActivityTeam key={root.item.id} branch={root} compact now={snapshot.observedAt} onOpen={open}/>)}
        {!roots.length && <div className="activity-empty">No matching sessions.</div>}
      </div>
      {roots.length > limit && <button className="office-btn" onClick={() => setLimit(limit + 30)}>Show more</button>}
      {error && <span role="alert">History is temporarily unavailable.</span>}
      {!all && <button className="office-text-btn" disabled={pending} onClick={onAll}><History size={15}/>
        {pending ? "Loading…" : "Show all history"}
      </button>}
    </div>
  </OfficeDialog>;
}
