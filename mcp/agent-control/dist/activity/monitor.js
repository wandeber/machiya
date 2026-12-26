import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { codexQuotaWait } from "../usage/codex-quota-policy.js";
import { boundAccount } from "../adapters/codex-account.js";
import { inspectSessionControl } from "../adapters/session-control.js";
import { remoteSession } from "../adapters/codex-socket.js";
import { codexNamespace, serviceCodexHome } from "../usage/codex-cli-profiles.js";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { agentConversationThreadId, supervisorState } from "../core/agent-conversation-identity.js";
import { agentRuntimePath, defaultControlHome, sameNativePath } from "../core/paths.js";
import { activeCodexVoiceThreads } from "../adapters/codex-voice-presence.js";
import { NativeInbox } from "../core/native-inbox.js";
import { attachedMessages, codexActiveGoalItems, codexActivity, codexActivityHomes } from "./codex.js";
import { label, recentSignal, record } from "./local.js";
import { openChamberActivity, openCodeQuestionAgents } from "./openchamber.js";
import { piActivity, piMessages } from "./pi.js";
import { DELIVERY_WINDOW_MS } from "./types.js";
import { activityConversationId, activityHasPendingWork, activityIsActive, activityIsInactive, activityReturnedWithNewWork, ActivityPresenceError } from "./presence.js";
function controllerState(status, updated, now) {
    switch (status) {
        case "starting":
        case "running":
        case "stopping": return recentSignal(updated, now);
        case "planned": return "unknown";
        case "queued": return "queued";
        case "blocked":
        case "waiting_for_input": return "waiting";
        case "waiting_for_quota": return "quota";
        case "completed":
        case "stopped":
        case "failed": return status;
        default: return "unknown";
    }
}
export function managed(agent, now, openChamberId) {
    const supervisor = agent.backend === "codex-cli" || agent.backend === "pi-rpc" ? supervisorState(agent) : null;
    const source = agent.backend === "pi-rpc" ? "pi" : agent.backend === "opencode-server" ? "openchamber"
        : agent.backend === "codex-cli" ? "codex-cli" : agent.backend.startsWith("codex-") ? "codex" : "control";
    const native = source === "openchamber" ? agent.backend_handle?.sessionId
        : source === "pi" ? supervisor?.session_id
            : source === "codex-cli" ? supervisor?.thread_id : agentConversationThreadId(agent);
    const account = boundAccount(agent.backend_handle);
    let namespace = "";
    if (agent.backend === "codex-session" && agent.backend_handle && remoteSession(agent.backend_handle)) {
        // A remote attachment must never inherit the transcript or writer of
        // an unrelated local conversation with the same native UUID.
        const endpoint = agent.backend_handle.app_server_url ?? process.env.CODEX_APP_SERVER_URL ?? process.env.CODEX_APP_SERVER ?? "unix://";
        const profile = agent.backend_handle.auth_token_file ?? process.env.CODEX_APP_SERVER_AUTH_TOKEN_FILE;
        namespace = "remote:" + createHash("sha256").update(JSON.stringify([endpoint, profile])).digest("hex").slice(0, 24) + ":";
    }
    else if (account) {
        let primary = serviceCodexHome();
        try {
            primary = realpathSync(primary);
        }
        catch { /* Missing primary home. */ }
        if (!sameNativePath(account.home, primary))
            namespace = codexNamespace(account.home);
    }
    const identity = typeof native === "string" && native ? `${source === "codex-cli" ? "codex" : source}:${namespace}${native}` : openChamberId;
    const updatedAt = supervisor && agent.status !== "waiting_for_quota" ? Date.parse(String(supervisor.updated_at)) : Date.parse(agent.updated_at);
    let state = controllerState(agent.status === "waiting_for_quota" ? agent.status : String(supervisor?.status ?? agent.status), updatedAt, now);
    if (agent.status === "waiting_for_input" && agent.backend.startsWith("codex-") &&
        agent.backend_handle?.recoverable_interrupt === true && state === "waiting")
        state = "paused";
    if (state === "waiting" && (agent.role === "observer" || agent.role === "orchestrator"))
        state = "unknown";
    const item = {
        id: identity ?? `control:${agent.agent_id}`, agentId: agent.agent_id, runId: agent.run_id,
        name: label(agent.title), directory: agent.repo_dir, model: label(agent.model) || undefined,
        updatedAt, state, source, workRevision: `${agent.work_generation}:${agent.work_revision}`,
        definitionId: typeof agent.backend_handle?.definition_id === "string" ? agent.backend_handle.definition_id : undefined
    };
    if (state === "quota") {
        const wait = codexQuotaWait(agent.backend_handle);
        item.quotaResetAt = wait?.failure.resetsAt;
        item.quotaPaused = wait?.paused;
    }
    const path = supervisor?.session_file;
    if (source === "pi" && typeof native === "string" && typeof path === "string") {
        if (Array.isArray(supervisor?.deliveries)) {
            item.deliveries = supervisor.deliveries.flatMap(value => {
                const receipt = record(value);
                if (typeof receipt?.message_id !== "string" || typeof receipt.source_thread_id !== "string" ||
                    typeof receipt.delivered_at !== "number" || !Number.isSafeInteger(receipt.delivered_at) ||
                    receipt.delivered_at < now - DELIVERY_WINDOW_MS || receipt.delivered_at > now)
                    return [];
                return [{ id: `pi-delivery:${agent.agent_id}:${receipt.message_id}`, from: `codex:${receipt.source_thread_id}`,
                        to: item.id, observedAt: receipt.delivered_at }];
            });
        }
        const root = join(agentRuntimePath(agent.run_id, agent.agent_id), "pi-rpc", "pi", "sessions");
        item.messages = (before, includeTools, refs) => piMessages(root, path, native, before, includeTools, refs);
    }
    return item;
}
function mergeManaged(store, agents, items, voice, openCodeQuestions, now, since) {
    const byAgent = new Map();
    const activeGoals = store.db.prepare("select distinct agent_id from goals where status in ('active', 'continue')").all();
    // An assignment owns a run, not the reusable definition or project folder.
    // Its coordinator and workers already have a home in the named company.
    const officeRuns = new Set(agents.filter(a => a.role === "office_member").map(a => a.run_id));
    const byRun = new Map(store.listConsoleRuns().map(run => [run.run_id, run]));
    const parents = new Map(store.listAgentLinks().filter(link => link.type === "parent_child")
        .map(link => [link.target_agent_id, link.source_agent_id]));
    const requests = store.db.prepare("select run_id, thread_id from run_requesters").all();
    const requester = new Map(requests.map(row => [row.run_id, `codex:${row.thread_id}`]));
    const questions = store.db.prepare(`select distinct q.agent_id from user_questions q
    join agents a on a.agent_id=q.agent_id join runs r on r.run_id=q.run_id
    where q.state='pending' and a.unregistered_at is null and a.status not in ('stopping','stopped')
      and r.status not in ('stopping','stopped')`).pluck().all();
    questions.push(...openCodeQuestions);
    const permissions = store.db.prepare("select agent_id from permission_requests where state='pending' and lease_until>=?").pluck().all(now);
    const pending = new Set([...questions, ...permissions]);
    // OpenCode records the launch ids before the controller receives the session id.
    // Never expose unverified metadata as a navigation target.
    const launches = new Map();
    for (const item of items.values()) {
        if (item.source === "openchamber" && item.runId && item.agentId)
            launches.set(`${item.runId}/${item.agentId}`, item.id);
        delete item.runId;
        delete item.agentId;
    }
    const owners = new Map();
    const quotaWaits = new Set();
    for (const agent of agents) {
        const candidate = managed(agent, now, agent.backend === "opencode-server" ? launches.get(`${agent.run_id}/${agent.agent_id}`) : undefined);
        const id = candidate.id;
        byAgent.set(agent.agent_id, id);
        if (agent.role === "orchestrator")
            owners.set(agent.run_id, id);
        const previous = items.get(id);
        if (previous) {
            // A conversation can be both an observer and a worker across several runs.
            // Its own turn is more informative than a passive observer's registration.
            if (agent.role === "observer" || (previous.agentId && previous.updatedAt > candidate.updatedAt))
                continue;
            const supervised = candidate.source === "pi" || candidate.source === "codex-cli";
            const useController = agent.status === "waiting_for_quota" ||
                (supervised || (previous.state === "unknown" && agent.backend !== "codex-session")) &&
                    candidate.state !== "unknown" && candidate.updatedAt >= previous.updatedAt;
            if (!useController) {
                candidate.state = previous.state;
                candidate.updatedAt = previous.updatedAt;
                if (previous.workRevision !== undefined)
                    candidate.workRevision = previous.workRevision;
            }
            if (candidate.source !== "codex-cli")
                candidate.source = previous.source;
            if (agent.role === "orchestrator" || agent.backend === "codex-session")
                candidate.name = previous.name;
            candidate.parentId = previous.parentId;
            candidate.codexProfile = previous.codexProfile;
            candidate.codexAccountId = previous.codexAccountId;
            candidate.codexOwner = previous.codexOwner;
            candidate.desktopThreadId = previous.desktopThreadId;
            candidate.goalActive = previous.goalActive;
            candidate.tasks = previous.tasks;
            candidate.questionPending = previous.questionPending;
            candidate.nativeQuestions = previous.nativeQuestions;
            candidate.messages ??= previous.messages;
            candidate.model ??= previous.model;
            candidate.directory ||= previous.directory;
        }
        if (pending.has(agent.agent_id))
            candidate.state = "waiting";
        if (agent.status === "waiting_for_quota")
            quotaWaits.add(agent.agent_id);
        items.set(id, candidate);
    }
    // Several managed records can share one native thread. Mark its final
    // representative even if the request belongs to an observer.
    for (const agentId of questions) {
        const item = items.get(byAgent.get(agentId) ?? "");
        if (!item)
            continue;
        item.questionPending = true;
        if (openCodeQuestions.has(agentId) && !item.nativeQuestions?.length)
            item.nativeQuestions = [{}];
    }
    for (const { agent_id } of activeGoals) {
        const item = items.get(byAgent.get(agent_id) ?? "");
        if (item)
            item.goalActive = true;
    }
    for (const item of items.values()) {
        if (!item.codexOwner && (item.source === "codex" || item.source === "codex-cli") && item.id.startsWith("codex:") && voice.has(item.id.slice("codex:".length))) {
            item.voiceActive = true;
        }
        if (item.runId && officeRuns.has(item.runId))
            item.inOffice = true;
        if (!item.agentId || !item.runId || item.parentId)
            continue;
        const run = byRun.get(item.runId);
        item.parentId = [byAgent.get(parents.get(item.agentId) ?? ""), byAgent.get(run?.created_by_agent_id ?? ""),
            owners.get(run?.parent_run_id ?? ""), requester.get(item.runId)]
            .find(id => id && id !== item.id && items.has(id));
    }
    const visible = new Set();
    for (const item of items.values()) {
        if (item.updatedAt < since && !pending.has(item.agentId ?? "") && !quotaWaits.has(item.agentId ?? "") &&
            item.state !== "working" && !item.voiceActive && !item.questionPending)
            continue;
        let current = item;
        while (current && !visible.has(current.id)) {
            visible.add(current.id);
            current = current.parentId ? items.get(current.parentId) : undefined;
        }
    }
    for (const id of items.keys())
        if (!visible.has(id))
            items.delete(id);
}
let moves;
function projectMoves() {
    const home = defaultControlHome();
    if (moves?.home !== home) {
        const byPath = new Map();
        moves = { home, byPath };
        try {
            const entries = JSON.parse(readFileSync(join(home, "project-moves.json"), "utf8"));
            if (Array.isArray(entries))
                for (const entry of entries) {
                    const { from, to } = entry ?? {};
                    if (typeof from !== "string" || typeof to !== "string" || !isAbsolute(from) || !isAbsolute(to))
                        continue;
                    const original = resolve(from), directory = resolve(to);
                    if (original === directory || byPath.has(original) || byPath.has(directory))
                        continue;
                    if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory())
                        continue;
                    // Never merge another checkout that has reused the old path.
                    if (existsSync(original) && realpathSync(original) !== realpathSync(directory))
                        continue;
                    const move = { original, directory };
                    byPath.set(original, move);
                    byPath.set(directory, move);
                }
        }
        catch { /* Optional local mappings. Unknown paths keep their own identity. */ }
    }
    return moves.byPath;
}
// A label can change when a similarly named folder enters the history window.
// Keep the identity stable across sources and never serialize the working path.
export function projectKey(path, mappings = projectMoves()) {
    const absolute = resolve(path);
    return createHash("sha256").update(mappings.get(absolute)?.original ?? absolute).digest("hex").slice(0, 24);
}
function activityProjects(items) {
    // Resolve the installation and its project moves once per snapshot.
    const mappings = projectMoves();
    const projects = new Map();
    const counts = new Map();
    for (const item of items) {
        if (!item.directory || typeof item.directory !== "string")
            continue;
        item.directory = resolve(item.directory);
        const path = mappings.get(item.directory)?.directory ?? item.directory;
        if (projects.has(path))
            continue;
        const project = basename(path) || path;
        const projectId = projectKey(path, mappings);
        projects.set(path, { project, projectId });
        for (const key of new Set([project, join(basename(dirname(path)), project)])) {
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
    }
    for (const [path, entry] of projects) {
        if (counts.get(entry.project) === 1)
            continue;
        const longer = join(basename(dirname(path)), entry.project);
        entry.project = counts.get(longer) === 1 ? longer : longer + " · " + entry.projectId.slice(0, 5);
    }
    return (path) => path ? projects.get(mappings.get(path)?.directory ?? path) : undefined;
}
/** The native index sets desktopThreadId only for local, independent Desktop
 * threads. Office grouping can add a display parent later without changing that owner. */
export function desktopChatTarget(item, agent) {
    if (!item.desktopThreadId || item.id !== "codex:" + item.desktopThreadId || item.source !== "codex" || item.codexOwner)
        return false;
    if (!agent)
        return !item.agentId;
    const handle = agent.backend_handle;
    return (!item.agentId || agent.agent_id === item.agentId) && !agent.unregistered_at &&
        (agent.backend === "codex-session" || (agent.backend === "codex-thread" && (agent.role === "observer" || agent.role === "orchestrator"))) &&
        handle?.thread_id === item.desktopThreadId && !handle.cancel_requested && !remoteSession(handle) &&
        !boundAccount(handle) && !handle.cli_continuity && !handle.prefer_app_server;
}
/** Local observation. No adapter polling, attachment, status writes or session resumes. */
export class ActivityMonitor {
    store;
    observed = new Map();
    inFlight = new Map();
    recentSnapshot;
    withdrawnConversations;
    availableCodexHomes = new Set();
    nativeInbox;
    constructor(store) {
        this.store = store;
        this.nativeInbox = new NativeInbox(store);
        this.withdrawnConversations = new Set(store.listActivityPresence().map(record => record.conversation_id));
    }
    recordedNativeIds(items) {
        const ids = [...items].flatMap(item => item.nativeQuestions?.flatMap(question => question.nativeId ?? []) ?? []);
        return this.nativeInbox.recordedIds(ids);
    }
    snapshot(all = false) {
        const running = this.inFlight.get(all);
        if (running)
            return running;
        const task = this.collect(all).finally(() => this.inFlight.delete(all));
        this.inFlight.set(all, task);
        return task;
    }
    async withdraw(conversationId) {
        const snapshot = await this.snapshot(true);
        const matches = snapshot.items.filter(item => activityConversationId(item) === conversationId);
        if (matches.length === 0) {
            const existing = this.store.getActivityPresence(conversationId);
            if (existing)
                return { conversationId, withdrawnAt: Date.parse(existing.withdrawn_at), alreadyWithdrawn: true };
            throw new ActivityPresenceError("not_found", "Conversation was not found.");
        }
        const item = matches[0];
        if (item.withdrawnAt) {
            return { conversationId, withdrawnAt: item.withdrawnAt, alreadyWithdrawn: true };
        }
        if (activityIsActive(item)) {
            throw new ActivityPresenceError("active", "Interrupt or finish active work before dismissing it from the office.");
        }
        if (activityHasPendingWork(item)) {
            throw new ActivityPresenceError("pending", "Resolve pending questions or work before dismissing it from the office.");
        }
        if (!activityIsInactive(item)) {
            throw new ActivityPresenceError("uncertain", "Wait until the conversation is known to be inactive before dismissing it from the office.");
        }
        const result = this.store.withdrawActivityPresence({ conversationId, source: item.source, updatedAt: item.updatedAt, workRevision: item.workRevision });
        this.withdrawnConversations.add(conversationId);
        return { conversationId, withdrawnAt: Date.parse(result.record.withdrawn_at), alreadyWithdrawn: !result.changed };
    }
    find(id, all) {
        const item = all === undefined ? this.observed.get(false)?.get(id) ?? this.observed.get(true)?.get(id) : this.observed.get(all)?.get(id);
        if (item?.codexOwner && !this.availableCodexHomes.has(item.codexOwner.home))
            return;
        return item;
    }
    /** Refresh a single destination without replacing the console's current snapshot. */
    async conversation(id) {
        const now = Date.now();
        const items = new Map();
        try {
            if (id.startsWith("codex:") && !id.startsWith("codex:remote:")) {
                const native = id.slice(id.lastIndexOf(":") + 1);
                const scope = (await codexActivityHomes()).find(s => id === `codex:${s.namespace ?? ""}${native}`);
                if (scope && native) {
                    const result = await codexActivity(now, 0, new Set(), scope, native);
                    for (const item of result.items)
                        items.set(item.id, item);
                }
            }
            else if (id.startsWith("openchamber:") && id.length > "openchamber:".length) {
                const result = await openChamberActivity(now, 0, id.slice("openchamber:".length));
                for (const item of result.items)
                    items.set(item.id, item);
            }
            else if (id.startsWith("pi:")) {
                for (const item of piActivity(now, 0))
                    if (item.id === id)
                        items.set(id, item);
            }
        }
        catch { /* A managed conversation may still have its own verified route. */ }
        const agents = this.store.listAgents();
        mergeManaged(this.store, agents, items, activeCodexVoiceThreads(this.store.db, now), new Set(), now, 0);
        const item = items.get(id);
        if (item?.agentId && id.startsWith("codex:remote:")) {
            const agent = agents.find(a => a.agent_id === item.agentId);
            const data = agent?.backend_handle;
            if (!agent || !data || !remoteSession(data) || String(data.app_server_url ?? "").startsWith("stdio"))
                return item;
            try {
                const remote = await inspectSessionControl({ id: agent.agent_id, backend: agent.backend, data });
                const messages = attachedMessages(remote.turns ?? []);
                item.messages = () => ({ messages });
                const latest = remote.turns?.at(-1)?.status;
                if (remote.status.type === "active" || latest === "inProgress")
                    item.state = "working";
                else if (!["waiting", "queued", "quota"].includes(item.state)) {
                    item.state = latest === "failed" || remote.status.type === "systemError" ? "failed" :
                        latest === "interrupted" ? "paused" : latest === "completed" ? "completed" : "unknown";
                }
            }
            catch { /* No local transcript can substitute for this endpoint. */ }
        }
        return item;
    }
    recentNames() {
        return Array.from(this.observed.get(false)?.values() ?? [])
            .filter(item => !this.withdrawnConversations.has(activityConversationId(item)))
            .map(item => item.name);
    }
    directories() {
        const mappings = projectMoves();
        return [...this.observed.get(false)?.values() ?? []]
            .filter(item => !this.withdrawnConversations.has(activityConversationId(item)))
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .flatMap(item => item.directory ? [mappings.get(item.directory)?.directory ?? item.directory] : []);
    }
    messages(id, before, includeTools = false) {
        const read = this.find(id)?.messages;
        return read?.(before, includeTools) ?? { messages: [] };
    }
    async nativeQuestions(activityId, maxAgeMs = 0) {
        // The global inbox and the office poll side by side. Reuse a recent office
        // scan without delaying replies, which always come straight from SQLite.
        const recent = this.recentSnapshot;
        const snapshot = maxAgeMs && recent && Date.now() - recent.observedAt < maxAgeMs ? recent : await this.snapshot();
        const observed = this.observed.get(false);
        const recorded = this.recordedNativeIds(observed?.values() ?? []);
        const result = [];
        for (const { id, agentId, source, name, project, questionPending, state, voiceActive } of snapshot.items) {
            if (!questionPending || (activityId && id !== activityId) || (source !== "codex" && source !== "codex-cli" && source !== "openchamber"))
                continue;
            const item = observed?.get(id);
            if (!item?.nativeQuestions?.length)
                continue;
            const canReply = !voiceActive && state === "working" && !!item.desktopThreadId &&
                desktopChatTarget(item, agentId ? this.store.getAgent(agentId) : undefined);
            const questions = item.nativeQuestions.filter(question => !question.nativeId || !recorded.has(question.nativeId))
                .map(question => {
                if (!question.messageReply || !question.nativeId)
                    return question;
                if (!canReply)
                    return { ...question, messageReply: undefined };
                return this.nativeInbox.messageStatus(question.nativeId) === "uncertain"
                    ? { ...question, messageReply: "uncertain" } : question;
            });
            if (questions.length)
                result.push({ activityId: id, agentId, source, name, project, questions });
        }
        return result;
    }
    async collect(all) {
        const now = Date.now(), since = all ? 0 : now - 7 * 86400_000;
        const sources = {
            codex: "unavailable", "codex-cli": "unavailable", pi: "unavailable", openchamber: "unavailable", control: "local"
        };
        const items = new Map();
        const deliveries = [];
        const agents = this.store.listAgents();
        const voice = activeCodexVoiceThreads(this.store.db, now);
        const inbox = this.store.db.prepare("select distinct agent_id from inbox_questions where state='pending'").pluck().all();
        const attached = new Set([...voice, ...inbox.map(id => id.slice("codex:".length)), ...agents.flatMap(agent => {
                const id = agent.backend_handle?.thread_id;
                return typeof id === "string" ? [id] : [];
            })]);
        const chamber = openChamberActivity(now, since).catch(() => null);
        const openCodeQuestions = openCodeQuestionAgents(agents);
        const availableCodexHomes = new Set();
        const codexGoals = [];
        for (const scope of await codexActivityHomes()) {
            try {
                const registered = scope.namespace ? new Set(agents.flatMap(agent => {
                    const handle = agent.backend_handle;
                    return boundAccount(handle)?.home === scope.home && typeof handle?.thread_id === "string" ? [handle.thread_id] : [];
                })) : attached;
                const codex = await codexActivity(now, since, registered, scope);
                for (const item of codex.items)
                    items.set(item.id, item);
                deliveries.push(...codex.deliveries);
                sources["codex-cli"] = "local";
                if (scope.namespace)
                    availableCodexHomes.add(scope.home);
                if (!scope.namespace)
                    sources.codex = "local";
            }
            catch { /* Skip a missing, invalid or temporarily locked home. */ }
            if (!scope.namespace || availableCodexHomes.has(scope.home)) {
                for (const id of codexActiveGoalItems(scope))
                    codexGoals.push(id);
            }
        }
        this.availableCodexHomes = availableCodexHomes;
        try {
            for (const item of piActivity(now, since))
                items.set(item.id, item);
            sources.pi = "local";
        }
        catch { /* Managed Pi workers are still available through the controller. */ }
        const result = await chamber;
        if (result) {
            for (const item of result.items) {
                // Capture the native form signal before managed reviews are merged.
                // A permission prompt or a managed question must not create another card.
                if (item.questionPending)
                    item.nativeQuestions = [{}];
                items.set(item.id, item);
            }
            sources.openchamber = result.signal;
            deliveries.push(...result.deliveries);
        }
        const openCodePending = await openCodeQuestions;
        const recorded = this.recordedNativeIds(items.values());
        for (const item of items.values()) {
            if (!item.nativeQuestions?.length)
                continue;
            item.nativeQuestions = item.nativeQuestions.filter(question => !question.nativeId || !recorded.has(question.nativeId));
            if (!item.nativeQuestions.length)
                delete item.questionPending;
        }
        mergeManaged(this.store, agents, items, voice, openCodePending, now, since);
        for (const id of inbox) {
            const item = items.get(id);
            if (item)
                item.questionPending = true;
        }
        for (const id of codexGoals) {
            const item = items.get(id);
            if (item)
                item.goalActive = true;
        }
        const snapshot = { items: [], observedAt: now, sources };
        const project = activityProjects(items.values());
        for (const { messages, directory, deliveries: controllerDeliveries, nativeQuestions, codexOwner, codexAccountId, desktopThreadId, ...item } of items.values()) {
            if (controllerDeliveries)
                deliveries.push(...controllerDeliveries);
            if (item.parentId === item.id || !items.has(item.parentId ?? ""))
                delete item.parentId;
            if (messages) {
                item.hasTranscript = true;
            }
            snapshot.items.push({ ...item, ...(project(directory) ?? { project: "" }) });
        }
        const visibleDeliveries = deliveries.filter(delivery => items.has(delivery.to));
        this.applyPresence(snapshot);
        const visibleIds = new Set(snapshot.items.filter(item => !item.withdrawnAt).map(item => item.id));
        if (visibleDeliveries.length)
            snapshot.deliveries = visibleDeliveries
                .filter(delivery => visibleIds.has(delivery.to)).sort((a, b) => a.observedAt - b.observedAt);
        this.observed.set(all, items);
        if (!all)
            this.recentSnapshot = snapshot;
        return snapshot;
    }
    applyPresence(snapshot) {
        const records = new Map(this.store.listActivityPresence().map(record => [record.conversation_id, record]));
        this.withdrawnConversations = new Set(records.keys());
        for (const item of snapshot.items) {
            const conversationId = activityConversationId(item);
            const record = records.get(conversationId);
            if (!record)
                continue;
            if (activityReturnedWithNewWork(item, record.withdrawn_updated_at, record.withdrawn_work_revision)) {
                this.store.restoreActivityPresence(conversationId);
                this.withdrawnConversations.delete(conversationId);
                continue;
            }
            item.withdrawnAt = Date.parse(record.withdrawn_at);
        }
    }
}
