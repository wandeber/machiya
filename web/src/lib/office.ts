import type { Assignment, Company, Department, OfficePost, OfficeSession, Seat } from "../../../mcp/agent-control/src/office-types";
import { agentDefinitionHttp } from "./api";
import { activityTree, isCurrent, type ActivityBranch, type ActivityItem, type ActivityState } from "./activity";

export type { Assignment, Company, Department, OfficePost, OfficeSession, Seat };

// Keep the full native path for the service, which validates the folder on disk.
export function projectDirectory(value: string) {
  const path = value.trim();
  return /^(?:\/|[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(path) ? path : "";
}

export function projectFolderName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

export function projectFolderExample() {
  return typeof window !== "undefined" && window.__AGENT_CONTROL_PLATFORM__ === "windows"
    ? "C:\\Projects\\my-app" : "/Users/me/projects/my-app";
}

export type ThreadSummary = Omit<OfficePost,"text">;
export type Channel = Pick<OfficePost,"from"|"to"|"definitionId"|"recipientId">;
export type CompanyDraft = Omit<Company,"id"|"revision"> & {id?:string; revision?:number};
export interface OfficeState {
  company: Company;
  jobs: Assignment[];
  sessions: OfficeSession[];
  threads: ThreadSummary[];
  recentPosts?: ThreadSummary[];
  pendingMail?: { departmentId: string; definitionId: string; postId: number; count: number }[];
}
export const office = <T>(path: string, input?: unknown) =>
  agentDefinitionHttp<T>("/api/control/office" + path, input === undefined
    ? {cache:"no-store"} : {method:"POST",body:JSON.stringify(input)});

export const commonCompanyId = "company";
export const deskPauseMs = 6000;
export interface OfficeProject { id: string; name: string }
export const activityProjectId = (item: ActivityItem) => item.projectId ?? item.project;

/** Unassigned sessions share one floor, including their native descendants.
 * Historical conversations stay in the directory after their coffee break. */
export function commonOffice(items: ActivityItem[], now: number) {
  const sessions: ActivityItem[] = [];
  const present: { item: ActivityItem; parent?: string; state: ActivityState | "idle" }[] = [];
  function visit({item, children}: ActivityBranch, parent?: ActivityItem): boolean {
    if (item.inOffice) return false;
    if (!item.project && parent?.project) item = { ...item, project: parent.project, projectId: parent.projectId };
    sessions.push(item);
    let activeChild = false;
    for (const child of children) {
      if (visit(child, item.withdrawnAt ? undefined : item)) activeChild = true;
    }
    if (item.withdrawnAt) return activeChild;
    const age = now - item.updatedAt;
    if (!activeChild && !item.voiceActive && !item.questionPending && !isCurrent(item.state) && age > 10 * 60_000) return false;
    const resting = age > deskPauseMs && ["completed", "stopped", "failed"].includes(item.state);
    present.push({ item, parent: parent?.name, state: resting ? "idle" : item.state });
    return true;
  }
  for (const root of activityTree(items, null, "", undefined, true)) visit(root);
  const groups = new Map<string, OfficeProject & { states: (ActivityState | "idle")[]; questionPending?: boolean }>();
  for (const { item, state } of present) {
    const id = activityProjectId(item);
    if (!groups.has(id)) groups.set(id, { id, name: item.project || "No project", states: [] });
    const group = groups.get(id)!;
    group.states.push(state);
    if (item.questionPending) group.questionPending = true;
  }
  const projects = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { sessions, present, projects };
}

export function officePose(status?: Seat["status"]): ActivityState | "idle" {
  switch (status) {
    case "planned": case "queued": return "queued";
    case "starting": case "running": return "working";
    case "blocked": case "waiting_for_input": return "waiting";
    case "waiting_for_quota": return "quota";
    case "unknown": case "stopping": return "unknown";
    case "failed": case "stopped": case "completed": return status;
    default: return "idle";
  }
}

export type DepartmentSignal = {
  status: ActivityState | "idle";
  caption: string;
  working: number;
  waiting: boolean;
};

// A blocked worker and an active teammate are independent signals. Completed
// jobs remain in history without keeping a window lit indefinitely.
export function departmentSignal(
  states: (ActivityState | "idle")[],
  job?: Assignment["status"],
  offline = false,
): DepartmentSignal {
  if (offline) return { status: "unknown", caption: "Offline", working: 0, waiting: false };
  const working = states.filter(state => state === "working").length;
  const waiting = states.includes("waiting");
  if (waiting) return { status: "waiting", caption: working ? working + " working · Waiting" : "Waiting for input", working, waiting };
  if (states.includes("quota")) return { status: "quota", caption: "Waiting for quota", working, waiting };
  if (working) return { status: "working", caption: working + " working", working, waiting };
  if (states.includes("queued")) return { status: "queued", caption: "Queued", working, waiting };
  if (states.includes("paused")) return { status: "paused", caption: "Paused", working, waiting };
  if (job === "failed" || job === "interrupted" || states.includes("failed")) {
    return { status: "failed", caption: job === "interrupted" ? "Interrupted" : "Failed", working, waiting };
  }
  if (states.includes("unknown")) return { status: "unknown", caption: "No signal", working, waiting };
  if (job === "running") return { status: "queued", caption: "In progress", working, waiting };
  return { status: "idle", caption: job === "completed" ? "Completed" : job === "stopped" ? "Stopped" : "At rest", working, waiting };
}

export function newDepartment(): Department {
  return {id:crypto.randomUUID(),name:"",goal:"",leadId:"",members:[]};
}

export function copyCompany(company: Company): CompanyDraft {
  return {name:company.name, goal:company.goal, repo:"",
    departments:company.departments.map(d => ({...d, id:crypto.randomUUID()}))};
}
