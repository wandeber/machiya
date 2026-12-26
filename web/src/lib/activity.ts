import type { ActivityItem, ActivitySource, ActivityState } from "../../../mcp/agent-control/src/activity/types";
export type { ActivityDelivery, ActivityItem, ActivityPage, ActivitySnapshot, ActivitySource, ActivityState, ActivityTask, NativeQuestionGroup } from "../../../mcp/agent-control/src/activity/types";

export const sourceNames = { codex: "Codex", "codex-cli": "Codex CLI", pi: "Pi", openchamber: "OpenChamber", control: "Machiya" };
export const stateNames = { working: "Working", waiting: "Waiting", quota: "Waiting for quota", queued: "Queued", completed: "Completed", failed: "Failed", stopped: "Stopped", paused: "Paused", unknown: "No signal" };

export function activitySourceLabel(item: Pick<ActivityItem, "source" | "codexProfile">) {
  const source = sourceNames[item.source];
  return item.codexProfile ? `${source} · ${item.codexProfile}` : source;
}

export interface ActivityBranch {
  item: ActivityItem;
  children: ActivityBranch[];
  matches: boolean;
  active: number;
  count: number;
  latest: number;
}

// A supervisor exists before its native session does. Keep the same seat,
// draft and dialog when the first event supplies the permanent thread ID.
export const conversationKey = (item: ActivityItem) => item.agentId ? "control:" + item.agentId : item.id;

/** Activity and Conversations accept both the native ID copied from a chat
 * and the stable key used in a managed conversation's window URL. */
export function conversationFilter(search: string) {
  const terms = search.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return (item: ActivityItem) => {
    if (!terms.length) return true;
    const text = [item.id, conversationKey(item), item.name, item.project, item.model, item.source,
      activitySourceLabel(item), item.withdrawnAt ? "Dismissed" : stateNames[item.state]].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  };
}

export function isCurrent(state: ActivityState) {
  return state === "quota" || state === "working" || state === "waiting" || state === "queued";
}

/** Filters keep ancestors for context, but never count them as extra matches. */
export function activityTree(items: ActivityItem[], source: ActivitySource | null, search: string, state?: ActivityState, includeWithdrawn = false) {
  const index = new Map(items.map(item => [item.id, item]));
  const branches = new Map<string, ActivityBranch>();
  const visiting = new Set<string>();
  const roots: ActivityBranch[] = [];
  const matches = conversationFilter(search);
  function include(item: ActivityItem): ActivityBranch {
    const existing = branches.get(item.id);
    if (existing) return existing;
    const branch: ActivityBranch = { item, children: [], matches: false, active: 0, count: 0, latest: 0 };
    branches.set(item.id, branch);
    visiting.add(item.id);
    const candidate = item.parentId && !visiting.has(item.parentId) ? index.get(item.parentId) : undefined;
    const parent = candidate && (includeWithdrawn || !candidate.withdrawnAt) ? candidate : undefined;
    if (parent) include(parent).children.push(branch);
    else roots.push(branch);
    visiting.delete(item.id);
    return branch;
  }
  for (const item of items) {
    if (!includeWithdrawn && item.withdrawnAt) continue;
    if ((source && item.source !== source) || (state && item.state !== state)) continue;
    if (!matches(item)) continue;
    include(item).matches = true;
  }
  function summarize(group: ActivityBranch[]) {
    for (const node of group) {
      if (node.matches) {
        node.count = 1;
        node.active = Number(isCurrent(node.item.state));
        node.latest = node.item.updatedAt;
      }
      summarize(node.children);
      for (const child of node.children) {
        node.active += child.active;
        node.count += child.count;
        node.latest = Math.max(node.latest, child.latest);
      }
    }
    // Keep active desks in place while their heartbeats alternate.
    group.sort((a, b) => Number(!!b.active) - Number(!!a.active) ||
      (a.active ? 0 : b.latest - a.latest) || a.item.id.localeCompare(b.item.id));
  }
  summarize(roots);
  return roots;
}

export function elapsed(updated: number, now: number) {
  const seconds = Math.max(0, Math.floor((now - updated) / 1000));
  return seconds < 10 ? "Just now" : seconds < 60 ? `${seconds}s ago` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ago`
    : seconds < 86400 ? `${Math.floor(seconds / 3600)}h ago` : `${Math.floor(seconds / 86400)}d ago`;
}

export function activityMessagesPath(id: string, before?: number) {
  const query = new URLSearchParams({ id, tools: "1" });
  if (before !== undefined) query.set("before", String(before));
  return `/messages?${query}`;
}
