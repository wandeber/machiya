import { realpathSync } from "node:fs";
import { sameNativePath } from "../core/paths.js";
import { codexNamespace, serviceCodexHome } from "./codex-cli-profiles.js";
import { label } from "../activity/local.js";
import { supervisorState } from "../core/agent-conversation-identity.js";
import type { AgentDefinition } from "../core/agent-definitions.js";
import type { AgentRecord } from "../core/types.js";
import type { SqliteStore } from "../storage/sqlite-store.js";

interface Ownership {
  companyId?: string;
  departmentId?: string;
  botId?: string;
  title?: string;
}

export interface UsageAttribution {
  companies: { id: string; name: string }[];
  departments: { id: string; companyId: string; name: string }[];
  bots: { id: string; companyId: string; departmentId: string; name: string }[];
  identify(sessionId: string, timestamp: number): Ownership;
  resolveThreadId(id: string): string;
}

type DefinitionLabel = Pick<AgentDefinition, "definition_id" | "name">;
type AgentIdentity = Pick<AgentRecord, "agent_id" | "run_id" | "backend" | "unregistered_at" | "created_at" | "title" | "role">;
interface AgentRow extends AgentIdentity {
  nativeId: unknown;
  home: string | null;
  dir: string | null;
  accessAgentId: string | null;
}
interface Room { companyId: string; departmentId: string }
interface Seat extends Room { agentId: string; definitionId: string }
interface JobSeat extends Seat { runId: string; name: string; startedAt: number; finishedAt: number | null }
interface Claim extends Ownership { since: number; until: number }

const roomKey = ({ companyId, departmentId }: Room) => `${companyId}/${departmentId}`;
export const usageBotId = (companyId: string, departmentId: string, definitionId: string) =>
  `${roomKey({ companyId, departmentId })}/${definitionId}`;

function nativeSession(agent: AgentRow, primary: string): string | undefined {
  const { backend } = agent;
  const supervised = backend === "codex-cli" || backend === "pi-rpc";
  const state = supervised ? supervisorState({ ...agent,
    backend_handle: { dir: agent.dir, access_agent_id: agent.accessAgentId ?? undefined }
  }) : undefined;
  const nativeId = backend === "codex-cli" ? state?.thread_id : backend === "pi-rpc" ? state?.session_id : agent.nativeId;
  if (typeof nativeId !== "string" || !nativeId) return undefined;
  const prefix = backend === "opencode-server" ? "openchamber" : backend === "pi-rpc" ? "pi" : "codex";
  const namespace = prefix === "codex" && agent.home && !sameNativePath(agent.home, primary) ? codexNamespace(agent.home) : "";
  return `${prefix}:${namespace}${nativeId}`;
}

function agentWindow(agent: AgentIdentity): Pick<Claim, "since" | "until"> {
  return { since: Date.parse(agent.created_at), until: agent.unregistered_at ? Date.parse(agent.unregistered_at) : Infinity };
}

function index<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function consensus<T>(matches: T[], field: (match: T) => string | undefined): string | undefined {
  const value = matches[0] && field(matches[0]);
  return value && matches.every(match => field(match) === value) ? value : undefined;
}

