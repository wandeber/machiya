import { spawnSync } from "node:child_process";
import { spawnDetachedSupervisor } from "../core/detached-supervisor.js";
import { createHash, randomUUID } from "node:crypto";
import Database from "../storage/database.js";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ControllerError } from "../core/errors.js";
import { agentRuntimeDir, defaultControlHome } from "../core/paths.js";
import { installationPath } from "../core/machiya-identity.js";
import { compileAgentConfiguration, compiledSnapshotHash, loadAgentDefinitionInventory } from "../core/agent-definition-inventory.js";
import { readPiModels } from "../core/pi-inventory.js";
import { discoverHarnessRuntime, executionHarness } from "../core/harnesses.js";
import { toolActivity } from "../core/tool-activity.js";
import { enqueuePiJob, piConfigHash, readPiState, requestPiStop } from "./pi-rpc-runner.js";
import { selectedPiProviderEnvironment } from "./pi-provider-environment.js";
import { piSandboxCommand, requirePiSandbox } from "./pi-sandbox.js";
const unsupported = (message) => new ControllerError(message, "unsupported_operation");
const object = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
function executable() {
    const configured = process.env.AGENT_CONTROL_PI_BIN ?? "pi";
    const found = isAbsolute(configured) || configured.includes("/") ? configured
        : spawnSync("/usr/bin/which", [configured], { encoding: "utf8" }).stdout?.trim();
    if (!found)
        throw unsupported("Pi executable was not found. Install Pi and expose it on the service PATH or set AGENT_CONTROL_PI_BIN.");
    try {
        accessSync(found, constants.X_OK);
        return realpathSync(found);
    }
    catch {
        throw unsupported("The configured Pi executable is unavailable.");
    }
}
function snapshotConfiguration(dir, provider, model) {
    const source = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
    const target = join(dir, "pi-config");
    mkdirSync(target, { recursive: true, mode: 0o700 });
    const read = (name) => {
        const path = join(source, name);
        if (!existsSync(path))
            return {};
        try {
            return object(JSON.parse(readFileSync(path, "utf8")));
        }
        catch {
            throw unsupported(`Managed Pi requires valid JSON in ${name}; no provider configuration was copied.`);
        }
    };
    const selected = object(object(read("models.json").providers)[provider]);
    const auth = read("auth.json");
    const environment = {};
    const credential = object(auth[provider]), boundEnvironment = object(credential.env);
    const capture = (value) => {
        if (typeof value !== "string")
            return;
        // Pi 1.5 ConfigValue uses $NAME/${NAME}; bare names are literals. Only
        // credential/header channels are resolved, never model IDs or metadata.
        const reference = value.startsWith("!") ? value : value.replace(/\$\$|\$!/g, "");
        const names = [...reference.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g)].map(match => match[1] ?? match[2]);
        for (const name of names)
            if (!boundEnvironment[name] && process.env[name] !== undefined)
                environment[name] = process.env[name];
    };
    const captureChannels = (config, provider = false) => {
        if (provider)
            capture(config.apiKey);
        Object.values(object(config.headers)).forEach(capture);
    };
    if (credential.type === "api_key")
        capture(credential.key);
    if (Object.keys(selected).length) {
        // Copy only this provider and model, never another provider's credential.
        const models = Array.isArray(selected.models) ? selected.models.filter(entry => object(entry).id === model) : undefined;
        const overrides = object(selected.modelOverrides);
        const config = { ...selected, ...(models ? { models } : {}),
            ...(selected.modelOverrides ? { modelOverrides: model in overrides ? { [model]: overrides[model] } : {} } : {}) };
        captureChannels(config, true);
        (models ?? []).forEach(model => captureChannels(object(model)));
        if (model in overrides)
            captureChannels(object(overrides[model]));
        writeFileSync(join(target, "models.json"), JSON.stringify({ providers: { [provider]: config } }) + "\n", { mode: 0o600, flag: "wx" });
    }
    if (!selected.apiKey && !auth[provider])
        Object.assign(environment, selectedPiProviderEnvironment(provider));
    writeFileSync(join(target, "provider-environment.json"), JSON.stringify(environment), { mode: 0o600, flag: "wx" });
    writeFileSync(join(target, "auth.json"), JSON.stringify(provider in auth ? { [provider]: auth[provider] } : {}) + "\n", { mode: 0o600, flag: "wx" });
    writeFileSync(join(target, "settings.json"), JSON.stringify({ packages: [], defaultProjectTrust: "never" }) + "\n", { mode: 0o600, flag: "wx" });
}
export class PiRpcAdapter {
    kind = "pi-rpc";
    capabilities() {
        const supported = process.platform === "darwin";
        return { canStart: supported, canInterrupt: supported, canRequestPermissions: false, canSendMessage: supported, canReadLatest: true,
            canStopGracefully: supported, canForceStop: supported, canStreamMessages: false, canInspectStatusCheaply: true, canAttachExisting: false };
    }
    async start(input) {
        requirePiSandbox();
        const flowId = input.metadata?.flow_instance_id, stepId = input.metadata?.flow_step_instance_id ?? input.metadata?.step_instance_id;
        if (flowId !== undefined && (typeof flowId !== "string" || typeof stepId !== "string"))
            throw unsupported("Pi flow execution requires an exact flow and step assignment.");
        if (Array.isArray(input.metadata?.flow_evidence_operations) && input.metadata.flow_evidence_operations.some(operation => operation !== "read_receipt"))
            throw unsupported(`This Pi flow phase requires unsupported evidence operations: ${input.metadata.flow_evidence_operations.filter(operation => operation !== "read_receipt").join(", ")}. No prompt was sent.`);
        if (input.agent.backend_handle) {
            if (typeof flowId !== "string" || typeof stepId !== "string")
                throw unsupported("This Pi worker already has an execution; continue the exact existing session.");
            return this.continueFlow(input, flowId, stepId);
        }
        if (input.server || input.attachments?.length)
            throw unsupported("Managed Pi does not support server overrides or attachments.");
        if (input.metadata?.profile || input.metadata?.approval_policy)
            throw unsupported("Pi does not implement Codex profiles or interactive approval policies.");
        let configured = input.metadata?.configured_agent;
        if (configured && (configured.snapshot_version !== 1 || executionHarness(configured) !== "pi"))
            throw unsupported("The configured-agent snapshot belongs to another harness.");
        let model = configured ? `${configured.model_provider}/${configured.model}` : input.model ?? input.agent.model ?? undefined;
        if (!configured && model && !model.includes("/") && typeof input.metadata?.model_provider === "string")
            model = `${input.metadata.model_provider}/${model}`;
        if (!model) {
            const models = await readPiModels(discoverHarnessRuntime("pi"), input.agent.repo_dir ?? process.cwd());
            const source = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
            let settings = {};
            if (existsSync(join(source, "settings.json"))) {
                try {
                    settings = object(JSON.parse(readFileSync(join(source, "settings.json"), "utf8")));
                }
                catch {
                    throw unsupported("Pi default settings are invalid JSON.");
                }
            }
            const selected = models.find(candidate => candidate.id === settings.defaultModel && candidate.model_provider === settings.defaultProvider);
            if (selected)
                model = `${selected.model_provider}/${selected.id}`;
            else if (settings.defaultModel || settings.defaultProvider)
                throw unsupported("The configured Pi default model/provider is unavailable; select an exact provider/model.");
            else if (models.length === 1)
                model = `${models[0].model_provider}/${models[0].id}`;
            else
                throw unsupported("Pi has no unambiguous configured default model; select an exact provider/model.");
        }
        if (typeof model !== "string" || !/^[A-Za-z0-9_.-]+\/.+/.test(model) || /[\s:*?]/.test(model))
            throw unsupported("Pi requires an exact provider/model identifier, for example softec-ai-lab/yoda.");
        const slash = model.indexOf("/"), provider = model.slice(0, slash), modelId = model.slice(slash + 1);
        const sandbox = input.metadata?.sandbox ?? "read_only";
        if (sandbox !== "read_only" && sandbox !== "workspace")
            throw unsupported("Pi sandbox must be read_only or workspace.");
        const thinking = configured?.reasoning_effort ?? input.metadata?.reasoning_effort;
        if (thinking !== undefined && (typeof thinking !== "string" || !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinking))) {
            throw unsupported("Pi thinking level is unsupported.");
        }
        const dir = join(agentRuntimeDir(input.agent.run_id, input.agent.agent_id), "pi-rpc");
        const cwd = realpathSync(input.agent.repo_dir ?? process.cwd());
        if (existsSync(dir))
            throw unsupported("This Pi worker already has runtime state; do not create a replacement execution.");
        const binary = executable();
        if (configured && (configured.executable !== binary || configured.repo_dir !== cwd || configured.model_provider !== provider || configured.model !== modelId ||
            (input.model !== undefined && ![model, modelId].includes(input.model)) || (input.metadata?.model_provider !== undefined && input.metadata.model_provider !== provider)))
            throw unsupported("Configured Pi launch does not match its immutable execution snapshot.");
        const dbPath = input.metadata?.permission_db_path;
        if ((configured || flowId) && (typeof dbPath !== "string" || dbPath === ":memory:" || !input.agentToken))
            throw unsupported("Configured Pi and flow workers require a persistent Agent Control database and their own credential.");
        if (flowId && !configured) {
            const inventory = await loadAgentDefinitionInventory(cwd, true);
            const timestamp = new Date().toISOString();
            configured = compileAgentConfiguration({ definition_id: randomUUID(), name: input.agent.title ?? "Flow worker", description: "Inline flow role", instructions: "", harness: "pi",
                model: modelId, model_provider: provider, reasoning_effort: typeof thinking === "string" ? thinking : "off", capabilities_mode: "custom", plugins: [], skills: [], mcp_servers: [], created_at: timestamp, updated_at: timestamp }, "inline-flow", inventory, cwd);
        }
        mkdirSync(join(dir, "pi", "sessions"), { recursive: true, mode: 0o700 });
        mkdirSync(join(dir, "pi", "tmp"), { recursive: true, mode: 0o700 });
        snapshotConfiguration(dir, provider, modelId);
        piSandboxCommand(binary, [], cwd, join(dir, "pi"), sandbox, join(dir, "pi-config"));
        let snapshotPath, snapshotHash;
        if (configured) {
            const snapshot = { ...configured, execution_agent_id: input.agent.agent_id };
            snapshotPath = join(dir, "configured-agent-snapshot.json");
            snapshotHash = compiledSnapshotHash(snapshot);
            writeFileSync(snapshotPath, JSON.stringify(snapshot), { mode: 0o600, flag: "wx" });
        }
        const artifacts = typeof flowId === "string" && typeof stepId === "string" ? flowArtifactAccess(dbPath, input.agent.agent_id, input.agent.run_id, flowId, stepId) : { read: [], write: [] };
        if (input.agentToken)
            writeFileSync(join(dir, "credential"), input.agentToken, { mode: 0o600, flag: "wx" });
        const data = { ...(configured ? { snapshot_hash: snapshotHash, definition_id: configured.definition_id, definition_name: configured.definition_name } : {}), dir, logFile: join(dir, "stderr.log"), resolved_model: modelId, model_provider: provider,
            job: { executable: binary, cwd, model, provider, model_id: modelId, thinking: configured?.reasoning_effort ?? thinking,
                sandbox, agent_id: input.agent.agent_id, run_id: input.agent.run_id, db_path: typeof dbPath === "string" ? installationPath(dbPath) : undefined,
                snapshot_path: snapshotPath, snapshot_hash: snapshotHash, flow_instance_id: flowId, step_instance_id: stepId,
                read_artifacts: artifacts.read, write_artifacts: sandbox === "workspace" ? artifacts.write : [], executable_hash: createHash("sha256").update(readFileSync(binary)).digest("hex"), config_hash: piConfigHash(dir) } };
        await this.launch(data, input.prompt ?? "", true);
        return { backend: this.kind, id: input.agent.agent_id, data: { ...data } };
    }
    async continueFlow(input, flowId, stepId) {
        const previous = input.agent.backend_handle;
        const ownerDir = join(agentRuntimeDir(input.agent.run_id, input.agent.agent_id), "pi-rpc");
        if ((previous.dir !== ownerDir && (typeof previous.dir !== "string" || resolve(previous.dir) !== previous.dir || installationPath(previous.dir) !== ownerDir)) || previous.job.cwd !== realpathSync(input.agent.repo_dir ?? process.cwd()) || previous.job.flow_instance_id !== flowId ||
            input.metadata?.configured_agent !== undefined || input.server || input.attachments?.length || input.metadata?.profile || input.metadata?.approval_policy ||
            (input.model !== undefined && ![previous.job.model, previous.job.model_id].includes(input.model)) ||
            (input.metadata?.model_provider !== undefined && input.metadata.model_provider !== previous.job.provider) ||
            (input.metadata?.reasoning_effort !== undefined && input.metadata.reasoning_effort !== previous.job.thinking))
            throw unsupported("Pi flow continuation must retain its frozen execution identity and configuration.");
        this.state(previous);
        const sandbox = input.metadata?.sandbox ?? "workspace";
        if (sandbox !== "workspace" && sandbox !== "read_only")
            throw unsupported("Pi flow sandbox must be read_only or workspace.");
        const artifacts = flowArtifactAccess(previous.job.db_path, input.agent.agent_id, input.agent.run_id, flowId, stepId);
        const data = { ...previous, job: { ...previous.job, sandbox, step_instance_id: stepId, read_artifacts: artifacts.read, write_artifacts: sandbox === "workspace" ? artifacts.write : [] } };
        await this.launch(data, input.prompt ?? "", false);
        return { backend: this.kind, id: input.agent.agent_id, data: { ...data } };
    }
    async launch(data, prompt, initial, sourceThreadId) {
        requirePiSandbox();
        const id = enqueuePiJob(data.dir, { ...data.job, prompt, source_thread_id: sourceThreadId }, initial);
        const bundled = fileURLToPath(new URL("./pi-rpc-runner.js", import.meta.url));
        const runner = existsSync(bundled) ? bundled : fileURLToPath(new URL("../../dist/adapters/pi-rpc-runner.js", import.meta.url));
        const env = { ...process.env, AGENT_CONTROL_HOME: defaultControlHome() };
        delete env.AGENT_CONTROL_TOKEN;
        delete env.AGENT_CONTROL_ADMIN_KEY;
        delete env.CODEX_THREAD_ID;
        delete env.AGENT_CONTROL_REQUESTER_THREAD_ID;
        await spawnDetachedSupervisor(runner, ["--supervise-pi", data.dir], { cwd: data.dir, env, logFile: join(data.dir, "supervisor.log") });
        if (initial) {
            for (let i = 0; i < 100; i++) {
                if (existsSync(join(data.dir, "ready")))
                    return id;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            throw unsupported("Pi supervisor did not acknowledge startup; inspect the existing invocation before retrying.");
        }
        return id;
    }
    state(data) {
        const state = readPiState(data.dir);
        if (state.status === "running" && Date.now() - Date.parse(state.updated_at) > 30_000) {
            throw new ControllerError("Pi supervisor heartbeat is unavailable; do not create another session writer.", "backend_unavailable");
        }
        return state;
    }
    async sendMessage(handle, message) { await this.sendMessageWithReceipt(handle, message); }
    async sendMessageWithReceipt(handle, message) {
        const data = handle.data;
        this.state(data);
        const source = message.metadata?.source_thread_id;
        const id = await this.launch(data, message.message, false, typeof source === "string" ? source : undefined);
        return { delivered: false, queued: true, message_id: id, orchestrator_action: null };
    }
    async getStatus(handle) {
        const state = this.state(handle.data);
        return { status: state.status, updatedAt: state.updated_at, ...(state.error ? { failureReason: state.error.reason } : {}),
            data: { session_id: state.session_id, session_file: state.session_file, exit_code: state.exit_code,
                ...(state.error ? { error: state.error, reason: state.error.reason } : {}) } };
    }
    async readLatest(handle, options) {
        const data = handle.data, state = this.state(data);
        const path = join(data.dir, "events.jsonl");
        const messages = new Map();
        let turn = "initial", sequence = 0;
        for (const line of (existsSync(path) ? readFileSync(path, "utf8") : "").split("\n")) {
            let event;
            try {
                event = JSON.parse(line);
            }
            catch {
                continue;
            }
            const timestamp = typeof event.created_at === "string" ? event.created_at : state.updated_at;
            if (event.type === "agent_control.prompt") {
                turn = String(event.turn_id);
                messages.set(`prompt-${turn}`, { id: `prompt-${turn}`, role: "user", text: String(event.text), created_at: timestamp });
            }
            else if (event.type === "message_end") {
                const value = object(event.message), content = Array.isArray(value.content) ? value.content : [];
                const text = content.filter(part => object(part).type === "text").map(part => String(object(part).text ?? "")).join("\n");
                if (text) {
                    const id = `${turn}:message:${value.timestamp ?? ++sequence}`;
                    messages.set(id, { id, role: "assistant", text, created_at: timestamp, metadata: { type: "text", turnId: turn } });
                }
            }
            else if (String(event.type).startsWith("tool_execution_")) {
                const id = `${turn}:tool:${event.toolCallId}`;
                const previous = messages.get(id)?.metadata?.tool_activity;
                const result = object(event.result), text = Array.isArray(result.content) ? result.content.map(part => String(object(part).text ?? "")).join("\n") : undefined;
                const status = event.type === "tool_execution_end" ? event.isError === true ? "failed" : "completed" : "running";
                const item = { tool: event.toolName, status, arguments: event.args ?? previous?.input,
                    ...(typeof text === "string" ? { output: text } : {}) };
                messages.set(id, { id, role: "tool", text: String(event.toolName) + (text ? `\n${text}` : ""), created_at: timestamp,
                    metadata: { type: "tool", turnId: turn, itemType: "pi_tool_call", tool_activity: toolActivity(item, id) } });
            }
            else if (event.type === "agent_control.turn_finished" && event.status === "failed") {
                messages.set(`failure-${turn}`, { id: `failure-${turn}`, role: "system", text: "The agent could not complete this turn. See Logs for technical details.", created_at: timestamp });
            }
        }
        return [...messages.values()].slice(-options.limit);
    }
    readUsage(handle) {
        const data = handle.data, path = join(data.dir, "events.jsonl");
        if (!existsSync(path))
            return null;
        const usage = new Map();
        let turn = "initial", captured = "";
        for (const line of readFileSync(path, "utf8").split("\n")) {
            try {
                const event = JSON.parse(line);
                if (event.type === "agent_control.prompt")
                    turn = String(event.turn_id);
                if (event.type === "message_end" && event.message?.usage) {
                    usage.set(`${turn}:${event.message.timestamp}`, event.message.usage);
                    if (typeof event.created_at === "string")
                        captured = event.created_at;
                }
            }
            catch { /* Ignore a partial trailing record. */ }
        }
        if (!usage.size)
            return null;
        const sum = (key) => { const values = [...usage.values()].map(value => value[key]); return values.every(value => typeof value === "number" && Number.isFinite(value) && value >= 0) ? values.reduce((total, value) => total + value, 0) : null; };
        const input = sum("input"), cacheRead = sum("cacheRead"), cacheWrite = sum("cacheWrite"), output = sum("output");
        return { input_tokens: input === null || cacheRead === null || cacheWrite === null ? null : input + cacheRead + cacheWrite,
            output_tokens: output, total_tokens: sum("totalTokens"), cached_input_tokens: cacheRead, cache_write_input_tokens: cacheWrite,
            reasoning_output_tokens: null, context_used: null, context_limit: null, model: data.resolved_model,
            source: "pi-rpc", captured_at: captured || this.state(data).updated_at };
    }
    async interrupt(handle) { return this.stop(handle, { mode: "interrupt" }); }
    async stop(handle, options) {
        const data = handle.data, target = requestPiStop(data.dir, options.mode);
        for (let i = 0; i < 100; i++) {
            const state = this.state(data);
            if (!target || state.turn_id !== target || state.status !== "running")
                return { status: state.status };
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw unsupported("Pi stop is still pending; retain this invocation and inspect its status.");
    }
    watchStatus(handle, onChange) {
        let previous = "", busy = false;
        const timer = setInterval(async () => {
            if (busy)
                return;
            busy = true;
            try {
                const state = await this.getStatus(handle), signature = JSON.stringify({ status: state.status, data: state.data });
                if (signature !== previous) {
                    previous = signature;
                    await onChange(state);
                }
            }
            catch { /* Controller owns unavailable-state reporting. */ }
            finally {
                busy = false;
            }
        }, 1000);
        timer.unref();
        return () => clearInterval(timer);
    }
}
/** Derive artifact scope from durable assignments, never model-supplied paths. */
function flowArtifactAccess(dbPath, agent, run, flow, step) {
    const db = new Database(installationPath(dbPath), { readonly: true, fileMustExist: true });
    try {
        const assignment = db.prepare("select s.input_json from flow_step_instances s join flow_instances f on f.flow_instance_id=s.flow_instance_id where s.step_instance_id=? and s.flow_instance_id=? and s.agent_id=? and f.run_id=?").get(step, flow, agent, run);
        if (!assignment)
            throw unsupported("Pi flow execution does not own this durable step assignment.");
        const input = object(JSON.parse(assignment.input_json));
        const paths = (values) => Object.values(object(values)).flatMap(value => {
            const entry = object(value);
            return [entry.path, entry.snapshot_path].filter((path) => typeof path === "string" && isAbsolute(path));
        });
        const write = paths(input.output_artifacts);
        for (const path of write)
            mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        return { read: [...new Set([...paths(input.input_artifacts), ...write.filter(path => existsSync(path))])], write: [...new Set(write)] };
    }
    finally {
        db.close();
    }
}
