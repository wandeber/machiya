import { defaultAgentName } from "../agent-names.js";
import { homedir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { join } from "node:path";
import type { AgentRecord } from "../core/types.js";
import { isPublic, jsonRecord, label, localDb, orderedMessages, publicMessage, recentSignal, record, type Observation } from "./local.js";
import { activityTool, mergeActivityTools } from "./tool-messages.js";
import type Database from "../storage/database.js";
import { openCodeTaskReader } from "./opencode-tasks.js";
import { DELIVERY_WINDOW_MS, type ActivityDelivery, type ActivityState } from "./types.js";

interface Session {
  id: string;
  parent_id?: string;
  directory: string;
  title?: string;
  model?: string;
  provider?: string;
  time_updated: number;
  time_idle?: number;
  time_busy?: number;
  time_suspended?: number;
  idle_outcome?: string;
  chamber_goal_active?: number;
  opencode_goal_active?: number;
  agentId?: string;
  runId?: string;
}

type LiveSession = Pick<Observation, "state" | "questionPending">;

// OpenCode 1 lists requests per server and project. Only poll the loopback
// endpoint that launched a live worker, never a URL inferred from chat data.
export async function openCodeQuestionAgents(agents: AgentRecord[]) {
  const projects = new Map<string, Map<string, string>>();
  for (const agent of agents) {
    if (agent.backend !== "opencode-server" || agent.unregistered_at ||
        !["running", "waiting_for_input", "blocked"].includes(agent.status)) continue;
    const { server, sessionId, repoDir } = agent.backend_handle ?? {};
    if (typeof server !== "string" || typeof sessionId !== "string" || !sessionId ||
        !agent.repo_dir || repoDir !== agent.repo_dir || !URL.canParse(server)) continue;
    const url = new URL(server);
    if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
        !url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) continue;
    url.pathname = "/question";
    url.searchParams.set("directory", agent.repo_dir);
    if (!projects.has(url.href)) projects.set(url.href, new Map());
    projects.get(url.href)!.set(sessionId, agent.agent_id);
  }
  const pending = new Set<string>();
  await Promise.all([...projects].map(async ([url, sessions]) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1200), redirect: "error" });
      if (!response.ok) return;
      const requests = await response.json();
      if (!Array.isArray(requests)) return;
      for (const request of requests) {
        const owner = sessions.get(request?.sessionID);
        if (owner && Array.isArray(request.questions) && request.questions.length) pending.add(owner);
      }
    } catch { /* Missing server or unsupported API. */ }
  }));
  return pending;
}

async function liveSessions(): Promise<Map<string, LiveSession>> {
  const port = Number(process.env.AGENT_CONTROL_OPENCHAMBER_PORT ?? 57123);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("OpenChamber API disabled.");
  const signal = AbortSignal.timeout(1200);
  const read = async (path: string) => {
    const response = await fetch(`http://localhost:${port}/api/session/${path}`, { signal, redirect: "error" });
    if (!response.ok) throw new Error("OpenChamber unavailable.");
    return (await response.json() as { data: unknown }).data;
  };
  const data = await read("active");
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("No session activity map.");
  const active = new Map<string, LiveSession>();
  await Promise.all(Object.entries(data).map(async ([id, status]) => {
    if (!/^ses[a-zA-Z0-9_-]+$/.test(id) || status?.type !== "running") return;
    const [forms, permissions] = await Promise.all(["form", "permission"].map(kind => read(`${id}/${kind}`).catch(() => null)));
    const questionPending = Array.isArray(forms) && forms.length > 0;
    active.set(id, { state: questionPending || (Array.isArray(permissions) && permissions.length) ? "waiting" : "working",
      questionPending: questionPending || undefined });
  }));
  return active;
}

interface MessageRow { id: string; cursor: number; role: "assistant" | "user"; data: string }
interface PartRow { type: string; data: string }

function openCodeTool(part: Record<string, unknown>, id: string) {
  const state = record(part.state);
  if (part.type !== "tool" || !state || !isPublic(state)) return [];
  const callId = part.callID ?? part.callId ?? part.id;
  const input = state.input;
  return [activityTool({ name: part.tool ?? part.name, type: "Tool", status: state.status,
    command: record(input)?.command, input, output: state.output ?? state.content, error: state.error },
    typeof callId === "string" && callId ? callId : id)];
}

