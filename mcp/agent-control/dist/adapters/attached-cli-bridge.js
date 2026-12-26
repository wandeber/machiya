import { externalQuotaSince, codexQuotaPolicy } from "../usage/codex-quota-policy.js";
import { verifyQuotaBeforeDispatch } from "../usage/codex-capacity.js";
import Database from "../storage/database.js";
import { createHash, randomUUID } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { cliEnvironment, serviceCodexHome } from "../usage/codex-cli-profiles.js";
import { verifyCodexAccount } from "./codex-account.js";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { defaultControlHome } from "../core/paths.js";
import { installationPath } from "../core/machiya-identity.js";
import { ControllerError } from "../core/errors.js";
import { readCodexSession, isCliSession } from "./codex-session.js";
import { hasRolloutWriter, discoverCliWriter } from "./cli-writer.js";
import { takeCliSessionLock, releaseCliSessionLock, managedCliOwner } from "./codex-cli-session-lock.js";
import { spawnDetachedSupervisor } from "../core/detached-supervisor.js";
const bridgeDir = (id) => join(defaultControlHome(), "attached-cli", id);
function takeLock(path) {
    const database = new Database(path);
    try {
        database.pragma("busy_timeout = 0");
        // SQLite owns the process lock, including automatic release after a crash.
        database.exec("BEGIN IMMEDIATE");
        return database;
    }
    catch {
        database.close();
        return null;
    }
}
function releaseLock(database) { try {
    database.exec("ROLLBACK");
}
finally {
    database.close();
} }
function mutateQueue(dir, action) {
    const lock = takeLock(join(dir, "dispatch-lock.sqlite"));
    if (!lock)
        throw new ControllerError("A CLI dispatch is crossing its acceptance boundary; retry interruption after its next event.", "backend_unavailable");
    try {
        return action();
    }
    finally {
        releaseLock(lock);
    }
}
function config(profile, home = serviceCodexHome()) {
    const basePath = join(home, "config.toml"), profilePath = profile ? join(home, `${profile}.config.toml`) : null;
    const baseText = existsSync(basePath) ? readFileSync(basePath, "utf8") : "";
    const profileText = profilePath && existsSync(profilePath) ? readFileSync(profilePath, "utf8") : "";
    const base = parse(baseText), inline = profile ? base.profiles?.[profile] : undefined;
    if (profile && !profileText && !inline)
        throw new Error("The session's Codex profile is not configured on this host.");
    return { values: { ...base, ...inline, ...parse(profileText) }, fingerprint: createHash("sha256").update(baseText + "\0" + profileText).digest("hex") };
}
export function resolveCliContinuity(threadId, requestedProfile, writer, account) {
    if (process.platform === "win32")
        throw new Error("Use the owning app-server endpoint for Windows CLI control.");
    const session = readCodexSession(threadId, account?.home);
    if (!isCliSession(session, account))
        throw new ControllerError("This session is not a verified CLI session. Use Codex Desktop messaging or connect its owning app-server.", "unsupported_operation");
    if (!session?.cwd || !session.model || !session.modelProvider)
        throw new Error("Persistent model, provider and directory are required to continue the existing CLI identity.");
    if (!writer && hasRolloutWriter(session.path))
        throw new ControllerError("The current rollout writer is not an exclusive CLI process. Connect its owning app-server.", "unsupported_operation");
    if (requestedProfile && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(requestedProfile))
        throw new Error("Invalid Codex profile name.");
    if (requestedProfile && writer?.profile && requestedProfile !== writer.profile)
        throw new Error("The requested profile differs from the running session's original profile.");
    const profile = requestedProfile ?? writer?.profile;
    const dir = bridgeDir(threadId);
    if (writer && existsSync(dir)) {
        for (const file of readdirSync(dir).filter(f => f.endsWith(".json"))) {
            const queued = JSON.parse(readFileSync(join(dir, file), "utf8"));
            if (queued.state === "dispatched" && queued.writer?.pid === writer.pid && queued.writer.started === writer.started
                && queued.continuity.model === session.model && queued.continuity.profile === profile && queued.continuity.codex_account?.home === account?.home && config(profile, account?.home).fingerprint === queued.continuity.fingerprint)
                return queued.continuity;
        }
    }
    if (writer?.unsupportedOverrides)
        throw new Error("The CLI has additional configuration overrides not present in persisted session metadata; its original configuration must be recovered before continuation.");
    const resolved = config(profile, account?.home);
    const provider = resolved.values.model_provider ?? "openai";
    if (session.modelProvider && provider !== session.modelProvider)
        throw new Error("Configure or supply the original provider profile before continuing this CLI session.");
    if (profile && resolved.values.model !== session.model)
        throw new Error("The profile's model differs from the existing session.");
    return { ...(account ? { codex_account: account } : {}), thread_id: threadId, cwd: session.cwd, model: session.model, profile, fingerprint: resolved.fingerprint, effort: session.effort, approval_policy: session.approvalPolicy, sandbox_policy: session.sandboxPolicy,
        executable: writer?.executable ?? process.env.AGENT_CONTROL_CODEX_CLI_BIN ?? "codex" };
}
function save(path, value) {
    const temp = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, path);
}
export function queueCliMessage(continuity, prompt, fence) {
    const current = readCodexSession(continuity.thread_id, continuity.codex_account?.home);
    if (!isCliSession(current, continuity.codex_account) || (continuity.quota_turn && current?.quotaFailure?.turn !== continuity.quota_turn))
        throw new ControllerError("CLI continuation cannot control this session. Reattach through its owning app-server.", "unsupported_operation");
    if (config(continuity.profile, continuity.codex_account?.home).fingerprint !== continuity.fingerprint)
        throw new ControllerError("Codex configuration changed since attachment; reattach after reviewing the same model/provider.", "unsupported_operation");
    const owner = managedCliOwner(continuity.thread_id, continuity.codex_account, fence?.database ?? continuity.quota_policy?.database);
    if (owner)
        throw new ControllerError(`This conversation is owned by managed agent ${owner}. Continue it through Machiya instead of creating an attached CLI receipt.`, "unsupported_operation");
    const dir = bridgeDir(continuity.thread_id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const id = `${Date.now()}-${process.hrtime.bigint().toString().padStart(24, "0")}-${randomUUID()}`;
    save(join(dir, `${id}.json`), { id, continuity, prompt, state: "pending", ...(fence ? { dispatch_fence: fence } : {}) });
    ensureCliBridge(continuity.thread_id);
    return id;
}
export function cliQueueState(threadId) {
    const dir = bridgeDir(threadId);
    if (!existsSync(dir))
        return { pending: 0, uncertain: 0, failed: 0 };
    const messages = readdirSync(dir).filter(f => f.endsWith(".json")).sort().map(f => { try {
        return JSON.parse(readFileSync(join(dir, f), "utf8"));
    }
    catch {
        return null;
    } });
    const latest = messages.filter(Boolean).at(-1);
    // Retain failure history on disk without making a later explicitly requested success permanently blocked.
    return { pending: messages.filter(m => m && ["pending", "dispatched"].includes(m.state)).length,
        uncertain: latest?.state === "uncertain" ? 1 : 0, failed: latest?.state === "failed" ? 1 : 0 };
}
export function cancelQueuedCliMessages(threadId, messageId, reason) {
    const dir = bridgeDir(threadId);
    let cancelled = 0;
    if (!existsSync(dir))
        return cancelled;
    mutateQueue(dir, () => {
        for (const file of readdirSync(dir).filter(f => f.endsWith(".json"))) {
            const path = join(dir, file), value = JSON.parse(readFileSync(path, "utf8"));
            if (value.state === "pending" && (messageId === undefined || value.id === messageId)) {
                if (reason)
                    value.error = reason;
                value.state = "cancelled";
                value.prompt = "";
                save(path, value);
                cancelled++;
            }
        }
    });
    return cancelled;
}
const starts = new Map();
const starting = new Set();
export function ensureCliBridge(threadId) {
    const key = bridgeDir(threadId);
    if (starting.has(key) || !cliQueueState(threadId).pending || Date.now() - (starts.get(key) ?? 0) < 5000)
        return;
    starts.set(key, Date.now());
    starting.add(key);
    const bundled = fileURLToPath(new URL("./attached-cli-bridge.js", import.meta.url));
    const entry = existsSync(bundled) ? bundled : fileURLToPath(new URL("../../dist/adapters/attached-cli-bridge.js", import.meta.url));
    const env = { ...process.env, AGENT_CONTROL_HOME: defaultControlHome() };
    delete env.AGENT_CONTROL_ADMIN_KEY;
    delete env.AGENT_CONTROL_TOKEN;
    const logFile = join(key, "supervisor.log");
    void spawnDetachedSupervisor(entry, ["--attached-bridge", threadId], { cwd: key, env, logFile })
        .catch(error => {
        try {
            appendFileSync(logFile, `Supervisor startup failed: ${error.message}\n`, { mode: 0o600 });
        }
        catch { /* The owning runtime directory may already have been removed. */ }
    })
        .finally(() => starting.delete(key));
}
const pause = () => new Promise(resolve => setTimeout(resolve, 1000));
const birth = (pid) => { try {
    return execFileSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}
catch {
    return "";
} };
function withDispatchFence(entry, action) {
    const fence = entry.dispatch_fence;
    const policy = entry.continuity.quota_policy;
    const recordedDatabase = fence?.database ?? policy?.database;
    if (!recordedDatabase)
        return action();
    const database = installationPath(recordedDatabase);
    // Hold the controller's write reservation through spawn. A cancellation
    // committed before dispatch wins even if the sending MCP process has died.
    if (!existsSync(database))
        return undefined;
    const db = takeLock(database);
    if (!db)
        throw new ControllerError("Controller cancellation is being reconciled; dispatch will retry.", "backend_unavailable");
    try {
        if (policy) {
            const owner = entry.continuity.codex_account?.owner;
            if (!owner || externalQuotaSince(db, owner) !== policy.since || codexQuotaPolicy(db, owner)?.revision !== policy.revision)
                return;
        }
        if (!fence)
            return action();
        const allowed = db.prepare(`select json_extract(a.backend_handle_json, '$.manual_stop_at') as paused from agents a join runs r on r.run_id = a.run_id
      where a.agent_id = ? and a.run_id = ? and a.unregistered_at is null
      and a.status not in ('stopping', 'stopped') and r.status not in ('stopping', 'stopped','paused','cancelled')`).get(fence.agent_id, fence.run_id);
        if (!allowed)
            return;
        if (entry.continuity.quota_turn) {
            const session = readCodexSession(entry.continuity.thread_id, entry.continuity.codex_account?.home);
            const paused = allowed.paused;
            if (!session?.turnStartedAt || (paused && paused >= session.turnStartedAt))
                return;
        }
        return action();
    }
    finally {
        releaseLock(db);
    }
}
export async function superviseAttachedCli(threadId) {
    const dir = bridgeDir(threadId), lock = join(dir, "supervisor");
    if (!existsSync(dir))
        return;
    const supervisorLock = takeLock(join(dir, "supervisor-lock.sqlite"));
    if (!supervisorLock)
        return;
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, "owner"), JSON.stringify({ pid: process.pid, started: birth(process.pid) }), { mode: 0o600 });
    try {
        for (;;) {
            const files = readdirSync(dir).filter(f => f.endsWith(".json")).sort();
            const entry = files.map(file => ({ path: join(dir, file), value: JSON.parse(readFileSync(join(dir, file), "utf8")) })).find(e => ["pending", "dispatched"].includes(e.value.state));
            if (!entry)
                break;
            const { path } = entry;
            const account = entry.value.continuity.codex_account;
            let value = entry.value;
            let sessionLock = takeCliSessionLock(threadId, account);
            const unlock = () => { if (sessionLock) {
                releaseCliSessionLock(sessionLock);
                sessionLock = null;
            } };
            if (!sessionLock) {
                await pause();
                continue;
            }
            try {
                const revalidated = JSON.parse(readFileSync(path, "utf8"));
                if (!["pending", "dispatched"].includes(revalidated.state))
                    continue;
                value = revalidated;
                if (value.state === "dispatched") {
                    // A crash after the dispatch fence has uncertain acceptance. Never resend it.
                    mutateQueue(dir, () => {
                        const current = JSON.parse(readFileSync(path, "utf8"));
                        if (current.state !== "dispatched")
                            return;
                        current.state = "uncertain";
                        current.error = "The previous supervisor stopped after dispatch; inspect the exact session before retrying.";
                        save(path, current);
                    });
                    break;
                }
                const managed = managedCliOwner(threadId, account, value.dispatch_fence?.database ?? value.continuity.quota_policy?.database);
                if (managed) {
                    mutateQueue(dir, () => {
                        const current = JSON.parse(readFileSync(path, "utf8"));
                        if (current.state !== "pending")
                            return;
                        current.state = "failed";
                        current.prompt = "";
                        current.error = `This conversation is owned by managed agent ${managed}. Continue it through Machiya instead of attached CLI exec.`;
                        save(path, current);
                    });
                    continue;
                }
                const session = readCodexSession(threadId, account?.home);
                if (session && (!isCliSession(session, account) || !discoverCliWriter(session.path) && hasRolloutWriter(session.path))) {
                    try {
                        mutateQueue(dir, () => {
                            const current = JSON.parse(readFileSync(path, "utf8"));
                            if (current.state !== "pending")
                                return;
                            current.state = "failed";
                            current.error = "CLI continuation cannot control this session. Use its owning app-server or Codex Desktop messaging.";
                            save(path, current);
                        });
                    }
                    catch (error) {
                        if (!(error instanceof ControllerError && error.reason === "backend_unavailable"))
                            throw error;
                        await pause();
                    }
                    continue;
                }
                if (!session || !["completed", "stopped", "failed"].includes(session.status) || hasRolloutWriter(session.path)) {
                    unlock();
                    await pause();
                    continue;
                }
                if (account) {
                    const verified = value.continuity.quota_policy
                        ? session.quotaFailure && await verifyQuotaBeforeDispatch(account, session.quotaFailure, value.continuity.quota_policy.allowCredits) && account
                        : await verifyCodexAccount(account.id, account).catch(() => undefined);
                    const latest = readCodexSession(threadId, account.home);
                    if (!verified || !isCliSession(latest, verified) || latest?.cwd !== value.continuity.cwd || latest.model !== value.continuity.model ||
                        latest.path !== session.path || latest.lastIndex !== session.lastIndex || hasRolloutWriter(latest.path) ||
                        (value.continuity.quota_turn && latest.quotaFailure?.turn !== value.continuity.quota_turn)) {
                        mutateQueue(dir, () => {
                            if (JSON.parse(readFileSync(path, "utf8")).state !== "pending")
                                return;
                            value.state = "failed";
                            value.prompt = "";
                            value.error = "The original Codex account or turn changed.";
                            save(path, value);
                        });
                        continue;
                    }
                }
                if (config(value.continuity.profile, account?.home).fingerprint !== value.continuity.fingerprint) {
                    value.state = "failed";
                    value.error = "Codex configuration changed before continuation.";
                    save(path, value);
                    continue;
                }
                const args = ["exec", "--json", "--skip-git-repo-check"];
                if (value.continuity.profile)
                    args.push("--profile", value.continuity.profile);
                if (value.continuity.effort)
                    args.push("-c", `model_reasoning_effort=${JSON.stringify(value.continuity.effort)}`);
                if (value.continuity.approval_policy)
                    args.push("-c", `approval_policy=${JSON.stringify(value.continuity.approval_policy)}`);
                const sandbox = value.continuity.sandbox_policy;
                if (sandbox && ["read-only", "workspace-write", "danger-full-access"].includes(String(sandbox.type)))
                    args.push("--sandbox", String(sandbox.type));
                if (sandbox?.type === "workspace-write") {
                    if (typeof sandbox.network_access === "boolean")
                        args.push("-c", `sandbox_workspace_write.network_access=${sandbox.network_access}`);
                    if (Array.isArray(sandbox.writable_roots))
                        args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(sandbox.writable_roots)}`);
                }
                args.push("--model", value.continuity.model, "resume", threadId, "-");
                let dispatched;
                try {
                    dispatched = mutateQueue(dir, () => {
                        if (JSON.parse(readFileSync(path, "utf8")).state !== "pending")
                            return undefined;
                        const accepted = withDispatchFence(value, () => {
                            value.state = "dispatched";
                            value.baseline = session.lastIndex;
                            save(path, value);
                            return new Promise(resolve => {
                                const child = spawn(value.continuity.executable, args, { cwd: value.continuity.cwd, env: { ...process.env, ...cliEnvironment(account?.home) }, stdio: ["pipe", "pipe", "pipe"] });
                                if (child.pid) {
                                    value.writer = { pid: child.pid, started: birth(child.pid) };
                                    save(path, value);
                                }
                                child.stdin.on("error", () => { });
                                child.stdin.end(value.prompt);
                                let buffer = "", wrongIdentity = false;
                                child.stdout.on("data", chunk => {
                                    buffer += String(chunk);
                                    const lines = buffer.split("\n");
                                    buffer = lines.pop() ?? "";
                                    for (const line of lines) {
                                        try {
                                            const event = JSON.parse(line);
                                            if (event.type === "thread.started" && event.thread_id !== threadId) {
                                                wrongIdentity = true;
                                                child.kill("SIGINT");
                                            }
                                        }
                                        catch { /* Ignore non-JSON diagnostics, never infer acceptance from them. */ }
                                    }
                                });
                                child.stderr.on("data", chunk => appendFileSync(join(dir, `${value.id}.log`), chunk, { mode: 0o600 }));
                                let finished = false;
                                const finish = (ok) => {
                                    if (finished)
                                        return;
                                    finished = true;
                                    const observed = readCodexSession(threadId, account?.home);
                                    const completed = ok && !wrongIdentity && observed?.status === "completed" && observed.lastIndex > (value.baseline ?? -1);
                                    value.state = completed ? "completed" : observed?.status === "stopped" ? "cancelled" : "failed";
                                    if (value.state === "failed")
                                        value.error = "The exact-session CLI continuation did not produce successful completion evidence.";
                                    value.prompt = "";
                                    save(path, value);
                                    resolve();
                                };
                                child.once("error", () => finish(false));
                                child.once("close", code => finish(code === 0));
                            });
                        });
                        if (!accepted) {
                            value.state = "cancelled";
                            value.prompt = "";
                            save(path, value);
                        }
                        return accepted;
                    });
                }
                catch (error) {
                    if (error instanceof ControllerError && error.reason === "backend_unavailable") {
                        unlock();
                        await pause();
                        continue;
                    }
                    throw error;
                }
                await dispatched;
            }
            finally {
                unlock();
            }
        }
    }
    finally {
        rmSync(lock, { recursive: true, force: true });
        releaseLock(supervisorLock);
    }
}
if (process.argv[2] === "--attached-bridge" && process.argv[3])
    await superviseAttachedCli(process.argv[3]);
