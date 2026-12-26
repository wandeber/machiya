import { isCliSession, readCodexSession } from "./codex-session.js";
import { hasRolloutWriter } from "./cli-writer.js";
import { takeCliSessionLock, releaseCliSessionLock } from "./codex-cli-session-lock.js";
import { cliEnvironment } from "../usage/codex-cli-profiles.js";
import { verifyCodexAccount } from "./codex-account.js";
import { requireCodexExecutable } from "../core/executables.js";
/** Detached supervisor: serializes turns and preserves exact-session continuation. */
import Database from "../storage/database.js";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ControllerError, workerError } from "../core/errors.js";
import { AgentAccessStore, matchesCliSandbox } from "../core/agent-access.js";
import { runInteractiveCliTurn } from "./codex-cli-interactive.js";
import { verifyQuotaBeforeDispatch } from "../usage/codex-capacity.js";
import { claimQuotaTurn, permitsCodexQuotaDispatch } from "../usage/codex-quota-policy.js";
import { installationPath } from "../core/machiya-identity.js";
export function writeState(dir, state) { save(join(dir, "state.json"), state); }
function save(path, value) {
    const temp = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, path);
}
function stateAt(dir) { return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")); }
function jobs(dir) {
    return readdirSync(join(dir, "queue")).filter(name => name.endsWith(".json")).sort()
        .map(name => JSON.parse(readFileSync(join(dir, "queue", name), "utf8")));
}
function saveJob(dir, entry) { save(join(dir, "queue", `${entry.id}.json`), entry); }
function locked(dir, action) {
    const db = new Database(join(dir, "dispatch-lock.sqlite"));
    try {
        db.pragma("busy_timeout = 5000");
        db.exec("BEGIN IMMEDIATE");
        return action();
    }
    finally {
        if (db.inTransaction)
            db.exec("ROLLBACK");
        db.close();
    }
}
const unavailable = (message) => new ControllerError(message, "unsupported_operation");
function takeSupervisorExclusion(dir) {
    const owner = new Database(join(dir, "supervisor-lock.sqlite"));
    try {
        owner.pragma("busy_timeout = 0");
        owner.exec("BEGIN IMMEDIATE");
        return owner;
    }
    catch {
        owner.close();
        return null;
    }
}
function releaseSupervisorExclusion(owner) {
    try {
        owner.exec("ROLLBACK");
    }
    finally {
        owner.close();
    }
}
function blockRecovery(dir, state, message) {
    if (state.status === "blocked" && state.error)
        return { state, outcome: "blocked" };
    const next = { ...state, status: "blocked", error: workerError(new ControllerError(message, "backend_unavailable")), updated_at: new Date().toISOString() };
    writeState(dir, next);
    return { state: next, outcome: "blocked" };
}
function recoveryKey(turn, prompt) {
    return JSON.stringify(["recovery", turn, createHash("sha256").update(prompt).digest("hex")]);
}
function fingerprintOf(job) {
    return createHash("sha256").update(JSON.stringify(job)).digest("hex");
}
function reconcileDispatched(dir) {
    const state = stateAt(dir);
    const all = existsSync(join(dir, "queue")) ? jobs(dir) : [];
    const dispatched = all.filter(entry => entry.status === "dispatched");
    // The runner commits a job's outcome before publishing the next state.
    // Recover that narrow crash window without ever launching the old job.
    const recorded = state.turn_id && all.find(entry => entry.id === state.turn_id);
    if (!dispatched.length && recorded && ["completed", "failed", "interrupted"].includes(recorded.status) &&
        state.transport === "app-server" && state.runtime_turn_id)
        dispatched.push(recorded);
    if (!dispatched.length)
        return { state, outcome: "none" };
    if (existsSync(join(dir, "cancelled"))) {
        for (const entry of dispatched) {
            entry.status = "cancelled";
            entry.job.prompt = "";
            saveJob(dir, entry);
        }
        const next = { ...state, status: "stopped", turn_id: undefined, runtime_turn_id: undefined, error: undefined, exit_code: null, updated_at: new Date().toISOString() };
        writeState(dir, next);
        return { state: next, outcome: "cancelled" };
    }
    const fail = (message) => blockRecovery(dir, state, message);
    if (!["running", "blocked"].includes(state.status) || dispatched.length !== 1 || !state.turn_id || dispatched[0].id !== state.turn_id)
        return fail("CLI supervisor recovery cannot prove the accepted turn identity; inspect the exact session before retrying.");
    const entry = dispatched[0], job = entry.job, interactive = job.interactive;
    if (state.transport !== "app-server" || !state.thread_id || !state.runtime_turn_id || !interactive)
        return fail("CLI supervisor recovery requires the original app-server transport, thread and turn evidence.");
    const account = job.codex_account ?? interactive.codex_account;
    if (!account?.id || !account.home || !account.owner)
        return fail("CLI supervisor recovery could not verify the original Codex account.");
    if (job.profile_path && (!job.profile_hash || !existsSync(job.profile_path) ||
        createHash("sha256").update(readFileSync(job.profile_path)).digest("hex") !== job.profile_hash))
        return fail("The Codex profile changed before supervisor recovery.");
    const session = readCodexSession(state.thread_id, account.home);
    if (!session || session.id !== state.thread_id || session.cwd !== job.cwd || session.owner !== account.owner ||
        !session.model || (interactive.model && session.model !== interactive.model) ||
        (interactive.model_provider && session.modelProvider !== interactive.model_provider) ||
        (interactive.reasoning_effort && session.effort !== interactive.reasoning_effort))
        return fail("CLI supervisor recovery cannot verify the original session settings. Check the account, model and profile.");
    if (hasRolloutWriter(session.path))
        return fail("The original Codex session may still have a writer. Wait for its owning client to release it, then check status.");
    const terminal = [...session.events].reverse().find(event => ["agent.completed", "agent.stopped", "agent.failed"].includes(event.type));
    if (!terminal || terminal.turn_id !== state.runtime_turn_id || session.turnId !== state.runtime_turn_id ||
        !["completed", "failed", "stopped"].includes(session.status))
        return fail("CLI supervisor recovery has no terminal rollout evidence for the dispatched turn; inspect the exact session before retrying.");
    const outcome = terminal.type === "agent.completed" ? "completed" : terminal.type === "agent.failed" ? "failed" : "interrupted";
    if (entry.status !== "dispatched" && entry.status !== outcome)
        return fail("The saved job and Codex terminal event disagree. Inspect the original turn.");
    entry.status = outcome;
    entry.job.prompt = "";
    saveJob(dir, entry);
    const status = terminal.type === "agent.completed" ? "completed" : terminal.type === "agent.failed" ? "failed" : "waiting_for_input";
    // Adopt receipts that predate the crash, before publishing recovery.
    // Never create a second job for a retry of an already accepted message.
    const waiting = all.filter(item => item.status === "pending");
    for (const item of waiting) {
        // A second crash advances the recovery scope for work still waiting.
        // Flow and quota receipts have their own durable identities.
        if (item.job.idempotency_key && !item.job.idempotency_key.startsWith('["recovery",'))
            continue;
        item.job.idempotency_key = recoveryKey(state.runtime_turn_id, item.job.prompt);
        item.fingerprint = fingerprintOf(item.job);
        saveJob(dir, item);
    }
    const pending = waiting.length > 0;
    const next = { ...state, status: pending ? "queued" : status, transport: "app-server", thread_id: state.thread_id,
        recovered_turn_id: state.runtime_turn_id, restart_pending: pending || undefined, turn_id: undefined, runtime_turn_id: undefined, error: undefined,
        exit_code: status === "completed" ? 0 : null, updated_at: new Date().toISOString() };
    writeState(dir, next);
    appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ type: "agent_control.turn_finished", status, recovered: true }) + "\n", { mode: 0o600 });
    return { state: next, outcome: "recovered" };
}
function completionProof(session, transport) {
    if (!session?.turnId || !session.turnStartedAt || session.status !== "completed")
        return;
    const terminal = [...session.events].reverse().find(event => event.type !== "agent.message");
    if (terminal?.type !== "agent.completed" || terminal.turn_id !== session.turnId)
        return;
    return createHash("sha256").update(JSON.stringify([transport, session.id, session.path, session.owner, session.threadSource, session.turnId,
        session.turnStartedAt, session.cwd, session.model, session.modelProvider, session.effort,
        session.approvalPolicy, session.sandboxPolicy])).digest("hex");
}
function accessRequested(settings) {
    if (!settings)
        return false;
    const db = new Database(installationPath(settings.db_path));
    try {
        return Boolean(new AgentAccessStore(db).getAgentAccess(settings.agent_id).requested);
    }
    finally {
        db.close();
    }
}
function exclusiveSession(dir, thread, account, action) {
    const sessionLock = thread ? takeCliSessionLock(thread, account) : null;
    if (thread && !sessionLock)
        return;
    try {
        const exclusion = takeSupervisorExclusion(dir);
        if (!exclusion)
            return;
        try {
            return locked(dir, action);
        }
        finally {
            releaseSupervisorExclusion(exclusion);
        }
    }
    finally {
        if (sessionLock)
            releaseCliSessionLock(sessionLock);
    }
}
/** A newer native completion can supersede an observed process exit. Never
 * reinterpret a cancellation request, or reopen a job that crossed dispatch. */