/** Joins usage to explicit office placements. Select only identity and display metadata from the control database. */
export function readUsageAttribution(store: SqliteStore, definitions: readonly DefinitionLabel[] = []): UsageAttribution {
  return store.transaction(() => {
    const { db } = store;
    const tables = new Set(db.prepare("select name from sqlite_master where type='table'").pluck().all());
    const companies = tables.has("office_companies") ? db.prepare(`select id, json_extract(data, '$.name') as name
      from office_companies order by rowid`).all() as UsageAttribution["companies"] : [];
    const departments = tables.has("office_companies") ? db.prepare(`select c.id as companyId,
      json_extract(d.value, '$.id') as id, json_extract(d.value, '$.name') as name
      from office_companies c, json_each(c.data, '$.departments') d order by c.rowid, d.key`).all() as UsageAttribution["departments"] : [];
    const roster = tables.has("office_companies") ? db.prepare(`select c.id as companyId,
      json_extract(d.value, '$.id') as departmentId, json_extract(m.value, '$.definitionId') as definitionId
      from office_companies c, json_each(c.data, '$.departments') d, json_each(d.value, '$.members') m
      order by c.rowid, d.key, m.key`).all() as (Room & { definitionId: string })[] : [];
    const seats = tables.has("office_sessions") ? db.prepare(`select company_id as companyId, department_id as departmentId,
      definition_id as definitionId, agent_id as agentId from office_sessions`).all() as Seat[] : [];
    const history = tables.has("office_jobs") ? db.prepare(`select j.company_id as companyId, j.department_id as departmentId,
      json_extract(j.data, '$.runId') as runId, j.started as startedAt,
      json_extract(m.value, '$.agentId') as agentId, json_extract(m.value, '$.definitionId') as definitionId,
      json_extract(m.value, '$.name') as name, json_extract(m.value, '$.finishedAt') as finishedAt
      from office_jobs j, json_each(j.data, '$.members') m order by j.started desc`).all() as JobSeat[] : [];
    const placements = tables.has("chat_locations") ? db.prepare(`select identity, company_id as companyId,
      department_id as departmentId from chat_locations`).all() as (Room & { identity: string })[] : [];
    const agents = db.prepare(`select agent_id, run_id, backend, unregistered_at, created_at, title, role,
      case
        when backend = 'opencode-server' then json_extract(backend_handle_json, '$.sessionId')
        when backend = 'codex-subagent' then json_extract(backend_handle_json, '$.native_agent_id')
        when backend in ('codex-session', 'codex-thread') and not coalesce(json_extract(backend_handle_json, '$.remote_session'), 0)
          then json_extract(backend_handle_json, '$.thread_id')
      end as nativeId,
      json_extract(backend_handle_json, '$.codex_account.home') as home,
      json_extract(backend_handle_json, '$.dir') as dir,
      json_extract(backend_handle_json, '$.access_agent_id') as accessAgentId
      from agents where backend in ('codex-cli', 'codex-thread', 'codex-session', 'codex-subagent', 'pi-rpc', 'opencode-server')
      and json_valid(backend_handle_json)`).all() as AgentRow[];

    const companyIds = new Set(companies.map(company => company.id));
    const rooms = new Set(departments.map(({ id, companyId }) => roomKey({ companyId, departmentId: id })));
    const scope = (room: Room): Ownership => rooms.has(roomKey(room))
      ? { companyId: room.companyId, departmentId: room.departmentId }
      : companyIds.has(room.companyId) ? { companyId: room.companyId } : {};
    const definitionNames = new Map(definitions.map(definition => [definition.definition_id, definition.name]));
    const byAgent = new Map(agents.map(agent => [agent.agent_id, agent]));
    const bots = new Map<string, UsageAttribution["bots"][number]>();
    const botNames = new Map<string, string>();
    for (const seat of [...history, ...seats]) {
      const name = "name" in seat ? label(seat.name) : label(byAgent.get(seat.agentId)?.title);
      const id = usageBotId(seat.companyId, seat.departmentId, seat.definitionId);
      if (name && !botNames.has(id)) botNames.set(id, name);
    }
    function membership(seat: Room & { definitionId: string }): Ownership {
      const owner = scope(seat);
      if (!owner.departmentId || !seat.definitionId) return owner;
      const { companyId, departmentId, definitionId } = seat;
      const id = usageBotId(companyId, departmentId, definitionId);
      const name = definitionNames.get(definitionId) || botNames.get(id) || "Configured agent";
      bots.set(id, { id, companyId, departmentId, name });
      return { companyId, departmentId, botId: id };
    }
    for (const seat of roster) membership(seat);

    const aliases = new Map<string, string>();
    const titles = new Map<string, Claim[]>();
    const claims = new Map<string, Claim[]>();
    let primary = serviceCodexHome();
    try { primary = realpathSync(primary); } catch { /* Missing primary home. */ }
    for (const agent of agents) {
      const id = nativeSession(agent, primary);
      if (!id) continue;
      aliases.set(`control:${agent.agent_id}`, id);
      const title = label(agent.title);
      if (title && agent.role !== "observer") index(titles, id, { ...agentWindow(agent), title });
    }
    function resolveThreadId(id: string): string {
      if (id.startsWith("codex-cli:")) return `codex:${id.slice("codex-cli:".length)}`;
      return aliases.get(id) ?? id;
    }
    for (const seat of seats) {
      const agent = byAgent.get(seat.agentId);
      const id = aliases.get(`control:${seat.agentId}`);
      if (agent && id) index(claims, id, { ...agentWindow(agent), ...membership(seat) });
    }
    // The historical reservation can recover an overwritten seat, but a
    // finished job cannot establish ownership of later turns in that thread.
    for (const seat of history) {
      const agent = byAgent.get(seat.agentId);
      const id = aliases.get(`control:${seat.agentId}`);
      if (!agent || !id || agent.run_id !== seat.runId) continue;
      const window = agentWindow(agent);
      index(claims, id, { ...membership(seat), since: Math.max(window.since, seat.startedAt),
        until: Math.min(window.until, seat.finishedAt ?? Infinity) });
    }
    for (const placement of placements) {
      const { identity } = placement;
      if (!rooms.has(roomKey(placement))) continue;
      // Direct native placements are recorded when the session is created. A
      // managed guest instead inherits the registration bounds of its alias.
      const isManaged = identity.startsWith("control:");
      const agent = isManaged ? byAgent.get(identity.slice("control:".length)) : undefined;
      if (isManaged && !agent) continue;
      const id = resolveThreadId(identity);
      index(claims, id, { ...scope(placement), ...(agent ? agentWindow(agent) : { since: -Infinity, until: Infinity }) });
    }
    const active = (rows: Claim[] | undefined, timestamp: number) => rows?.filter(row => timestamp >= row.since && timestamp <= row.until) ?? [];
    return { companies, departments, bots: [...bots.values()], resolveThreadId, identify(sessionId, timestamp) {
      if (!Number.isFinite(timestamp)) return {};
      const id = resolveThreadId(sessionId);
      const candidates = active(claims.get(id), timestamp);
      const companyId = consensus(candidates, claim => claim.companyId);
      const departmentId = companyId && consensus(candidates, claim => claim.departmentId);
      const botId = departmentId && consensus(candidates, claim => claim.botId);
      const title = consensus(active(titles.get(id), timestamp), claim => claim.title);
      return { ...(companyId && { companyId }), ...(departmentId && { departmentId }), ...(botId && { botId }), ...(title && { title }) };
    } };
  });
}
