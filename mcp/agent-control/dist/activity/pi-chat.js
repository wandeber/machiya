import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { hasRolloutWriter } from "../adapters/cli-writer.js";
import { selectedPiProviderEnvironment } from "../adapters/pi-provider-environment.js";
import { piSandboxCommand } from "../adapters/pi-sandbox.js";
import { ControllerError } from "../core/errors.js";
import { defaultControlHome, runsRuntimeRoot } from "../core/paths.js";
import Database from "../storage/database.js";
import { jsonRecord, record, sessionTail } from "./local.js";
import { observedPiSession } from "./pi.js";
const unsupported = (message) => new ControllerError(message, "unsupported_operation");
const busy = () => unsupported("This Pi session already has a reply in progress.");
const run = promisify(execFile);
const terminal = new Set(["stop", "length", "error", "aborted"]);
const thinkingLevels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const string = (value) => typeof value === "string" && value ? value : undefined;
const runtimeHome = () => join(defaultControlHome(), "browser-pi-chat");
const contained = (parent, child) => {
    const path = relative(parent, child);
    return !!path && path.split(sep)[0] !== ".." && !isAbsolute(path);
};
function session(item) {
    const observed = observedPiSession(item);
    if (!observed || item.id !== `pi:${observed.id}` || !item.directory || !isAbsolute(item.directory)) {
        throw unsupported("The original Pi session and project could not be verified.");
    }
    try {
        const root = realpathSync(observed.root), file = realpathSync(observed.file), cwd = realpathSync(item.directory);
        const stat = lstatSync(observed.file);
        if (!contained(root, file) || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || !statSync(cwd).isDirectory() || !stat.size)
            throw new Error();
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const end = Buffer.alloc(1);
            if (readSync(fd, end, 0, 1, stat.size - 1) !== 1 || end[0] !== 10)
                throw new Error();
        }
        finally {
            closeSync(fd);
        }
        const { rows } = sessionTail(root, file, 1024 * 1024);
        const [header, ...entries] = rows;
        if (header?.type !== "session" || header.version !== 3 || header.id !== observed.id || !header.cwd || !isAbsolute(header.cwd) || realpathSync(header.cwd) !== cwd)
            throw new Error();
        // Pi resumes the branch at the last persisted entry. Follow its parents,
        // since the most recent assistant message may belong to another branch.
        const branch = [];
        const byId = new Map(entries.map(row => [row.id, row]));
        for (let row = entries.at(-1); row && byId.delete(row.id); row = byId.get(row.parentId))
            branch.push(row);
        const last = branch.find(row => row.type === "message" && ["assistant", "user", "toolResult", "bashExecution"].includes(row.message?.role))?.message;
        if (last?.role !== "assistant" || !terminal.has(last.stopReason)) {
            throw unsupported("Pi has no verifiable finished turn in this session. Finish the turn in Pi before replying here.");
        }
        const change = branch.find(row => row.type === "model_change");
        const selection = {
            provider: string(change?.provider ?? last.provider),
            model: string(change?.modelId ?? last.model),
            effort: string(branch.find(row => row.type === "thinking_level_change")?.thinkingLevel)
        };
        return { file, cwd, id: observed.id, selection, identity: `${stat.dev}:${stat.ino}`, revision: `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}` };
    }
    catch (error) {
        if (error instanceof ControllerError)
            throw error;
        throw unsupported("The original Pi session is missing, has changed, or uses an unsupported format.");
    }
}
async function piExecutable() {
    if (process.platform !== "darwin")
        throw unsupported("Standalone Pi replies require the macOS process sandbox.");
    const configured = process.env.AGENT_CONTROL_PI_BIN ?? "pi";
    try {
        const path = configured.includes("/") ? configured : (await run("/usr/bin/which", [configured], { timeout: 4000 })).stdout.trim();
        accessSync(path, constants.X_OK);
        accessSync("/usr/bin/sandbox-exec", constants.X_OK);
        return realpathSync(path);
    }
    catch {
        throw unsupported("Pi or the macOS process sandbox is unavailable.");
    }
}
async function assertNoWriter(file, executable, ownPid) {
    let processes;
    try {
        ({ stdout: processes } = await run("/bin/ps", ["-ww", "-U", String(process.getuid()), "-o", "pid=,command="], { timeout: 4000, maxBuffer: 8 * 1024 * 1024 }));
    }
    catch {
        throw unsupported("Machiya could not verify that Pi has exited.");
    }
    for (const line of processes.split("\n")) {
        const entry = line.match(/^\s*(\d+)\s+(.*)$/);
        if (!entry || Number(entry[1]) === ownPid)
            continue;
        const command = entry[2];
        const cli = /^(?:\S*\/)?pi(?:\s|$)/.test(command);
        const node = /^(?:\S*\/)?(?:node|bun|deno)(?:\s|$)/.test(command);
        if (!cli && command !== executable && !command.startsWith(`${executable} `) && !(node && (command.includes(` ${executable} `) || command.endsWith(` ${executable}`) || /\s(?:\S*\/)?(?:pi|pi-coding-agent\/\S*\/cli\.js)(?:\s|$)/.test(command))))
            continue;
        // Managed RPC workers have a private session root. An interactive Pi can
        // switch to another project, so its original CWD does not prove isolation.
        const managedRoot = command.match(/(?:^|\s)--session-dir\s+(.+?)(?:\s--(?:\S|$)|$)/)?.[1];
        if (managedRoot && command.includes(" --mode rpc ") && /\/pi-rpc\/pi\/sessions$/.test(managedRoot) && contained(runsRuntimeRoot(), managedRoot))
            continue;
        throw unsupported("A local Pi process is open. Close it before replying from Machiya.");
    }
    if (hasRolloutWriter(file))
        throw unsupported("Another process has the Pi session file open for writing.");
}
function lease(identity) {
    const hash = createHash("sha256").update(identity).digest("hex");
    mkdirSync(runtimeHome(), { recursive: true, mode: 0o700 });
    const db = new Database(join(runtimeHome(), `${hash}.sqlite`), { timeout: 0 });
    try {
        db.exec("BEGIN IMMEDIATE");
    }
    catch {
        db.close();
        throw busy();
    }
    return () => db.close();
}
function configuration(directory, reply) {
    const source = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
    const read = (file) => {
        try {
            const config = jsonRecord(readFileSync(join(source, file), "utf8"));
            if (config)
                return config;
        }
        catch (error) {
            if (error.code === "ENOENT")
                return {};
        }
        throw unsupported(`Pi's ${file} is unavailable or invalid.`);
    };
    const write = (file, value) => writeFileSync(join(directory, file), JSON.stringify(value), { mode: 0o600, flag: "wx" });
    const { provider, model } = reply;
    const candidate = record(record(read("models.json").providers)?.[provider]);
    const auth = record(read("auth.json")[provider]);
    const cache = read("models-store.json")[provider];
    const models = Array.isArray(candidate?.models) ? candidate.models.filter(entry => record(entry)?.id === model) : undefined;
    const override = record(record(candidate?.modelOverrides)?.[model]);
    const env = selectedPiProviderEnvironment(provider);
    const capture = (value) => {
        if (typeof value !== "string")
            return;
        if (value.startsWith("!"))
            throw unsupported("The selected Pi provider uses a shell-based credential or header. Standalone replies require a direct credential.");
        for (const match of value.replace(/\$\$|\$!/g, "").matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)) {
            const name = (match[1] ?? match[2]);
            if (!/^(?:AGENT_CONTROL_|CODEX_|BROWSER_USE_|NODE_|DYLD_|LD_|PI_|HOME$|PATH$|SHELL$)/.test(name) && process.env[name] !== undefined)
                env[name] = process.env[name];
        }
    };
    capture(candidate?.apiKey);
    if (auth?.type === "api_key")
        capture(auth.key);
    for (const channel of [candidate, override, ...(models ?? [])]) {
        Object.values(record(record(channel)?.headers) ?? {}).forEach(capture);
    }
    write("auth.json", auth ? { [provider]: auth } : {});
    if (cache)
        write("models-store.json", { [provider]: cache });
    if (candidate)
        write("models.json", { providers: { [provider]: { ...candidate, models, modelOverrides: override ? { [model]: override } : undefined } } });
    write("settings.json", { packages: [], defaultProjectTrust: "never", compaction: { enabled: false } });
    return env;
}
class PiRpc {
    child;
    closed;
    requests = new Map();
    stopping = false;
    shutdownTimer;
    constructor(child, onClose) {
        this.child = child;
        const lines = createInterface({ input: child.stdout });
        lines.on("line", line => {
            const event = jsonRecord(line);
            if (!event) {
                this.stop();
                return;
            }
            if (event.type === "agent_settled")
                this.stop(true);
            if (event.type === "extension_ui_request")
                this.stop();
            if (event.type !== "response" || typeof event.id !== "string")
                return;
            const request = this.requests.get(event.id);
            if (!request)
                return;
            this.requests.delete(event.id);
            clearTimeout(request.timer);
            if (event.success === true)
                request.resolve(record(event.data));
            else
                request.reject(unsupported("Pi rejected the reply or its configuration. Check the selected model and provider authentication."));
        });
        const lifetime = setTimeout(() => this.stop(), 30 * 60_000);
        this.closed = new Promise(resolve => {
            child.once("close", () => {
                lines.close();
                clearTimeout(lifetime);
                clearTimeout(this.shutdownTimer);
                for (const request of this.requests.values()) {
                    clearTimeout(request.timer);
                    request.reject(unsupported("Pi exited before confirming the reply. Check the session before sending again."));
                }
                this.requests.clear();
                onClose();
                resolve();
            });
        });
        child.on("error", () => this.stop());
        child.stdin.on("error", () => this.stop());
        child.stderr.resume();
    }
    get pid() { return this.child.pid; }
    request(type, payload = {}) {
        if (this.stopping)
            throw unsupported("The Pi connection closed before the reply was confirmed.");
        return new Promise((resolve, reject) => {
            const id = randomUUID();
            const timer = setTimeout(() => {
                this.requests.delete(id);
                reject(unsupported("Pi did not confirm the requested operation. Check the session before sending again."));
            }, 20_000);
            this.requests.set(id, { resolve, reject, timer });
            this.child.stdin.write(JSON.stringify({ type, id, ...payload }) + "\n");
        });
    }
    stop(settled = false) {
        if (this.stopping)
            return;
        this.stopping = true;
        this.child.stdin.end();
        const signal = (signal) => {
            try {
                if (this.child.pid)
                    process.kill(-this.child.pid, signal);
            }
            catch { /* The process group may already have exited. */ }
        };
        if (!settled)
            signal("SIGTERM");
        this.shutdownTimer = setTimeout(() => signal("SIGKILL"), 1500);
    }
}
export class PiChat {
    active = new Map();
    closed = false;
    async inspect(item) {
        try {
            if (this.closed)
                throw unsupported("The Pi reply service is closed.");
            if (this.active.has(item.id))
                throw busy();
            const current = session(item);
            await assertNoWriter(current.file, await piExecutable());
            return current.selection;
        }
        catch (error) {
            return { reason: error instanceof ControllerError ? error.message : "Standalone Pi replies are unavailable." };
        }
    }
    async send(item, input, keepSettings = false) {
        if (this.closed)
            throw unsupported("The Pi reply service is closed.");
        if (this.active.has(item.id))
            throw busy();
        if (!input.text.trim() || !/^[A-Za-z0-9_.-]+$/.test(input.provider) || !input.model || /[\s:*?]/.test(input.model) ||
            (input.effort !== undefined && !thinkingLevels.has(input.effort)))
            throw new ControllerError("Select an exact Pi provider, model and supported thinking level, and enter a message.", "tool_error");
        const original = session(item);
        const previous = original.selection;
        if (keepSettings && (input.provider !== previous.provider || input.model !== previous.model || input.effort !== previous.effort)) {
            throw unsupported("The Pi model or thinking level changed. Recheck the conversation.");
        }
        if (input.effort === undefined && input.provider === previous.provider && input.model === previous.model && thinkingLevels.has(previous.effort ?? "")) {
            input = { ...input, effort: previous.effort };
        }
        this.active.set(item.id, undefined);
        let release, scratch, rpc;
        const cleanup = () => {
            try {
                if (scratch)
                    rmSync(scratch, { recursive: true, force: true, maxRetries: 2 });
            }
            catch { /* A closed process must release its session even if scratch cleanup fails. */ }
            finally {
                release?.();
                this.active.delete(item.id);
            }
        };
        try {
            const executable = await piExecutable();
            release = lease(original.identity);
            await assertNoWriter(original.file, executable);
            if (this.closed)
                throw unsupported("The Pi reply service closed before dispatch.");
            const verify = () => {
                const current = session(item);
                if (current.file !== original.file || current.cwd !== original.cwd || current.identity !== original.identity || current.revision !== original.revision) {
                    throw unsupported("The Pi session changed before dispatch. Reopen its chat to verify the latest turn.");
                }
            };
            verify();
            scratch = mkdtempSync(join(runtimeHome(), "turn-"));
            const privateDir = join(scratch, "pi"), config = join(scratch, "config"), tmp = join(privateDir, "tmp");
            for (const path of [join(privateDir, "sessions"), config, tmp])
                mkdirSync(path, { mode: 0o700, recursive: true });
            const env = configuration(config, input);
            const args = ["--mode", "rpc", "--session", original.file, "--session-dir", dirname(original.file), "--model", `${input.provider}/${input.model}`,
                "--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-approve", "--no-context-files", "--offline", "--no-tools",
                ...(input.effort ? ["--thinking", input.effort] : [])];
            const sandbox = piSandboxCommand(executable, args, original.cwd, privateDir, "read_only", config, { write: [original.file] });
            const node = realpathSync(process.execPath);
            // Allow the Pi launcher and its Node interpreter, with no shell or project executables.
            sandbox.args[1] += `\n(deny process-exec)\n(allow process-exec ${[executable, node, "/usr/bin/env"].map(path => `(literal ${JSON.stringify(path)})`).join(" ")})`;
            sandbox.args[1] += `\n(allow file-write* (subpath ${JSON.stringify(realpathSync(config))}))`;
            rpc = new PiRpc(spawn(sandbox.command, sandbox.args, { cwd: original.cwd, detached: true, stdio: ["pipe", "pipe", "pipe"],
                env: { ...env, HOME: privateDir, PATH: `${dirname(node)}:/usr/bin:/bin`, PI_CODING_AGENT_DIR: config, PI_CODING_AGENT_SESSION_DIR: dirname(original.file),
                    TMPDIR: tmp, PI_OFFLINE: "1", PI_TELEMETRY: "0" } }), cleanup);
            this.active.set(item.id, rpc);
            const state = await rpc.request("get_state");
            const model = record(state?.model);
            if (state?.sessionId !== original.id || state.sessionFile !== original.file || state.isStreaming !== false || state.isCompacting !== false || state.pendingMessageCount !== 0) {
                throw unsupported("Pi did not reopen the exact idle session. No reply was sent.");
            }
            if (model?.provider !== input.provider || model.id !== input.model || (input.effort !== undefined && state.thinkingLevel !== input.effort)) {
                throw unsupported("Pi did not retain the requested model or thinking level. No reply was sent.");
            }
            const inventory = await rpc.request("get_available_models");
            if (!Array.isArray(inventory?.models) || !inventory.models.some(entry => record(entry)?.provider === input.provider && record(entry)?.id === input.model)) {
                throw unsupported("The selected Pi provider and model are unavailable with the local credentials.");
            }
            await assertNoWriter(original.file, executable, rpc.pid);
            verify();
            const accepted = await rpc.request("prompt", { message: input.text });
            if (accepted?.disposition !== "started")
                throw unsupported("Pi did not start the reply. Check the session before sending again.");
        }
        catch (error) {
            if (rpc) {
                rpc.stop();
                await rpc.closed;
            }
            else
                cleanup();
            if (error instanceof ControllerError)
                throw error;
            throw unsupported("Standalone Pi could not start the reply in the original session.");
        }
    }
    close() {
        this.closed = true;
        for (const rpc of this.active.values())
            rpc?.stop();
    }
}
