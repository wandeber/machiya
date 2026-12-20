import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { originalPermissions } from "../activity/codex-chat.js";
import { realpathSync } from "node:fs";
import { codexActivityHomes, codexQuotaStops } from "../activity/codex.js";
import { record } from "../activity/local.js";
import { cliQueueState, queueCliMessage, resolveCliContinuity } from "../adapters/attached-cli-bridge.js";
import { hasRolloutWriter } from "../adapters/cli-writer.js";
import { boundAccount } from "../adapters/codex-account.js";
import { readCodexSession } from "../adapters/codex-session.js";
import { defaultCodexControlSocket, existingCodexControlUrl } from "../adapters/codex-socket.js";
import { CodexAppServerClient } from "../adapters/codex-thread-adapter.js";
import { agentConversationThreadId } from "../core/agent-conversation-identity.js";
import { readCodexAccount } from "./quotas.js";
import { claimQuotaTurn, codexQuotaPolicy, externalQuotaSince } from "./codex-quota-policy.js";
import { currentQuota, hasRecoveredQuota, continuation } from "./codex-capacity.js";
function sameOwner(current, expected) {
    if (!current.owner || !expected.owner || current.workspace !== expected.workspace || current.origin !== expected.origin ||
        current.plan !== expected.plan)
        return false;
    if (current.user)
        return current.user === expected.user;
    // Older Desktop sockets report only account ID and email for personal plans.
    return ["free", "go", "plus", "pro", "prolite"].includes(current.plan ?? "") && !!current.email && current.email === expected.email;
}
async function continueDesktop(session, account, snapshot, claim) {
    const client = new CodexAppServerClient(existingCodexControlUrl(defaultCodexControlSocket(account.home)), undefined, undefined, ":memory:");
    const timer = setTimeout(() => client.close(), 10_000);
    try {
        await client.initialize();
        if (!sameOwner(await readCodexAccount(client), snapshot))
            return;
        const threadId = session.id;
        const response = record(await client.requestConnected("thread/read", { threadId, includeTurns: false }));
        const thread = record(response?.thread);
        if (thread?.id !== threadId || thread.source !== "vscode" || thread.cwd !== session.cwd || thread.path !== session.path ||
            thread.parentThreadId || thread.attachedToThreadId || thread.ephemeral || thread.modelProvider !== "openai" ||
            thread.model !== session.model)
            return;
        const status = record(thread.status)?.type;
        if (status !== "idle" && status !== "notLoaded")
            return;
        const turns = record(await client.requestConnected("thread/turns/list", { threadId, limit: 1, sortDirection: "desc" }));
        const latest = Array.isArray(turns?.data) && record(turns.data[0]);
        if (!latest || latest.id !== session.turnId || latest.status !== "failed" || !sameOwner(await readCodexAccount(client), snapshot))
            return;
        if (status === "notLoaded") {
            const permissions = originalPermissions(session);
            if (!permissions || hasRolloutWriter(session.path))
                return;
            const resumed = record(await client.requestConnected("thread/resume", { threadId, cwd: session.cwd,
                model: session.model, modelProvider: session.modelProvider, excludeTurns: true }));
            const current = record(resumed?.thread);
            if (!current || current.id !== threadId || current.path !== session.path || current.cwd !== session.cwd ||
                current.canAcceptDirectInput !== true || record(current.status)?.type !== "idle" ||
                resumed?.approvalPolicy !== permissions.approvalPolicy || !isDeepStrictEqual(resumed.sandbox, permissions.sandbox) ||
                !sameOwner(await readCodexAccount(client), snapshot)) {
                await client.requestConnected("thread/unsubscribe", { threadId }).catch(() => undefined);
                return;
            }
        }
        else if (thread.canAcceptDirectInput !== true)
            return;
        if (!claim())
            return;
        await client.requestConnected("turn/start", { threadId, clientUserMessageId: randomUUID(), model: session.model,
            ...(session.effort ? { effort: session.effort } : {}), input: [{ type: "text", text: continuation, text_elements: [] }] });
    }
    finally {
        clearTimeout(timer);
        client.close();
    }
}
function managedOwner(store, id, account, session) {
    const owners = store.listAgents({ includeUnregistered: true }).filter(agent => {
        if (!["codex-cli", "codex-session", "codex-thread"].includes(agent.backend) || ["observer", "orchestrator"].includes(agent.role ?? ""))
            return false;
        const binding = boundAccount(agent.backend_handle);
        if (binding && binding.home !== account.home)
            return false;
        return agentConversationThreadId({ ...agent, unregistered_at: null }) === id;
    });
    if (!owners.length)
        return null;
    const [agent] = owners;
    const data = agent.backend_handle;
    if (owners.length !== 1 || !data || agent.unregistered_at || data.cancel_requested || data.recoverable_interrupt ||
        data.flow_instance_id || data.bridge_grant_id || data.remote_session || data.prefer_app_server ||
        agent.backend === "codex-thread" || !["running", "failed", "blocked"].includes(agent.status) ||
        Number(data.manual_stop_at) >= (session.turnStartedAt ?? session.quotaFailure.at) ||
        (boundAccount(data) && boundAccount(data)?.owner !== account.owner) ||
        (agent.model && agent.model !== session.model))
        return false;
    const run = store.db.prepare("select status from runs where run_id=?").get(agent.run_id);
    if (!run || ["stopping", "stopped", "paused", "cancelled"].includes(run.status))
        return false;
    // Managed workers have their own generation fence and queue. Never bypass it.
    if (agent.backend === "codex-cli")
        return false;
    if (agent.backend === "codex-session" && !data.cli_continuity)
        return false;
    return agent;
}
export async function recoverLocalThreads(store, closed) {
    const since = store.db.prepare("select min(since) from codex_quota_external").pluck().get();
    if (!since || store.db.name === ":memory:")
        return;
    for (const scope of await codexActivityHomes()) {
        if (closed())
            return;
        if (!scope.accountId)
            continue;
        let stops;
        try {
            stops = codexQuotaStops(scope, since);
        }
        catch {
            continue;
        }
        for (const stop of stops) {
            if (closed())
                return;
            try {
                await recover(store, scope, stop, since, closed);
            }
            catch { /* No fallback login or speculative redispatch. */ }
        }
    }
}
async function recover(store, scope, stop, since, closed) {
    const db = store.db;
    if (db.prepare("select 1 from codex_quota_resumes where thread_id=? and turn_id=?").get(stop.id, stop.turn))
        return;
    const home = realpathSync(scope.home);
    const session = readCodexSession(stop.id, home);
    const failure = session?.quotaFailure;
    if (!session?.owner || !session.turnStartedAt || !failure || failure.turn !== stop.turn || !(failure.at >= since && failure.at <= Date.now()) ||
        session.path !== stop.path || !session.model || session.model !== stop.model || session.modelProvider !== "openai" ||
        session.cwd !== stop.cwd || session.source !== stop.source || session.status !== "failed" ||
        session.messages.some(m => m.role === "user" && m.text === continuation && Date.parse(m.created_at ?? "") >= (session.turnStartedAt ?? 0)))
        return;
    const account = { home, id: scope.accountId, owner: session.owner };
    const agent = managedOwner(store, stop.id, account, session);
    if (agent === false)
        return;
    const policy = codexQuotaPolicy(db, account.owner);
    const enabledAt = externalQuotaSince(db, account.owner);
    if (!policy?.enabled || enabledAt === undefined || failure.at < enabledAt)
        return;
    const reading = await currentQuota(account);
    if (!reading || closed() || !hasRecoveredQuota(reading.quota, failure, Date.now(), !!policy.allow_credits, reading.plan))
        return;
    const claim = () => {
        const current = readCodexSession(stop.id, home);
        if (closed() || current?.quotaFailure?.turn !== stop.turn || current.owner !== session.owner ||
            current.model !== session.model || current.path !== session.path || current.lastIndex !== session.lastIndex ||
            !codexQuotaStops(scope, since).some(s => s.id === stop.id && s.turn === stop.turn))
            return false;
        const owner = managedOwner(store, stop.id, account, session);
        if (owner === false || owner?.agent_id !== agent?.agent_id || owner?.work_generation !== agent?.work_generation)
            return false;
        return db.transaction(() => Date.now() - reading.checkedAt < 15_000 &&
            externalQuotaSince(db, account.owner) === enabledAt && codexQuotaPolicy(db, account.owner)?.revision === policy.revision &&
            claimQuotaTurn(db, stop.id, stop.turn)).immediate();
    };
    if (session.source === "vscode") {
        if (!agent)
            await continueDesktop(session, account, reading.snapshot, claim);
        return;
    }
    const queue = cliQueueState(stop.id);
    if (queue.pending || queue.uncertain || hasRolloutWriter(session.path))
        return;
    if (!originalPermissions(session))
        return;
    const saved = agent?.backend_handle?.cli_continuity;
    const continuity = resolveCliContinuity(stop.id, saved?.profile, null, account);
    if (saved && (saved.fingerprint !== continuity.fingerprint || saved.cwd !== session.cwd ||
        saved.model !== session.model || saved.thread_id !== session.id || saved.executable !== continuity.executable))
        return;
    if (claim())
        queueCliMessage({ ...continuity, quota_turn: stop.turn,
            quota_policy: { database: db.name, since: enabledAt, revision: policy.revision, allowCredits: !!policy.allow_credits } }, continuation, agent ? { database: db.name, run_id: agent.run_id, agent_id: agent.agent_id } : undefined);
}
