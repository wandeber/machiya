/** Durable Pi supervisor. One claimed invocation owns one exact session writer. */
import Database from "../storage/database.js";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ControllerError, workerError } from "../core/errors.js";
import { piSandboxCommand } from "./pi-sandbox.js";
import { piInstructionsHash, piVerificationExtension, preparePiConfiguredRuntime } from "./pi-configured-runtime.js";
import { piToolSelection } from "./pi-tool-selection.js";
import { installationPath } from "../core/machiya-identity.js";
const unavailable = (message) => new ControllerError(message, "unsupported_operation");
const now = () => new Date().toISOString();
export function writePiState(dir, state) { save(join(dir, "state.json"), state); }
export function readPiState(dir) { return JSON.parse(readFileSync(join(dir, "state.json"), "utf8")); }
function save(path, value) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    renameSync(temporary, path);
}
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
function entries(dir) {
    return readdirSync(join(dir, "queue")).filter(name => name.endsWith(".json")).sort()
        .map(name => JSON.parse(readFileSync(join(dir, "queue", name), "utf8")));
}
function saveEntry(dir, entry) { save(join(dir, "queue", `${entry.id}.json`), entry); }
export function piConfigHash(dir) {
    const config = join(dir, "pi-config");
    return createHash("sha256").update(["models.json", "auth.json", "settings.json", "provider-environment.json"].map(name => name + "\0" + (existsSync(join(config, name)) ? readFileSync(join(config, name), "utf8") : "")).join("\0")).digest("hex");
}
export function enqueuePiJob(dir, job, initial) {
    mkdirSync(join(dir, "queue"), { recursive: true, mode: 0o700 });
    return locked(dir, () => {
        if (existsSync(join(dir, "cancelled")))
            throw unavailable("Pi worker was cancelled; no new work may be queued.");
        const previous = existsSync(join(dir, "state.json")) ? readPiState(dir) : undefined;
        if (initial && previous)
            throw unavailable("This Pi worker already has an execution; continue its existing session.");
        if (previous?.status === "blocked")
            throw unavailable("The previous Pi writer is unconfirmed; no continuation may be queued.");
        if (!initial && !previous?.session_id && !["running", "queued"].includes(previous?.status ?? ""))
            throw unavailable("Pi has no verified persistent session to continue.");
        if (job.config_hash !== piConfigHash(dir))
            throw unavailable("The pinned Pi provider configuration changed.");
        const id = `${Date.now()}-${process.hrtime.bigint().toString().padStart(24, "0")}-${randomUUID()}`;
        saveEntry(dir, { id, initial, status: "pending", job });
        writePiState(dir, { ...previous, status: previous?.status === "running" ? "running" : "queued", updated_at: now() });
        return id;
    });
}
export function requestPiStop(dir, mode) {
    return locked(dir, () => {
        const state = readPiState(dir);
        if (mode !== "interrupt") {
            writeFileSync(join(dir, "cancelled"), mode, { mode: 0o600 });
            for (const entry of entries(dir).filter(entry => entry.status === "pending")) {
                entry.status = "cancelled";
                entry.job.prompt = "";
                saveEntry(dir, entry);
            }
        }
        else if (existsSync(join(dir, "cancelled")))
            throw unavailable("Pi worker was cancelled; it cannot be interrupted for continuation.");
        const target = state.status === "running" ? state.turn_id : undefined;
        if (target)
            save(join(dir, "stop.json"), { turn_id: target, mode });
        else if (mode !== "interrupt" && state.status !== "blocked")
            writePiState(dir, { ...state, status: "stopped", updated_at: now() });
        return target;
    });
}
export async function supervisePi(dir) {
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
        writeFileSync(join(dir, "ready"), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
        for (;;) {
            let next;
            locked(dir, () => {
                const all = entries(dir);
                if (all.some(entry => entry.status === "dispatched")) {
                    // A dead supervisor does not prove that its child stopped. Never replay.
                    writePiState(dir, { ...readPiState(dir), status: "blocked", updated_at: now(),
                        error: workerError(unavailable("The previous Pi writer did not confirm exit; continuity is unavailable.")) });
                    release();
                    return;
                }
                next = all.find(entry => entry.status === "pending");
                if (!next || existsSync(join(dir, "cancelled"))) {
                    next = undefined;
                    release();
                    return;
                }
                next.status = "dispatched";
                saveEntry(dir, next);
                writePiState(dir, { ...readPiState(dir), status: "running", turn_id: next.id, error: undefined, updated_at: now() });
            });
            if (!next)
                break;
            await runPiTurn(dir, next);
        }
    }
    finally {
        release();
    }
}
function redact(value) {
    return value.replace(/(bearer\s+|api[_-]?key["\s:=]+|authorization["\s:=]+)[^\s,"}]+/gi, "$1[redacted]")
        .replace(/sk-[A-Za-z0-9_-]+/g, "[redacted]");
}
function diagnostic(dir, value) { appendFileSync(join(dir, "stderr.log"), redact(value), { mode: 0o600 }); }
function textParts(value) {
    return Array.isArray(value) ? value.filter(part => part && typeof part === "object" && ["text", "toolCall"].includes(String(part.type))) : [];
}
/** Persist public text/tool progress only. Thinking blocks and control responses never enter the journal. */
function journal(dir, event) {
    let projected;
    if (event.type === "message_end" && event.message && typeof event.message === "object") {
        const message = event.message;
        if (message.role === "assistant")
            projected = { type: "message_end", message: { role: "assistant", content: textParts(message.content),
                    timestamp: message.timestamp, stopReason: message.stopReason, usage: message.usage } };
    }
    else if (["tool_execution_start", "tool_execution_update", "tool_execution_end"].includes(String(event.type))) {
        const result = (event.result ?? event.partialResult);
        projected = { type: event.type, toolCallId: event.toolCallId, toolName: event.toolName, args: event.args,
            ...(result ? { result: { content: textParts(result.content) } } : {}), isError: event.isError };
    }
    if (projected)
        appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ ...projected, created_at: now() }) + "\n", { mode: 0o600 });
}
async function runPiTurn(dir, entry) {
    const previous = readPiState(dir), job = entry.job;
    const sessionRoot = realpathSync(join(dir, "pi", "sessions"));
    let child;
    let childClosed = false, exitCode = null, settled = false, aborted = false;
    let requestedStop;
    let failure, sessionId = previous.session_id, sessionFile = previous.session_file, modelHash = previous.model_hash;
    let lastAssistant;
    let portable;
    let attestation, promptDispatched = false;
    const pending = new Map();
    let nextId = 0;
    const send = (value) => {
        if (!child?.stdin || child.stdin.destroyed)
            throw new Error("Pi RPC input is closed.");
        child.stdin.write(JSON.stringify(value) + "\n");
    };
    const request = (type, payload = {}) => new Promise((resolve, reject) => {
        const id = `agent-control-${++nextId}`;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Pi RPC ${type} did not acknowledge within 30 seconds.`)); }, 30_000);
        pending.set(id, { resolve, reject, timer });
        try {
            send({ id, type, ...payload });
        }
        catch (error) {
            clearTimeout(timer);
            pending.delete(id);
            reject(error);
        }
    });
    const signal = (mode) => { if (child?.pid) {
        try {
            process.kill(-child.pid, mode);
        }
        catch { /* Already exited. */ }
    } };
    const cancellation = new AbortController();
    const terminate = () => {
        // An external supervisor signal is not successful completion or a user
        // interrupt. Preserve failure while still verifying the owned child exits.
        failure ??= new Error("The Pi supervisor was terminated during an active turn.");
        requestedStop = "kill";
        cancellation.abort(failure);
        signal("SIGKILL");
    };
    let heartbeat;
    let shutdownTimer;
    let shutdown = () => { };
    process.on("SIGTERM", terminate);
    process.on("SIGINT", terminate);
    let stopSent = false;
    heartbeat = setInterval(() => {
        locked(dir, () => {
            if (existsSync(join(dir, "cancelled")))
                requestedStop = readFileSync(join(dir, "cancelled"), "utf8") === "kill" ? "kill" : "graceful";
            else if (existsSync(join(dir, "stop.json"))) {
                const stop = JSON.parse(readFileSync(join(dir, "stop.json"), "utf8"));
                if (stop.turn_id === entry.id)
                    requestedStop = stop.mode;
                rmSync(join(dir, "stop.json"), { force: true });
            }
            writePiState(dir, { ...readPiState(dir), updated_at: now() });
        });
        if (requestedStop && !stopSent) {
            if (!child) {
                cancellation.abort(unavailable("Pi was stopped during runtime preparation."));
                return;
            }
            stopSent = true;
            if (requestedStop === "kill")
                signal("SIGKILL");
            else
                void request("abort").then(shutdown).catch(error => { failure ??= error; signal("SIGKILL"); });
        }
    }, 100);
    try {
        if (job.config_hash !== piConfigHash(dir))
            throw unavailable("The pinned Pi provider configuration changed before dispatch.");
        if (!existsSync(job.executable) || createHash("sha256").update(readFileSync(job.executable)).digest("hex") !== job.executable_hash) {
            throw unavailable("The pinned Pi executable changed or disappeared; no replacement was started.");
        }
        if (!entry.initial && (!sessionId || !sessionFile || !existsSync(sessionFile)))
            throw unavailable("The exact Pi session file is unavailable; no replacement was started.");
        if (!entry.initial) {
            // Only a verified installation alias may change the lexical path of a
            // saved session; arbitrary nested symlinks still fail the exact check.
            if (resolve(sessionFile) !== sessionFile)
                throw unavailable("The exact Pi session path changed.");
            sessionFile = installationPath(sessionFile);
            if (realpathSync(sessionFile) !== sessionFile || !sessionFile.startsWith(sessionRoot + "/"))
                throw unavailable("The exact Pi session path changed.");
            let header;
            try {
                header = JSON.parse(readFileSync(sessionFile, "utf8").split("\n")[0]);
            }
            catch {
                throw unavailable("The persistent Pi session header is unavailable.");
            }
            if (header.type !== "session" || header.id !== sessionId || typeof header.cwd !== "string" || realpathSync(header.cwd) !== job.cwd) {
                throw unavailable("The persistent Pi session identity or working directory changed.");
            }
        }
        if (job.snapshot_path || job.snapshot_hash) {
            if (!job.snapshot_path || !job.snapshot_hash || !job.agent_id || !job.run_id || !job.db_path)
                throw unavailable("Pi configured-agent binding is incomplete.");
            portable = await preparePiConfiguredRuntime({ dir, snapshot_path: job.snapshot_path, snapshot_hash: job.snapshot_hash,
                signal: cancellation.signal, principal: { agent_id: job.agent_id, run_id: job.run_id, db_path: job.db_path, token: readFileSync(join(dir, "credential"), "utf8"), flow_instance_id: job.flow_instance_id, step_instance_id: job.step_instance_id },
                bindThread: thread => locked(dir, () => writePiState(dir, { ...readPiState(dir), tool_host_thread_id: thread, updated_at: now() })) });
            if (previous.tool_catalog_hash && previous.tool_catalog_hash !== portable.catalog_hash)
                throw unavailable("The selected tool catalog or permissions changed after launch; no prompt was sent.");
            locked(dir, () => writePiState(dir, { ...readPiState(dir), tool_catalog_hash: portable.catalog_hash, updated_at: now() }));
            writeFileSync(join(dir, "pi-config", "instructions.md"), portable.instructions, { mode: 0o600 });
        }
        cancellation.signal.throwIfAborted();
        const selection = piToolSelection(job.sandbox, portable);
        if (portable)
            writeFileSync(join(dir, "pi-config", "verify.mjs"), piVerificationExtension({ ...selection, catalog_hash: portable.catalog_hash }), { mode: 0o600 });
        const args = ["--mode", "rpc", "--model", job.model, "--session-dir", sessionRoot,
            ...(entry.initial ? ["--session-id", randomUUID()] : ["--session", sessionFile]),
            "--no-extensions", ...(portable ? ["-e", "builtin:mcp", "-e", "builtin:tool-search", "-e", join(dir, "pi-config", "verify.mjs"), "--no-context-files", "--append-system-prompt", join(dir, "pi-config", "instructions.md"), ...portable.skills.flatMap(path => ["--skill", path])] : ["--no-mcp"]), "--no-skills", "--no-prompt-templates", "--no-themes", "--no-approve", "--offline",
            "--tools", selection.allowed.join(","),
            ...(job.thinking ? ["--thinking", job.thinking] : [])];
        const sandbox = piSandboxCommand(job.executable, args, job.cwd, join(dir, "pi"), job.sandbox, join(dir, "pi-config"), { read: job.read_artifacts, write: job.write_artifacts });
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "LANG", "TZ", "TERM", "COLORTERM", "__CF_USER_TEXT_ENCODING"].includes(name) || name.startsWith("LC_")));
        const selectedEnvironment = JSON.parse(readFileSync(join(dir, "pi-config", "provider-environment.json"), "utf8"));
        for (const [name, value] of Object.entries(selectedEnvironment)) {
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || /^(?:AGENT_CONTROL_|CODEX_|BROWSER_USE_|NODE_REPL_|CUA_|NODE_OPTIONS$|NODE_PATH$)/.test(name) || typeof value !== "string")
                throw unavailable("The selected Pi provider references an unsafe host environment variable.");
            env[name] = value;
        }
        Object.assign(env, { PI_CODING_AGENT_DIR: join(dir, "pi-config"), PI_CODING_AGENT_SESSION_DIR: sessionRoot,
            PI_OFFLINE: "1", PI_TELEMETRY: "0", TMPDIR: join(dir, "pi", "tmp"), TMP: join(dir, "pi", "tmp"), TEMP: join(dir, "pi", "tmp") });
        child = spawn(sandbox.command, sandbox.args, { cwd: job.cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
        const closed = new Promise(resolve => {
            child.once("error", error => { failure ??= error; });
            child.once("close", code => { childClosed = true; exitCode = code; for (const item of pending.values()) {
                clearTimeout(item.timer);
                item.reject(new Error("Pi RPC exited before its response."));
            } pending.clear(); resolve(); });
        });
        let rejectShutdown = () => { };
        const shutdownExpired = new Promise((_, reject) => { rejectShutdown = reject; });
        const exit = Promise.race([closed, shutdownExpired]);
        // A very fast settle can precede prompt acknowledgement; retain the error
        // for the awaited exit without creating an unhandled-rejection side effect.
        void exit.catch(() => undefined);
        shutdown = () => {
            child?.stdin?.end();
            shutdownTimer ??= setTimeout(() => rejectShutdown(new Error("Pi did not exit after settling; its process tree must be cleaned up.")), 2000);
        };
        child.stdin.on("error", () => { });
        child.stderr.on("data", chunk => diagnostic(dir, String(chunk)));
        const decoder = new StringDecoder("utf8");
        let buffer = "";
        child.stdout.on("data", chunk => {
            buffer += decoder.write(chunk);
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) {
                let event;
                try {
                    event = JSON.parse(line.replace(/\r$/, ""));
                }
                catch {
                    failure ??= new Error("Pi emitted invalid JSONL on its protocol stream.");
                    signal("SIGKILL");
                    continue;
                }
                if (event.type === "response" && typeof event.id === "string") {
                    const item = pending.get(event.id);
                    if (item) {
                        clearTimeout(item.timer);
                        pending.delete(event.id);
                        event.success === true ? item.resolve(event) : item.reject(new Error(typeof event.error === "string" ? redact(event.error) : "Pi rejected an RPC command."));
                    }
                    continue;
                }
                if (event.type === "extension_ui_request") {
                    if (event.method === "notify" && typeof event.message === "string") {
                        try {
                            const value = JSON.parse(event.message);
                            if (value.kind === "agent-control-resource-attestation")
                                attestation = value;
                        }
                        catch { /* Other extension notices are not resource evidence. */ }
                    }
                    else if (event.method !== "notify") {
                        failure ??= unavailable("Pi requested an unsupported interactive UI operation.");
                        signal("SIGKILL");
                    }
                    continue;
                }
                journal(dir, event);
                if (event.type === "message_end" && event.message && typeof event.message === "object") {
                    const message = event.message;
                    if (message.role === "assistant") {
                        lastAssistant = message;
                        if (message.stopReason === "error" && typeof message.errorMessage === "string")
                            diagnostic(dir, message.errorMessage + "\n");
                    }
                }
                if (event.type === "agent_settled" && promptDispatched) {
                    settled = true;
                    aborted = event.aborted === true;
                    shutdown();
                }
            }
        });
        const response = await request("get_state");
        const state = response.data;
        const model = state?.model;
        if (model?.provider !== job.provider || model?.id !== job.model_id)
            throw unavailable("Pi did not select the exact requested provider and model; no prompt was sent.");
        if (job.thinking && state?.thinkingLevel !== job.thinking)
            throw unavailable("Pi did not retain the requested thinking level; no prompt was sent.");
        const available = await request("get_available_models");
        const candidates = available.data?.models;
        if (!Array.isArray(candidates) || !candidates.some(candidate => candidate && typeof candidate === "object" && candidate.provider === job.provider && candidate.id === job.model_id))
            throw unavailable("The selected provider/model has no available authentication in the isolated Pi environment; configure explicit selected-provider credentials. No prompt was sent.");
        const identity = createHash("sha256").update(JSON.stringify({ provider: model.provider, id: model.id, api: model.api, baseUrl: model.baseUrl })).digest("hex");
        if (modelHash && modelHash !== identity)
            throw unavailable("Pi changed the session's endpoint or API; no prompt was sent.");
        modelHash = identity;
        if (typeof state?.sessionId !== "string" || typeof state.sessionFile !== "string")
            throw unavailable("Pi did not establish a persistent session; no prompt was sent.");
        const selectedFile = installationPath(resolve(state.sessionFile));
        if (!selectedFile.startsWith(sessionRoot + "/"))
            throw unavailable("Pi selected a session outside its owned session directory.");
        if (sessionId && (sessionId !== state.sessionId || sessionFile !== selectedFile))
            throw unavailable("Pi did not reopen the exact existing session; no prompt was sent.");
        sessionId = state.sessionId;
        sessionFile = selectedFile;
        if (portable) {
            const expectedAll = new Set(selection.permitted_registered);
            let lastCheck = {};
            let verified = false;
            for (let attempt = 0; attempt < 100; attempt++) {
                attestation = undefined;
                const response = await request("prompt", { message: "/agent-control-verify" });
                if (response.data?.disposition !== "handled")
                    throw unavailable("Pi did not handle its managed resource verification command.");
                const observed = attestation;
                const skills = Array.isArray(observed?.skills) ? observed.skills : [];
                const tools = Array.isArray(observed?.all_tools) ? observed.all_tools : [];
                const active = Array.isArray(observed?.tools) ? observed.tools : [];
                if (observed?.append_hash !== piInstructionsHash(portable.instructions) || !Array.isArray(observed.context_paths) || observed.context_paths.length ||
                    JSON.stringify(skills) !== JSON.stringify(portable.skills))
                    throw unavailable("Pi did not retain the pinned instructions, project context or selected skills; no model prompt was sent.");
                const observedFile = typeof observed.session_file === "string" && resolve(observed.session_file) === observed.session_file
                    ? installationPath(observed.session_file) : undefined;
                if (observed.session_id !== sessionId || observedFile !== sessionFile || observed.catalog_hash !== portable.catalog_hash || observed.restore_source !== "pi_transcript")
                    throw unavailable("Pi tool restoration does not belong to the exact session and pinned catalog; no model prompt was sent.");
                const restored = Array.isArray(observed.restored_tools) ? observed.restored_tools : [];
                if (!Array.isArray(observed.restored_tools) || restored.some(name => !selection.restorable.includes(String(name))) || !Array.isArray(observed.invalid_history_tools) || observed.invalid_history_tools.length)
                    throw unavailable("Pi's historical tool loadout is outside the pinned capability selection; no model prompt was sent.");
                const expectedActive = new Set([...selection.active, ...restored.map(String)]);
                const unexpectedRegistered = tools.filter(tool => !expectedAll.has(String(tool))), unexpectedActive = active.filter(tool => !expectedActive.has(String(tool)));
                const missingRegistered = selection.registered.filter(tool => !tools.includes(tool)), missingActive = [...expectedActive].filter(tool => !active.includes(tool));
                // Only public tool identities/exposure are diagnostic data. Never log
                // the attestation's system prompt, credentials or provider settings.
                lastCheck = { exposure: portable.deferred ? "deferred" : "direct", expected_registered: selection.registered, observed_registered: tools,
                    expected_active: [...expectedActive], observed_active: active, restored_tools: restored, restoration_applied: observed.restoration_applied,
                    missing_registered: missingRegistered, missing_active: missingActive,
                    unexpected_registered: unexpectedRegistered, unexpected_active: unexpectedActive };
                if (unexpectedRegistered.length || unexpectedActive.length) {
                    diagnostic(dir, `Pi tool attestation rejected: ${JSON.stringify(lastCheck)}\n`);
                    throw unavailable("Pi exposed an unselected tool; no model prompt was sent.");
                }
                if (!missingRegistered.length && !missingActive.length && observed.restoration_applied === true) {
                    verified = true;
                    break;
                }
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            diagnostic(dir, `Pi tool attestation ${verified ? "verified" : "incomplete"}: ${JSON.stringify(lastCheck)}\n`);
            if (!verified)
                throw unavailable("Pi did not load every selected MCP tool before the model prompt; see the tool-name attestation in the technical log.");
        }
        const acceptedPromise = locked(dir, () => {
            writePiState(dir, { ...readPiState(dir), session_id: sessionId, session_file: sessionFile, model_hash: modelHash, updated_at: now() });
            if (existsSync(join(dir, "cancelled")))
                throw unavailable("Pi was cancelled before prompt dispatch.");
            if (requestedStop)
                throw unavailable("Pi was interrupted before prompt dispatch.");
            appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ type: "agent_control.prompt", text: job.prompt, created_at: now(), turn_id: entry.id }) + "\n", { mode: 0o600 });
            promptDispatched = true;
            return request("prompt", { message: job.prompt });
        });
        const accepted = await acceptedPromise;
        const disposition = accepted.data?.disposition;
        if (disposition !== "started")
            throw unavailable("Pi did not start the requested prompt; no completed model turn was established.");
        const from = job.source_thread_id;
        if (from && !entry.initial) {
            try {
                locked(dir, () => {
                    const state = readPiState(dir);
                    const delivery = { message_id: entry.id, source_thread_id: from, delivered_at: Date.now() };
                    writePiState(dir, { ...state, deliveries: [...state.deliveries ?? [], delivery].slice(-32) });
                });
            }
            catch { /* Office observation must not change the running turn. */ }
        }
        await exit;
        if (!settled && !requestedStop)
            throw new Error("Pi exited without an agent_settled completion event.");
        if (!requestedStop && (exitCode !== 0 || aborted || !lastAssistant || ["error", "aborted", "pending", "toolUse"].includes(String(lastAssistant.stopReason)))) {
            throw new Error("Pi could not complete the provider turn; see the technical log.");
        }
        if (!requestedStop && !existsSync(sessionFile))
            throw unavailable("Pi did not persist its verified session file.");
    }
    catch (error) {
        failure ??= error;
        diagnostic(dir, redact(error instanceof Error ? error.message : "Pi worker failed.") + "\n");
    }
    finally {
        if (heartbeat)
            clearInterval(heartbeat);
        if (shutdownTimer)
            clearTimeout(shutdownTimer);
        process.off("SIGTERM", terminate);
        process.off("SIGINT", terminate);
        for (const item of pending.values()) {
            clearTimeout(item.timer);
            item.reject(new Error("Pi turn is closing."));
        }
        pending.clear();
        child?.stdin?.end();
        // Terminal state is published only after the child and its tool processes exit.
        if (child?.pid) {
            const alive = () => { try {
                process.kill(-child.pid, 0);
                return true;
            }
            catch {
                return false;
            } };
            const deadline = Date.now() + 1500;
            while ((!childClosed || alive()) && Date.now() < deadline)
                await new Promise(resolve => setTimeout(resolve, 25));
            if (!childClosed || alive())
                signal("SIGTERM");
            const graceful = Date.now() + 1000;
            while ((!childClosed || alive()) && Date.now() < graceful)
                await new Promise(resolve => setTimeout(resolve, 25));
            if (!childClosed || alive())
                signal("SIGKILL");
            const killed = Date.now() + 3000;
            while ((!childClosed || alive()) && Date.now() < killed)
                await new Promise(resolve => setTimeout(resolve, 25));
            if (!childClosed || alive()) {
                locked(dir, () => writePiState(dir, { ...readPiState(dir), status: "blocked", updated_at: now(), error: workerError(unavailable("Pi process exit is unconfirmed; do not start another writer.")) }));
                try {
                    await portable?.close();
                }
                catch { /* Keep the stronger unconfirmed-writer state. */ }
                return;
            }
        }
        try {
            await portable?.close();
        }
        catch (error) {
            locked(dir, () => writePiState(dir, { ...readPiState(dir), status: "blocked", updated_at: now(), error: workerError(error) }));
            return;
        }
        if (failure instanceof ControllerError && failure.details.writer_exit_unconfirmed === true) {
            locked(dir, () => writePiState(dir, { ...readPiState(dir), status: "blocked", updated_at: now(), error: workerError(failure) }));
            return;
        }
        locked(dir, () => {
            const cancelled = existsSync(join(dir, "cancelled"));
            const status = cancelled ? "stopped" : requestedStop === "interrupt" ? "waiting_for_input" : failure ? "failed" : "completed";
            entry.status = cancelled ? "cancelled" : requestedStop === "interrupt" ? "interrupted" : failure ? "failed" : "completed";
            entry.job.prompt = "";
            saveEntry(dir, entry);
            appendFileSync(join(dir, "events.jsonl"), JSON.stringify({ type: "agent_control.turn_finished", status, created_at: now(), turn_id: entry.id }) + "\n", { mode: 0o600 });
            const state = readPiState(dir);
            writePiState(dir, { status: !cancelled && entries(dir).some(item => item.status === "pending") ? "queued" : status,
                session_id: sessionId, session_file: sessionFile, model_hash: modelHash, tool_catalog_hash: state.tool_catalog_hash, deliveries: state.deliveries, exit_code: exitCode,
                ...(failure ? { error: workerError(failure) } : {}), updated_at: now() });
        });
    }
}
if (process.argv[2] === "--supervise-pi" && process.argv[3])
    void supervisePi(process.argv[3]);
