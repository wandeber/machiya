import { boundAccount, verifyCodexAccount } from "../adapters/codex-account.js";
import { cliQueueState } from "../adapters/attached-cli-bridge.js";
import { withLaterCliCompletion } from "../adapters/codex-cli-runner.js";
import { supervisorState } from "../core/agent-conversation-identity.js";
import { matchesCliSandbox } from "../core/agent-access.js";
import { installationPath } from "../core/machiya-identity.js";
import { sameNativePath } from "../core/paths.js";
import { originalPermissions } from "./codex-chat.js";
/** Some older supervisors reported a process exit as a stopped agent. Only a
 * subsequent, independently completed native turn can supersede that observation.
 * The ordinary controller still owns acceptance, leases and dispatch. */
export async function laterCliTurn(store, agent, item) {
    const data = agent.backend_handle, account = boundAccount(data), owner = item.codexOwner;
    const state = supervisorState(agent), thread = state?.thread_id;
    if (agent.backend !== "codex-cli" || agent.status !== "stopped" || agent.unregistered_at ||
        item.state !== "completed" || item.agentId !== agent.agent_id || item.voiceActive || item.questionPending ||
        !data || data.cancel_requested || data.flow_instance_id || data.bridge_grant_id || data.codex_quota_wait ||
        data.profile || data.snapshot_hash || data.access_agent_id !== agent.agent_id ||
        (data.approval_policy && state?.transport !== "app-server") ||
        typeof data.access_db_path !== "string" || !sameNativePath(installationPath(data.access_db_path), store.db.name) ||
        typeof data.dir !== "string" || typeof thread !== "string" || !thread ||
        !account?.owner || !account.id || !account.home || !data.model || !data.model_provider ||
        !agent.repo_dir || data.cwd !== agent.repo_dir || item.directory !== agent.repo_dir ||
        (owner ? owner.home !== account.home || owner.threadId !== thread || owner.accountId !== account.id
            : item.id !== "codex:" + thread || (item.codexAccountId ?? "default") !== account.id))
        return;
    const dir = data.dir;
    const agentId = agent.agent_id;
    const cwd = agent.repo_dir;
    const observed = store.db.prepare(`select 1 from events where agent_id = ? and type = 'agent.stopped'
    and json_extract(payload_json, '$.data.thread_id') = ?`);
    const stop = store.db.prepare(`select 1 from events where agent_id = ? and type = 'agent.status_changed'
    and json_extract(payload_json, '$.status') = 'stopping'`);
    const unresolved = store.db.prepare(`select 1 from agent_work_acceptances
    where agent_id = ? and phase in ('invoking', 'ambiguous')`);
    const requested = store.db.prepare("select 1 from agent_access where agent_id = ? and requested_json is not null");
    const allowed = () => {
        const current = store.getAgent(agentId);
        return current?.status === "stopped" && !current.unregistered_at && current.updated_at === agent.updated_at &&
            current.work_revision === agent.work_revision && current.work_generation === agent.work_generation &&
            store.getRun(agent.run_id)?.status === "active" && !!observed.get(agentId, thread) && !stop.get(agentId) &&
            !unresolved.get(agentId) && !requested.get(agentId);
    };
    if (!allowed())
        return;
    await verifyCodexAccount(account.id, account);
    let turn;
    const check = (send) => withLaterCliCompletion(dir, thread, account, (session, publish) => {
        const queue = cliQueueState(thread);
        const permissions = originalPermissions(session);
        // A Machiya requester can appear as the display parent of a standalone
        // exec. Verify native authorship from the rollout instead of the office tree.
        if (queue.pending || queue.uncertain || session.threadSource !== "user" ||
            !session.turnId || !session.turnStartedAt || !(session.turnStartedAt > Date.parse(agent.updated_at)) ||
            (owner && session.path !== owner.rolloutPath) || session.cwd !== cwd || session.model !== data.model ||
            session.modelProvider !== data.model_provider || session.effort !== data.reasoning_effort ||
            !permissions || permissions.approvalPolicy !== (data.approval_policy ?? "never") ||
            !matchesCliSandbox(permissions.sandbox, data.sandbox, cwd))
            return false;
        if (!send) {
            turn = session.turnId;
            return allowed();
        }
        if (session.turnId !== turn)
            return false;
        return store.immediateTransaction(() => {
            if (!allowed())
                return false;
            store.updateAgent(agentId, { status: "completed", failureReason: null });
            store.createEvent({ runId: agent.run_id, agentId, type: "agent.status_changed",
                payload: { status: "completed", reason: "native_thread_continued", thread_id: thread, turn_id: turn } });
            publish();
            return true;
        });
    });
    if (check(false))
        return () => check(true);
}
