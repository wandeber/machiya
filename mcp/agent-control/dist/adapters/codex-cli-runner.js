import { readCodexSession } from "./codex-session.js";
import { hasRolloutWriter } from "./cli-writer.js";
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
import { AgentAccessStore } from "../core/agent-access.js";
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
export function enqueueCliJob(dir, job, initial) {
    mkdirSync(join(dir, "queue"), { recursive: true, mode: 0o700 });
    return locked(dir, () => {
        if (existsSync(join(dir, "cancelled")))
            throw unavailable("CLI worker was cancelled; no new work may be queued.");
        const exists = existsSync(join(dir, "state.json"));
        if (initial && exists)
            throw unavailable("This CLI worker already has an execution; continue its existing session instead.");
        const fingerprint = createHash("sha256").update(JSON.stringify(job)).digest("hex");
        // Keep the fingerprint after clearing terminal prompts so a retried phase
        // can recover its receipt without redispatching or accepting changed input.
        if (job.idempotency_key) {
            const previous = jobs(dir).find(entry => entry.job.idempotency_key === job.idempotency_key);
            if (previous) {
                if (previous.fingerprint !== fingerprint)
                    throw unavailable("This CLI continuation was already queued with different input.");
                return previous.id;
            }
        }
        const state = exists ? stateAt(dir) : { status: "queued", updated_at: new Date().toISOString() };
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
        writeState(dir, { ...state, error: state.status === "running" ? state.error : undefined, status: state.status === "running" ? "running" : "queued", updated_at: new Date().toISOString() });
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
    const owner = new Database(join(dir, "supervisor-lock.sqlite"));
    try {
        owner.pragma("busy_timeout = 0");
        owner.exec("BEGIN IMMEDIATE");
    }
    catch {
        owner.close();
        return;
    }
    let released = false;
    const release = () => { if (!released) {
        released = true;
        owner.exec("ROLLBACK");
        owner.close();
    } };
    try {
        writeFileSync(join(dir, "ready"), "ready", { mode: 0o600 });
        for (;;) {
            // A detached supervisor may outlive its login or pick up a queued job
            // from another client. Revalidate outside the cancellation lock.
            const candidate = jobs(dir).find(entry => entry.status === "pending");
            const account = candidate?.job.codex_account;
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
                    writeState(dir, { ...stateAt(dir), status: "blocked", updated_at: new Date().toISOString() });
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
                if (next.job.codex_account && !verified) {
                    next.status = "failed";
                    next.job.prompt = "";
                    saveJob(dir, next);
                    writeState(dir, { ...state, status: next.job.quota_turn ? "failed" : "blocked", quota_intervention: next.job.quota_turn ? true : undefined,
                        error: workerError(unavailable("Codex account changed before dispatch.")), updated_at: new Date().toISOString() });
                    release();
                    return;
                }
                const profileValid = !next.job.profile_path || (existsSync(next.job.profile_path) && createHash("sha256").update(readFileSync(next.job.profile_path)).digest("hex") === next.job.profile_hash);
                if ((!next.initial && !session) || !profileValid) {
                    next.status = "failed";
                    next.job.prompt = "";
                    saveJob(dir, next);
                    appendFileSync(join(dir, "stderr.log"), !profileValid ? "Codex profile changed before queued continuation.\n" : "No persisted session ID for queued continuation.\n", { mode: 0o600 });
                    writeState(dir, { ...state, status: "blocked", updated_at: new Date().toISOString() });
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
                    ...(session ? ["resume", session] : []), "-"];
                appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ type: "agent_control.prompt", text: next.job.prompt, created_at: new Date().toISOString() }) + "\n", { mode: 0o600 });
                let interactive = state.transport === "app-server" || Boolean(next.job.interactive?.approval_policy || next.job.interactive?.snapshot_path);
                if (next.job.interactive) {
                    const accessDb = new Database(installationPath(next.job.interactive.db_path));
                    try {
                        interactive ||= Boolean(new AgentAccessStore(accessDb).getAgentAccess(next.job.interactive.agent_id).requested);
                    }
                    finally {
                        accessDb.close();
                    }
                }
                if (interactive && !next.job.interactive)
                    throw unavailable("The interactive worker binding is unavailable; do not replace its transport.");
                if (interactive)
                    writeState(dir, { ...stateAt(dir), transport: "app-server" });
                if (process.platform === "win32" && !interactive) {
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
                run = interactive ? runInteractiveTurn(dir, next, session) : runTurn(dir, next, args, session);
            });
            if (!run)
                break;
            await run;
        }
    }
    finally {
        release();
    }
}
async function runInteractiveTurn(dir, entry, session) {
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
            thread: id => locked(dir, () => writeState(dir, { ...stateAt(dir), thread_id: id, updated_at: new Date().toISOString() })),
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
            dispatch: send => locked(dir, () => {
                if (existsSync(join(dir, "cancelled")))
                    throw unavailable("The CLI worker was cancelled before dispatch.");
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
function runTurn(dir, entry, args, session) {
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