function messages(path: string, id: string, v2: boolean, before?: number, includeTools = false, includeReferences = false) {
  const db = localDb(path);
  try {
    const rows = db.prepare(v2
      ? `select id, seq as cursor, type as role, data from session_message
          where session_id=? and seq < ? and type in ('assistant','user') order by seq desc limit 81`
      : `select id, rowid as cursor, json_extract(data,'$.role') as role, data from message
          where session_id=? and rowid < ? and json_extract(data,'$.role') in ('assistant','user') order by rowid desc limit 81`
    ).all(id, before ?? Number.MAX_SAFE_INTEGER) as MessageRow[];
    const types = includeTools ? "'text','tool'" : "'text'";
    const hasParts = !v2 || !!db.prepare("select 1 from sqlite_master where type='table' and name='session_part'").get();
    const parts = hasParts ? db.prepare(v2
      ? `select type, data from session_part where message_id=? and type in (${types}) order by ordinal`
      : `select json_extract(data,'$.type') as type, data from part
          where message_id=? and json_extract(data,'$.type') in (${types}) order by id`
    ) : undefined;
    const messages = rows.slice(0, 80).reverse().flatMap(row => {
      const message = jsonRecord(row.data);
      if (!message || !isPublic(message)) return [];
      if (v2 && row.role === "user" && typeof message.text === "string") {
        const input = publicMessage(row.role, message.text);
        if (includeReferences && input[0]) input[0].metadata = { messageId: row.id };
        return input;
      }
      const stored = ((parts?.all(row.id) ?? []) as PartRow[]).flatMap(part => {
        const value = jsonRecord(part.data);
        return value ? [{ ...value, type: part.type }] : [];
      });
      // Migrated messages store their parts inline. New messages store them in ordinal order.
      const content = stored.length ? stored : Array.isArray(message.content) ? message.content : [];
      if (includeTools && row.role === "assistant") {
        return orderedMessages(row.role, content, (part, position) => openCodeTool(part, `${row.id}:${position}`));
      }
      const phase = message.finish === "stop" ? "final" : message.finish === "tool-calls" ? "commentary" : undefined;
      const output = publicMessage(row.role, content, includeReferences ? phase : undefined);
      if (includeReferences && output[0]) output[0].metadata = { messageId: row.id, parentId: message.parentID };
      return output;
    });
    return { messages: includeTools ? mergeActivityTools(messages) : messages,
      before: rows.length > 80 ? rows[79].cursor : undefined };
  } finally { db.close(); }
}

interface LastMessage { finish?: string; outcome?: string; error?: string; updated: number }

function persistedState(row: Session, latest: LastMessage | undefined, now: number): ActivityState {
  if (row.time_suspended && row.time_suspended > (row.time_idle ?? 0)) return "waiting";
  if (row.time_busy && row.time_busy > (row.time_idle ?? 0)) {
    return recentSignal(Math.max(row.time_busy, latest?.updated ?? 0), now);
  }
  const outcome = row.idle_outcome ?? latest?.outcome;
  if (outcome === "interrupted" || latest?.error === "aborted" || latest?.error === "MessageAbortedError") return "stopped";
  if (outcome === "failed" || latest?.error) return "failed";
  if (outcome === "succeeded" || latest?.finish === "stop") return "completed";
  return latest ? recentSignal(latest.updated, now) : "unknown";
}

export async function openChamberActivity(now: number, since: number, only?: string) {
  const path = process.env.AGENT_CONTROL_OPENCODE_DB ??
    join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opencode.db");
  const live = await liveSessions().catch(() => null);
  const items = new Map<string, Observation>();
  // The API can announce a new session before OpenCode commits its first row.
  for (const [id, status] of live ?? []) {
    if (only && id !== only) continue;
    items.set(id, { id: `openchamber:${id}`, source: "openchamber", ...status, updatedAt: now,
      name: defaultAgentName(id) });
  }
  let deliveries: ActivityDelivery[] = [];
  try {
    const indexed = await indexedSessions(path, live, now, since, only);
    for (const [id, item] of indexed.items) items.set(id, item);
    deliveries = indexed.deliveries;
  } catch (error) {
    if (!live) throw error;
  }
  return { items: [...items.values()], deliveries, signal: live ? "connected" as const : "local" as const };
}

// OpenCode 2 stores native Goal state separately from OpenChamber's session
// metadata. Its KV plugin namespace uses four hex digits per code unit.
const opencodeGoalPrefix = "plugin:" +
  Array.from("opencode.goal", char => char.charCodeAt(0).toString(16).padStart(4, "0")).join("") + ":session:";

