import { boundAccount } from "../adapters/codex-account.js";
import { continuation, currentQuota, estimatedReset, hasRecoveredQuota } from "./codex-capacity.js";
import { recoverLocalThreads } from "./codex-external-recovery.js";
export { hasRecoveredQuota } from "./codex-capacity.js";
import { readCodexSession } from "../adapters/codex-session.js";
import { codexQuotaPolicy, codexQuotaWait } from "./codex-quota-policy.js";
/** Installed desktop and shared MCP use one durable watch over managed and explicitly enabled local threads. */
export class CodexQuotaRecovery {
    store;
    controller;
    timer;
    active;
    closed = false;
    delay = 30_000;
    nextReset = Infinity;
    constructor(store, controller) {
        this.store = store;
        this.controller = controller;
    }
    start() {
        const tick = () => {
            void this.poll().catch(() => { }).finally(() => {
                if (!this.closed)
                    this.timer = setTimeout(tick, 5000).unref();
            });
        };
        this.timer = setTimeout(tick, 5000).unref();
    }
    async poll() {
        if (this.closed)
            return;
        const now = Date.now();
        const won = this.store.db.prepare(`insert into codex_quota_watch values (2,?)
      on conflict(id) do update set since=excluded.since where since<=? or since>?`).run(now, now - Math.round(this.delay * (0.9 + Math.random() * 0.2)), now + 300_000);
        if (won.changes || now >= this.nextReset) {
            this.nextReset = Infinity;
            await this.check();
            this.delay = Math.min(300_000, this.delay * 2);
        }
    }
    async close() {
        this.closed = true;
        clearTimeout(this.timer);
        await this.active;
    }
    check() {
        if (this.closed || process.platform === "win32")
            return Promise.resolve();
        return this.active ??= this.checkManaged()
            .then(() => recoverLocalThreads(this.store, () => this.closed))
            .finally(() => { this.active = undefined; });
    }
    async checkManaged() {
        const groups = new Map();
        for (const candidate of this.store.listAgents()) {
            if (this.closed)
                return;
            if (candidate.backend !== "codex-cli" || !["running", "queued", "unknown", "waiting_for_quota"].includes(candidate.status))
                continue;
            const account = boundAccount(candidate.backend_handle);
            if (!account || (candidate.status !== "waiting_for_quota" && !codexQuotaPolicy(this.store.db, account.owner)?.enabled))
                continue;
            const agent = await this.controller.refreshAgentStatus(candidate.agent_id).catch(() => undefined);
            const wait = agent && codexQuotaWait(agent.backend_handle);
            if (agent?.status !== "waiting_for_quota" || !wait || wait.paused)
                continue;
            const key = JSON.stringify([account.id, account.owner, account.home]);
            const group = groups.get(key) ?? { account, agents: [] };
            group.agents.push(agent);
            groups.set(key, group);
        }
        for (const { account, agents } of groups.values()) {
            if (this.closed)
                return;
            const policy = codexQuotaPolicy(this.store.db, account.owner);
            if (!policy?.enabled)
                continue;
            let admitted = false;
            for (const agent of agents) {
                if (this.closed)
                    return;
                const wait = codexQuotaWait(agent.backend_handle);
                if (!wait)
                    continue;
                if (admitted) {
                    this.nextReset = Math.min(this.nextReset, Date.now() + 5000);
                    break;
                }
                // Re-read after each admission, so a burst cannot share one stale allowance.
                const reading = await currentQuota(account).catch(() => undefined);
                if (!reading || this.closed || Date.now() - reading.checkedAt > 15_000)
                    continue;
                const now = Date.now();
                if (!hasRecoveredQuota(reading.quota, wait.failure, now, !!policy.allow_credits, reading.plan)) {
                    const reset = estimatedReset(reading.quota, wait.failure, now);
                    if (reset)
                        this.nextReset = Math.min(this.nextReset, reset);
                    this.controller.updateCodexQuotaReset(agent.agent_id, wait, reset);
                    continue;
                }
                const session = readCodexSession(wait.thread, account.home);
                if (!session?.model || session.modelProvider !== "openai" || session.owner !== account.owner ||
                    session.quotaFailure?.turn !== wait.failure.turn || !session.turnStartedAt ||
                    (agent.model && session.model !== agent.model) || session.cwd !== agent.repo_dir)
                    continue;
                await this.controller.resumeCodexQuota(agent.agent_id, continuation, {
                    account, turn: wait.failure.turn, startedAt: session.turnStartedAt, model: session.model, effort: session.effort,
                    fence: { database: this.store.db.name, agent: agent.agent_id, generation: wait.generation, policyRevision: wait.policyRevision, allowCredits: !!policy.allow_credits, model: session.model }
                }).then(() => { admitted = true; }).catch(() => { });
            }
        }
    }
}