export function withLaterCliCompletion(dir, thread, account, inspect) {
    return exclusiveSession(dir, thread, account, () => {
        const state = stateAt(dir);
        if (state.status !== "stopped" || state.thread_id !== thread || state.turn_id || state.runtime_turn_id ||
            state.recovered_turn_id || state.restart_pending || state.error || state.quota_intervention ||
            existsSync(join(dir, "cancelled")) || existsSync(join(dir, "stop.json")))
            return false;
        const queue = jobs(dir);
        if (!queue.length || queue.some(entry => !["completed", "failed", "cancelled", "interrupted"].includes(entry.status)))
            return false;
        const session = readCodexSession(thread, account.home);
        const proof = completionProof(session, state.transport);
        if (!proof || !session?.turnStartedAt || session.id !== thread || !isCliSession(session, account) ||
            !(session.turnStartedAt > Date.parse(state.updated_at)) || hasRolloutWriter(session.path))
            return false;
        let published = false;
        try {
            return inspect(session, () => {
                writeState(dir, { ...state, status: "completed", native_completion: proof, exit_code: 0, updated_at: new Date().toISOString() });
                published = true;
            });
        }
        catch (error) {
            if (published)
                writeState(dir, state);
            throw error;
        }
    });
}
export function recoverCliSupervisor(dir) {
    if (!existsSync(join(dir, "state.json")))
        return undefined;
    const observed = stateAt(dir);
    if (!["blocked", "running"].includes(observed.status))
        return observed;
    const pending = existsSync(join(dir, "queue")) ? jobs(dir) : [];
    const dispatched = pending.find(entry => entry.id === observed.turn_id);
    const account = dispatched?.job.codex_account ?? dispatched?.job.interactive?.codex_account;
    return exclusiveSession(dir, observed.thread_id, account, () => {
        const current = stateAt(dir);
        if (current.thread_id !== observed.thread_id || current.turn_id !== observed.turn_id)
            return current;
        return reconcileDispatched(dir).state;
    });
}
// Reserve a restart only while the previous supervisor is absent. If this
// controller dies before spawning, a later status check can retry the claim.
export function claimQueuedRestart(dir, observed) {
    const due = (state) => state.status === "queued" &&
        (state.restart_pending || Date.now() - Date.parse(state.updated_at) > 30_000);
    if (!due(observed))
        return false;
    const owner = takeSupervisorExclusion(dir);
    if (!owner)
        return false;
    try {
        return locked(dir, () => {
            const current = stateAt(dir);
            if (!due(current) || existsSync(join(dir, "cancelled")))
                return false;
            const all = jobs(dir);
            if (all.some(entry => entry.status === "dispatched")) {
                blockRecovery(dir, current, "A dispatch was interrupted before its turn identity was saved. Inspect the original session.");
                return false;
            }
            if (!all.some(entry => entry.status === "pending"))
                return false;
            writeState(dir, { ...current, restart_pending: undefined, updated_at: new Date().toISOString() });
            return true;
        });
    }
    finally {
        releaseSupervisorExclusion(owner);
    }
}
export function enqueueCliJob(dir, job, initial, recoveryTurn) {
    mkdirSync(join(dir, "queue"), { recursive: true, mode: 0o700 });
    if (!initial)
        recoverCliSupervisor(dir);
    return locked(dir, () => {
        if (existsSync(join(dir, "cancelled")))
            throw unavailable("CLI worker was cancelled; no new work may be queued.");
        const exists = existsSync(join(dir, "state.json"));
        if (initial && exists)
            throw unavailable("This CLI worker already has an execution; continue its existing session instead.");
        const observed = exists ? stateAt(dir) : undefined;
        if (observed?.status === "blocked" && (observed.turn_id || jobs(dir).some(entry => entry.status === "dispatched"))) {
            throw new ControllerError(observed.error?.message ?? "CLI supervisor recovery is blocked with a dispatched turn; inspect the exact session before retrying.", "backend_unavailable");
        }
        // Two concurrent recoverers can present the same follow-up before
        // either receives the queue receipt. Scope retries to this recovery only.
        const scope = observed?.recovered_turn_id ?? recoveryTurn;
        if (scope && !job.idempotency_key)
            job = { ...job, idempotency_key: recoveryKey(scope, job.prompt) };
        const fingerprint = fingerprintOf(job);
        // Keep the fingerprint after clearing terminal prompts so a retried phase
        // can recover its receipt without redispatching or accepting changed input.
        if (job.idempotency_key) {
            const previous = jobs(dir).find(entry => entry.job.idempotency_key === job.idempotency_key);
            if (previous) {
                if (scope && ["failed", "cancelled", "interrupted"].includes(previous.status))
                    throw unavailable("The previous continuation did not complete. Inspect its receipt before retrying.");
                if (previous.fingerprint !== fingerprint)
                    throw unavailable("This CLI continuation was already queued with different input.");
                return previous.id;
            }
        }
        const state = observed ?? { status: "queued", updated_at: new Date().toISOString() };
        if (job.quota_turn && (state.status !== "failed" || !job.codex_account || !state.thread_id ||
            readCodexSession(state.thread_id, job.codex_account.home)?.quotaFailure?.turn !== job.quota_turn)) {
            throw unavailable("The quota failure has already been superseded.");
        }
        if (!initial && !state.thread_id && !["running", "queued"].includes(state.status))
            throw unavailable("CLI worker has no persisted session ID to resume.");
        if (state.status === "running" && !state.turn_id)
            throw unavailable("This turn belongs to an older CLI supervisor; wait for it to finish before continuing.");
        const id = `${Date.now()}-${process.hrtime.bigint().toString().padStart(24, "0")}-${randomUUID()}`;
        saveJob(dir, { id, job, fingerprint, initial, status: "pending" });
        writeState(dir, { ...state, restart_pending: undefined, error: state.status === "running" ? state.error : undefined, status: state.status === "running" ? "running" : "queued", updated_at: new Date().toISOString() });
        return id;
    });
}
function quotaDispatch(job, action, thread) {
    const { quota_fence: fence, quota_turn: turn, codex_account: account } = job;
    if (!fence || !turn || !account)
        return { allowed: false };
    const db = new Database(installationPath(fence.database), { fileMustExist: true });
    try {
        // Order a dispatch against a policy change or durable stop from another
        // controller. For exec, the queue claim is the process-launch boundary.
        return db.transaction(() => permitsCodexQuotaDispatch(db, account, fence, turn) &&
            (!thread || claimQuotaTurn(db, thread, turn))
            ? { allowed: true, value: action() } : { allowed: false }).immediate();
    }
    finally {
        db.close();
    }
}
export function requestCliStop(dir, mode) {
    return locked(dir, () => {
        const state = stateAt(dir);
        const legacy = state.status === "running" && !state.turn_id;
        if (process.platform === "win32" && mode === "interrupt" && state.status === "running" && state.transport !== "app-server") {
            throw unavailable("Recoverable interruption requires the Codex app-server transport on Windows.");
        }
        if (legacy && mode === "interrupt")
            throw unavailable("Recoverable interruption requires the updated CLI supervisor. Wait for this older turn to finish before continuing.");
        if (mode !== "interrupt") {
            // Cancellation wins against enqueue and dispatch under the same lock.
            writeFileSync(join(dir, "cancelled"), mode, { mode: 0o600 });
            for (const entry of (existsSync(join(dir, "queue")) ? jobs(dir) : []).filter(entry => entry.status === "pending")) {
                entry.status = "cancelled";
                entry.job.prompt = "";
                saveJob(dir, entry);
            }
        }
        else if (existsSync(join(dir, "cancelled")))
            throw unavailable("CLI worker is durably cancelled; interruption cannot resume it.");
        if (mode === "interrupt" && !legacy && state.status === "queued") {
            const queue = jobs(dir);
            for (const entry of queue) {
                if (entry.status !== "pending" || !entry.job.quota_turn)
                    continue;
                entry.status = "cancelled";
                entry.job.prompt = "";
                saveJob(dir, entry);
                if (!queue.some(item => item.status === "pending"))
                    writeState(dir, { ...state, status: "waiting_for_input", updated_at: new Date().toISOString() });
            }
        }
        const target = legacy ? "legacy" : state.status === "running" ? state.turn_id : undefined;
        if (target)
            save(join(dir, "stop.json"), { mode, turn_id: target });
        else if (mode !== "interrupt")
            writeState(dir, { ...state, status: "stopped", updated_at: new Date().toISOString() });
        return target;
    });
}
export async function supervise(dir) {
    const owner = takeSupervisorExclusion(dir);
    if (!owner)
        return;
    let released = false;
    const release = () => { if (!released) {
        released = true;
        releaseSupervisorExclusion(owner);
    } };
    try {
        writeFileSync(join(dir, "ready"), "ready", { mode: 0o600 });
        for (;;) {
            // A detached supervisor may outlive its login or pick up a queued job
            // from another client. Revalidate outside the cancellation lock.
            const candidate = jobs(dir).find(entry => entry.status === "pending");
            const account = candidate?.job.codex_account ?? candidate?.job.interactive?.codex_account;
            const continuation = candidate && !candidate.initial ? stateAt(dir).thread_id : undefined;
            let sessionLock = continuation ? takeCliSessionLock(continuation, account) : null;
            if (continuation && !sessionLock) {
                await new Promise(resolve => setTimeout(resolve, 1000));
                continue;
            }
            const ownThread = (id) => {
                if (continuation && id !== continuation)
                    throw unavailable("Codex returned a different session.");
                sessionLock ??= takeCliSessionLock(id, account);
                if (!sessionLock)
                    throw unavailable("Another Machiya worker owns this Codex session.");
            };
            try {
                const failedThread = candidate?.job.quota_turn && stateAt(dir).thread_id;
                const failure = account && failedThread ? readCodexSession(failedThread, account.home)?.quotaFailure : undefined;
                const verified = !account || (candidate?.job.quota_turn
                    ? failure && await verifyQuotaBeforeDispatch(account, failure, !!candidate.job.quota_fence?.allowCredits)
                    : await verifyCodexAccount(account.id, account).catch(() => false));
                let run;
                locked(dir, () => {
                    const all = jobs(dir);
                    if (all.some(entry => entry.status === "dispatched")) {
                        // An abandoned invocation may still own a child. Never replay or start
                        // a competing turn based only on an expired MCP/supervisor lifetime.
                        const current = stateAt(dir);
                        if (current.status !== "blocked" || !current.error)
                            writeState(dir, { ...current, status: "blocked", updated_at: new Date().toISOString() });
                        release();
                        return;
                    }
                    const next = all.find(entry => entry.status === "pending");
                    if (!next || existsSync(join(dir, "cancelled"))) {
                        release();
                        return;
                    }
                    const state = stateAt(dir);
                    const session = next.initial ? undefined : state.thread_id;
                    if (candidate?.id !== next.id) {
                        run = Promise.resolve();
                        return;
                    }
                    const rejectBeforeDispatch = () => {
                        // No prompt crossed the dispatch fence. A corrected retry may
                        // claim a new receipt without reporting a failed one as queued.
                        if (state.recovered_turn_id && next.job.idempotency_key === recoveryKey(state.recovered_turn_id, next.job.prompt))
                            delete next.job.idempotency_key;
                        next.status = "failed";
                        next.job.prompt = "";
                        saveJob(dir, next);
                    };
                    if (account && !verified) {
                        rejectBeforeDispatch();
                        writeState(dir, { ...state, status: next.job.quota_turn ? "failed" : "blocked", quota_intervention: next.job.quota_turn ? true : undefined,
                            error: workerError(unavailable("Codex account changed before dispatch.")), updated_at: new Date().toISOString() });
                        release();
                        return;
                    }
                    const profileValid = !next.job.profile_path || (existsSync(next.job.profile_path) && createHash("sha256").update(readFileSync(next.job.profile_path)).digest("hex") === next.job.profile_hash);
                    if ((!next.initial && !session) || !profileValid) {
                        rejectBeforeDispatch();
                        appendFileSync(join(dir, "stderr.log"), !profileValid ? "Codex profile changed before queued continuation.\n" : "No persisted session ID for queued continuation.\n", { mode: 0o600 });
                        writeState(dir, { ...state, status: "blocked", updated_at: new Date().toISOString() });
                        release();
                        return;
                    }
                    const jobAccount = next.job.codex_account ?? next.job.interactive?.codex_account;
                    const latest = session ? readCodexSession(session, jobAccount?.home) : null;
                    const settings = next.job.interactive;
                    const interactive = state.transport === "app-server" || Boolean(settings?.approval_policy || settings?.snapshot_path);
                    const requested = (!interactive || state.native_completion) && accessRequested(settings);
                    const changed = (state.recovered_turn_id || state.native_completion) && (!latest || !jobAccount || !settings ||
                        (state.recovered_turn_id && (state.transport !== "app-server" || latest.turnId !== state.recovered_turn_id)) ||
                        (state.native_completion && (requested || interactive !== (state.transport === "app-server") ||
                            state.native_completion !== completionProof(latest, state.transport))) ||
                        !["completed", "stopped", "failed"].includes(latest.status) ||
                        latest.cwd !== next.job.cwd || (settings.model && latest.model !== settings.model) ||
                        (settings.model_provider && latest.modelProvider !== settings.model_provider) ||
                        (settings.reasoning_effort && latest.effort !== settings.reasoning_effort));
                    if (changed || (latest && ((jobAccount && latest.owner !== jobAccount.owner) || latest.id !== session ||
                        (process.platform !== "win32" && hasRolloutWriter(latest.path))))) {
                        rejectBeforeDispatch();
                        writeState(dir, { ...state, status: "blocked", error: workerError(unavailable("The original session, settings or exclusive writer could not be verified before dispatch. Check its latest turn.")), updated_at: new Date().toISOString() });
                        release();
                        return;
                    }
                    const claim = () => {
                        next.status = "dispatched";
                        saveJob(dir, next);
                        writeState(dir, { ...state, error: undefined, quota_intervention: undefined, status: "running",
                            turn_id: next.id, runtime_turn_id: undefined, updated_at: new Date().toISOString() });
                    };
                    if (next.job.quota_turn) {
                        const latest = session && account ? readCodexSession(session, account.home) : null;
                        if (!latest || latest.quotaFailure?.turn !== next.job.quota_turn || latest.owner !== account?.owner ||
                            hasRolloutWriter(latest.path) || all.some(job => job.id !== next.id && job.status === "pending") ||
                            latest.model !== next.job.quota_fence?.model || latest.cwd !== next.job.cwd ||
                            !quotaDispatch(next.job, claim, session).allowed) {
                            next.status = "cancelled";
                            next.job.prompt = "";
                            saveJob(dir, next);
                            if (all.some(job => job.status === "pending")) {
                                run = Promise.resolve();
                                return;
                            }
                            writeState(dir, { ...state, status: "failed", quota_intervention: true, updated_at: new Date().toISOString() });
                            release();
                            return;
                        }
                    }
                    else
                        claim();
                    const args = [...next.job.args.map((argument, index) => next.job.args[index - 1] === "--add-dir" ? installationPath(argument) : argument),
                        ...(state.native_completion && !interactive ? ["-c", `model_provider=${JSON.stringify(settings?.model_provider)}`,
                            "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.writable_roots=[]"] : []),
                        ...(session ? ["resume", session] : []), "-"];
                    appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ type: "agent_control.prompt", text: next.job.prompt, created_at: new Date().toISOString() }) + "\n", { mode: 0o600 });
                    const useAppServer = interactive || requested;
                    if (useAppServer && !next.job.interactive)
                        throw unavailable("The interactive worker binding is unavailable; do not replace its transport.");
                    if (useAppServer)
                        writeState(dir, { ...stateAt(dir), transport: "app-server" });
                    if (process.platform === "win32" && !useAppServer) {
                        try {
                            next.job.executable = requireCodexExecutable(next.job.executable === "codex" ? undefined : next.job.executable);
                        }
                        catch (error) {
                            next.status = "failed";
                            next.job.prompt = "";
                            saveJob(dir, next);
                            writeState(dir, { ...stateAt(dir), status: "failed", error: workerError(error) });
                            release();
                            return;
                        }
                    }
                    run = useAppServer ? runInteractiveTurn(dir, next, ownThread, session) : runTurn(dir, next, args, ownThread, session);
                });
                if (!run)
                    break;
                await run;
            }
            finally {
                if (sessionLock)
                    releaseCliSessionLock(sessionLock);
            }
        }
    }
    finally {
        release();
    }
}
async function runInteractiveTurn(dir, entry, ownThread, session) {
    const terminate = () => { requestCliStop(dir, "kill"); };
    process.on("SIGTERM", terminate);
    process.on("SIGINT", terminate);
    const event = (value) => {
        const line = JSON.stringify(value) + "\n";
        appendFileSync(join(dir, "events.jsonl"), line, { mode: 0o600 });
        if (value.type === "error" || value.type === "turn.failed")
            appendFileSync(join(dir, "stderr.log"), line, { mode: 0o600 });
    };
    let heartbeatAt = 0;
    const heartbeat = () => { if (Date.now() - heartbeatAt >= 1000) {
        heartbeatAt = Date.now();
        locked(dir, () => writeState(dir, { ...stateAt(dir), updated_at: new Date().toISOString() }));
    } };
    const heartbeatTimer = setInterval(heartbeat, 1000);
    try {
        const result = await runInteractiveCliTurn({ ...entry.job, ...entry.job.interactive }, {
            session, event,
            thread: id => locked(dir, () => {
                ownThread(id);
                writeState(dir, { ...stateAt(dir), thread_id: id, updated_at: new Date().toISOString() });
            }),
            turn: id => locked(dir, () => writeState(dir, { ...stateAt(dir), runtime_turn_id: id, updated_at: new Date().toISOString() })),
            heartbeat,
            stop: () => locked(dir, () => {
                if (existsSync(join(dir, "cancelled")))
                    return readFileSync(join(dir, "cancelled"), "utf8") === "kill" ? "kill" : "graceful";
                if (!existsSync(join(dir, "stop.json")))
                    return undefined;
                const request = JSON.parse(readFileSync(join(dir, "stop.json"), "utf8"));
                rmSync(join(dir, "stop.json"), { force: true });
                return request.turn_id === entry.id ? request.mode : undefined;
            }),
            dispatch: (send, turn) => locked(dir, () => {
                if (existsSync(join(dir, "cancelled")))
                    throw unavailable("The CLI worker was cancelled before dispatch.");
                // A separate CLI is unaware of Machiya's locks. It may have opened
                // this rollout while our app-server was resuming the thread.
                const state = stateAt(dir);
                if (session && turn && (state.native_completion || state.recovered_turn_id)) {
                    const settings = entry.job.interactive;
                    const latest = readCodexSession(session, (entry.job.codex_account ?? settings.codex_account)?.home);
                    if (!latest || hasRolloutWriter(latest.path, turn.pid) || latest.status === "running" ||
                        (state.recovered_turn_id && latest.turnId !== state.recovered_turn_id) ||
                        (state.native_completion && (state.native_completion !== completionProof(latest, state.transport) ||
                            accessRequested(settings) || latest.approvalPolicy !== turn.policy.approvalPolicy ||
                            !matchesCliSandbox(turn.policy.sandboxPolicy, latest.sandboxPolicy?.type, entry.job.cwd)))) {
                        throw unavailable("The CLI writer, turn or permissions changed during resume. No prompt was sent.");
                    }
                }
                if (!entry.job.quota_turn)
                    return send();
                const dispatched = quotaDispatch(entry.job, send);
                if (!dispatched.allowed)
                    throw unavailable("Quota recovery was paused before dispatch.");
                return dispatched.value;
            })
        });
        locked(dir, () => {
            const cancelled = existsSync(join(dir, "cancelled"));
            entry.status = cancelled ? "cancelled" : result.status === "waiting_for_input" ? "interrupted" : result.status;
            entry.job.prompt = "";
            saveJob(dir, entry);
            const status = cancelled ? "stopped" : result.status;
            event({ type: "agent_control.turn_finished", status });
            writeState(dir, { status: !cancelled && jobs(dir).some(job => job.status === "pending") ? "queued" : status,
                thread_id: result.thread_id, ...(result.error ? { error: result.error } : {}), transport: "app-server", exit_code: result.status === "completed" ? 0 : null, updated_at: new Date().toISOString() });
        });
    }
    catch (error) {
        // Unconfirmed process cleanup leaves the invocation claimed; another
        // supervisor must not start a competing writer for this session.
        const diagnostic = workerError(error);
        locked(dir, () => writeState(dir, { ...stateAt(dir), status: "blocked", error: diagnostic, updated_at: new Date().toISOString() }));
        event({ type: "error", ...diagnostic });
        throw error;
    }
    finally {
        clearInterval(heartbeatTimer);
        process.off("SIGTERM", terminate);
        process.off("SIGINT", terminate);
    }
}
function runTurn(dir, entry, args, ownThread, session) {
    return new Promise(resolve => {
        const child = spawn(entry.job.executable, args, { cwd: entry.job.cwd, env: { ...process.env, ...cliEnvironment(entry.job.codex_account?.home) }, detached: process.platform !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        let threadId = session, completed = false, failed = false, interrupted = false, cancelled = false, buffer = "";
        let signalled;
        const signalOwnedProcess = (signal) => {
            if (!child.pid)
                return;
            try {
                if (process.platform === "win32")
                    child.kill(signal);
                else
                    process.kill(-child.pid, signal);
            }
            catch { /* The owned child already exited. */ }
        };
        const signal = (mode) => {
            if (mode === "interrupt")
                interrupted = true;
            else
                cancelled = true;
            if (child.pid && signalled !== mode) {
                signalOwnedProcess(mode === "kill" ? "SIGKILL" : mode === "interrupt" ? "SIGINT" : "SIGTERM");
                signalled = mode;
            }
        };
        const terminate = () => signal("kill");
        process.on("SIGTERM", terminate);
        process.on("SIGINT", terminate);
        child.stdout.on("data", (chunk) => {
            appendFileSync(join(dir, "events.jsonl"), chunk, { mode: 0o600 });
            buffer += chunk.toString();
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                try {
                    const event = JSON.parse(line);
                    if (event.type === "turn.completed")
                        completed = true;
                    if (event.type === "turn.failed")
                        failed = true;
                    if (event.type === "error" || event.type === "turn.failed" || event.item?.type === "error")
                        appendFileSync(join(dir, "stderr.log"), line + "\n", { mode: 0o600 });
                    if (event.type === "thread.started" && typeof event.thread_id === "string") {
                        if (session && event.thread_id !== session) {
                            failed = true;
                            // Killing a process that violated continuity is a failure, not a user cancellation.
                            signalOwnedProcess("SIGKILL");
                        }
                        else {
                            try {
                                ownThread(event.thread_id);
                            }
                            catch {
                                failed = true;
                                signalOwnedProcess("SIGKILL");
                                continue;
                            }
                            threadId = event.thread_id;
                            locked(dir, () => writeState(dir, { ...stateAt(dir), thread_id: threadId, updated_at: new Date().toISOString() }));
                        }
                    }
                }
                catch { /* Retain incomplete or non-JSON diagnostics without inferring success. */ }
            }
        });
        child.stderr.on("data", (chunk) => appendFileSync(join(dir, "stderr.log"), chunk, { mode: 0o600 }));
        child.stdin.on("error", () => { });
        child.stdin.end(entry.job.prompt);
        let heartbeatAt = Date.now();
        const timer = setInterval(() => locked(dir, () => {
            if (existsSync(join(dir, "cancelled")))
                signal(readFileSync(join(dir, "cancelled"), "utf8") === "kill" ? "kill" : "graceful");
            else if (existsSync(join(dir, "stop.json"))) {
                const request = JSON.parse(readFileSync(join(dir, "stop.json"), "utf8"));
                if (request.turn_id === entry.id)
                    signal(request.mode);
                rmSync(join(dir, "stop.json"), { force: true });
            }
            if (Date.now() - heartbeatAt >= 1000) {
                heartbeatAt = Date.now();
                writeState(dir, { ...stateAt(dir), updated_at: new Date().toISOString() });
            }
        }), 100);
        let finished = false;
        const finish = (code) => {
            if (finished)
                return;
            finished = true;
            clearInterval(timer);
            process.off("SIGTERM", terminate);
            process.off("SIGINT", terminate);
            locked(dir, () => {
                const definitiveStop = cancelled || existsSync(join(dir, "cancelled"));
                const status = definitiveStop ? "stopped" : interrupted ? "waiting_for_input" : code === 0 && completed && !failed && threadId ? "completed" : "failed";
                entry.status = definitiveStop ? "cancelled" : interrupted ? "interrupted" : status === "completed" ? "completed" : "failed";
                entry.job.prompt = "";
                saveJob(dir, entry);
                appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ type: "agent_control.turn_finished", status }) + "\n", { mode: 0o600 });
                const pending = jobs(dir).some(job => job.status === "pending");
                writeState(dir, { status: pending && !definitiveStop ? "queued" : status, thread_id: threadId, exit_code: code, updated_at: new Date().toISOString() });
            });
            resolve();
        };
        child.on("error", () => finish(null));
        child.on("close", finish);
    });
}
if (process.argv[2] === "--supervise" && process.argv[3])
    void supervise(process.argv[3]);