async function indexedSessions(path: string, live: Map<string, LiveSession> | null, now: number, since: number, only?: string) {
  const db = localDb(path);
  try {
    const v2 = !!db.prepare("select 1 from sqlite_master where type='table' and name='session_v2'").get();
    const table = v2 ? "session_v2" : "session";
    const hasMetadata = (db.pragma(`table_info(${table})`) as { name: string }[]).some(column => column.name === "metadata");
    const hasPluginStorage = v2 && !!db.prepare("select 1 from sqlite_master where type='table' and name='kv'").get();
    const rows = db.prepare(`select id, parent_id, title, directory, time_updated,
      case when json_valid(model) then json_extract(model,'$.id') end as model,
      case when json_valid(model) then json_extract(model,'$.providerID') end as provider,
      ${hasMetadata ? "case when json_valid(metadata) then json_extract(metadata,'$.openchamber.goal.status')='active' end" : "null"} as chamber_goal_active,
      ${hasPluginStorage ? `(select case when json_valid(value) then json_extract(value,'$.status')='active' end
        from kv where key=? || s.id)` : "null"} as opencode_goal_active,
      ${v2 ? `time_idle, time_busy, time_suspended, idle_outcome,
        case when json_valid(metadata) then json_extract(metadata,'$.agentControlAgentId') end as agentId,
        case when json_valid(metadata) then json_extract(metadata,'$.agentControlRunId') end as runId` : "null as time_busy"}
      from ${table} s where time_archived is null${only ? " and id=?" : ""}`)
      .all(...(hasPluginStorage ? [opencodeGoalPrefix] : []), ...(only ? [only] : [])) as Session[];
    const last = db.prepare(v2
      ? `select json_extract(data,'$.outcome') as outcome, json_extract(data,'$.finish') as finish, json_extract(data,'$.error.type') as error,
          time_updated as updated from session_message where session_id=? and type in ('assistant','user','idle') order by seq desc limit 1`
      : `select json_extract(data,'$.finish') as finish, json_extract(data,'$.error.name') as error,
          time_updated as updated from message where session_id=? order by time_created desc, id desc limit 1`);
    const readTasks = only ? undefined : openCodeTaskReader(db, v2);
    const sessions = new Map(rows.map(row => [row.id, row]));
    const items = new Map<string, Observation>();
    function visit(row: Session) {
      if (items.has(row.id)) return;
      const latest = last.get(row.id) as LastMessage | undefined;
      items.set(row.id, {
        id: `openchamber:${row.id}`, source: "openchamber",
        parentId: row.parent_id ? `openchamber:${row.parent_id}` : undefined,
        name: label(row.title) || defaultAgentName(row.id), model: label(row.model) || undefined, provider: label(row.provider) || undefined,
        directory: row.directory, updatedAt: Math.max(row.time_updated, latest?.updated ?? 0, row.time_busy ?? 0, row.time_idle ?? 0),
        ...(live?.get(row.id) ?? { state: persistedState(row, latest, now) }),
        goalActive: (row.chamber_goal_active === 1 || row.opencode_goal_active === 1) || undefined,
        tasks: readTasks?.(row.id),
        agentId: row.agentId ?? undefined, runId: row.runId ?? undefined,
        messages: (before, includeTools, refs) => messages(path, row.id, v2, before, includeTools, refs)
      });
      const parent = row.parent_id && sessions.get(row.parent_id);
      if (parent) visit(parent);
    }
    let deadline = performance.now() + 16;
    for (const row of rows) {
      if (row.time_updated < since && !live?.has(row.id)) continue;
      visit(row);
      if (performance.now() >= deadline) {
        await setImmediate();
        deadline = performance.now() + 16;
      }
    }
    const deliveries = only ? [] : v2 ? openChamberDeliveries(db, now) : legacyOpenCodeInputs(db, now, items.values());
    return { items, deliveries };
  } finally { db.close(); }
}

export function openChamberDeliveries(db: Database.Database, now: number): ActivityDelivery[] {
  // Match OpenCode’s persisted child result against its parent session. User
  // text and an item that remains in session_inbox cannot confirm delivery.
  try {
    const rows = db.prepare(`select m.id, m.session_id, m.time_created, child.id as child_id
      from session_message m join session_v2 child
        on child.id=json_extract(m.data, '$.metadata.childID') and child.parent_id=m.session_id
      where m.type='synthetic' and m.time_created between ? and ?
        and json_extract(m.data, '$.metadata.source')='subagent'
        and json_extract(m.data, '$.metadata.state')='completed'`).all(now - DELIVERY_WINDOW_MS, now) as
        { id: string; session_id: string; child_id: string; time_created: number }[];
    const direct = db.prepare(`select id, session_id, time_created from session_message
      where type='user' and time_created between ? and ?`).all(now - DELIVERY_WINDOW_MS, now) as OpenCodeInput[];
    return [...direct.map(openCodeInput), ...rows.map(row => ({ id: `openchamber-delivery:${row.session_id}:${row.id}`,
      from: `openchamber:${row.child_id}`, to: `openchamber:${row.session_id}`, observedAt: row.time_created }))];
  } catch {
    return []; // The legacy message projection has no compatible delivery metadata.
  }
}

interface OpenCodeInput { id: string; session_id: string; time_created: number }

function openCodeInput(row: OpenCodeInput): ActivityDelivery {
  return { id: `openchamber-input:${row.session_id}:${row.id}`, to: `openchamber:${row.session_id}`, observedAt: row.time_created };
}

function legacyOpenCodeInputs(db: Database.Database, now: number, sessions: Iterable<Observation>): ActivityDelivery[] {
  try {
    const inputs = db.prepare(`select id, session_id, time_created from message
      where session_id=? and time_created between ? and ? and json_extract(data, '$.role')='user'`);
    const recent = [...sessions].filter(item => item.updatedAt >= now - DELIVERY_WINDOW_MS || item.state === "working");
    return recent.flatMap(session => (inputs.all(session.id.slice("openchamber:".length), now - DELIVERY_WINDOW_MS, now) as OpenCodeInput[])
      .map(openCodeInput));
  } catch { return []; }
}
