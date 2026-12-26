import { codexQuotaWait } from "../usage/codex-quota-policy.js";
import { requireCodexExecutable } from "../core/executables.js";
import { executionHarness } from "../core/harnesses.js";
import { toolActivity } from "../core/tool-activity.js";
import { readCodexSession, sessionUsage } from "./codex-session.js";
import Database from "../storage/database.js";
import { AgentAccessStore } from "../core/agent-access.js";
import { PermissionRequests } from "../core/permission-requests.js";
import { readInteractiveProfile } from "./codex-interactive-profile.js";
import { parse as parseToml } from "smol-toml";
import { createHash } from "node:crypto";
import { serviceCodexHome } from "../usage/codex-cli-profiles.js";
import { verifyCodexAccount } from "./codex-account.js";
import { spawnDetachedSupervisor } from "../core/detached-supervisor.js";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ControllerError } from "../core/errors.js";
import { agentRuntimeDir, defaultControlHome } from "../core/paths.js";
import { credentialIdentityPath, installationPath } from "../core/machiya-identity.js";
import { claimQueuedRestart, enqueueCliJob, recoverCliSupervisor, requestCliStop } from "./codex-cli-runner.js";
import { compiledSnapshotHash } from "../core/agent-definition-inventory.js";
const unsupported = (message) => new ControllerError(message, "unsupported_operation");
function configuredAgent(value) {
    if (value === undefined)
        return undefined;
    const candidate = value && typeof value === "object" && !Array.isArray(value)
        ? value
        : {};
    if (executionHarness(candidate) !== "codex" ||
        candidate.snapshot_version !== 1 ||
        typeof candidate.definition_id !== "string" ||
        typeof candidate.model !== "string" ||
        typeof candidate.model_provider !== "string" ||
        typeof candidate.reasoning_effort !== "string" ||
        typeof candidate.executable !== "string" ||
        typeof candidate.repo_dir !== "string" ||
        !Array.isArray(candidate.plugins) ||
        !Array.isArray(candidate.skills) ||
        !Array.isArray(candidate.mcp_servers) ||
        !Array.isArray(candidate.apps) ||
        !Array.isArray(candidate.app_server_overrides)) {
        throw unsupported("Configured-agent launch metadata is invalid.");
    }
    return candidate;
}
function agentRuntimeDirFromData(data) {
    return dirname(data.dir);
}
/** Preserve historical job bytes for deduplication, including runtime paths
 * in a flow or quota fence. New workers record the current physical paths. */
function workerJobPath(data, path) {
    return installationPath(data.dir) !== data.dir ? credentialIdentityPath(path) : installationPath(path);
}
export class CodexCliAdapter {
    kind = "codex-cli";
    capabilities() { return { canStart: true, canInterrupt: true, canRequestPermissions: true, canSendMessage: true, canReadLatest: true, canStopGracefully: true, canForceStop: true, canStreamMessages: false, canInspectStatusCheaply: true, canAttachExisting: false }; }
    validateInteractiveAccess(handle) {
        const data = handle.data;
        if (data.profile && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(data.profile))
            throw unsupported("Invalid persisted Codex profile name.");
        readInteractiveProfile(data.profile ? join(data.codex_account?.home ?? serviceCodexHome(), `${data.profile}.config.toml`) : undefined, data.profile_hash);
    }
    async start(input) {
        const flowId = input.metadata?.flow_instance_id;
        const stepId = input.metadata?.step_instance_id ?? input.metadata?.flow_step_instance_id;
        const flow = flowId !== undefined || stepId !== undefined;
        if (flow && (typeof flowId !== "string" || !flowId.trim() || typeof stepId !== "string" || !stepId.trim())) {
            throw unsupported("CLI flow execution requires flow_instance_id and step_instance_id.");
        }
        if (flow && !["workspace", "read_only"].includes(String(input.metadata?.sandbox))) {
            throw unsupported("CLI flow execution requires an explicit phase sandbox.");
        }
        const modelProvider = input.metadata?.model_provider;
        if (modelProvider !== undefined && (typeof modelProvider !== "string" || !modelProvider.trim())) {
            throw unsupported("Invalid Codex model provider.");
        }
        const writableRoot = input.metadata?.flow_writable_root;
        if (writableRoot !== undefined && (!flow || typeof writableRoot !== "string" || !isAbsolute(writableRoot))) {
            throw unsupported("CLI flow_writable_root requires a flow phase and an absolute path.");
        }
        if (input.agent.backend_handle) {
            if (!flow)
                throw unsupported("This CLI worker already has an execution; continue its existing session instead.");
            return this.continueFlow(input, flowId, stepId);
        }
        const configured = configuredAgent(input.metadata?.configured_agent);
        if (!configured && input.attachments?.length)
            throw unsupported("codex-cli does not support attachments; configure a Codex profile instead.");
        if (input.server)
            throw unsupported("codex-cli does not support a server override; configure a Codex profile instead.");
        const profile = input.metadata?.profile;
        if (profile !== undefined && (typeof profile !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(profile)))
            throw unsupported("Invalid Codex profile name.");
        const sandbox = input.metadata?.sandbox ?? "workspace";
        if (!["workspace", "read_only"].includes(String(sandbox)))
            throw unsupported("codex-cli sandbox must be read_only or workspace.");
        if (configured && profile)
            throw unsupported("Configured agents cannot also select a mutable Codex profile.");
        const account = input.metadata?.codex_account;
        if (account !== undefined && (typeof account !== "string" || configured))
            throw unsupported("Choose a local account ID for an ad hoc Codex CLI worker.");
        const binding = typeof account === "string" ? await verifyCodexAccount(account) : undefined;
        const data = { ...(binding ? { codex_account: binding } : {}), dir: join(agentRuntimeDir(input.agent.run_id, input.agent.agent_id), "codex-cli"), cwd: input.agent.repo_dir ?? process.cwd(), profile: profile,
            model: configured?.model ?? input.model ?? input.agent.model ?? undefined, sandbox: sandbox === "read_only" ? "read-only" : "workspace-write", reasoning_effort: input.metadata?.reasoning_effort };
        if (flow) {
            data.flow_instance_id = flowId;
            data.step_instance_id = stepId;
            if (data.sandbox === "workspace-write" && typeof writableRoot === "string")
                data.flow_writable_root = installationPath(resolve(writableRoot));
        }
        mkdirSync(data.dir, { recursive: true, mode: 0o700 });
        if (existsSync(join(data.dir, "state.json")))
            throw unsupported("This CLI worker already has an execution; continue its existing session instead.");
        if (data.profile)
            data.profile_hash = this.profileHash(data.profile, data.codex_account?.home);
        // Presentation only: never turn the profile's model into a CLI override.
        const identity = this.profileIdentity(data.profile, binding?.home);
        data.resolved_model = configured?.model ?? data.model ?? identity.model;
        data.model_provider = configured?.model_provider ?? modelProvider ?? identity.provider;
        if (binding && data.model_provider !== "openai")
            throw unsupported("A Codex account requires the OpenAI provider.");
        if (!configured && typeof modelProvider === "string")
            data.model_provider_override = modelProvider;
        data.reasoning_effort = configured?.reasoning_effort ?? data.reasoning_effort;
        data.logFile = join(data.dir, "stderr.log");
        data.executable = configured?.executable ?? (process.platform === "win32" ? requireCodexExecutable() : process.env.AGENT_CONTROL_CODEX_CLI_BIN ?? "codex");
        if (typeof input.metadata?.permission_db_path === "string" && input.metadata.permission_db_path !== ":memory:") {
            data.access_agent_id = input.agent.agent_id;
            data.access_db_path = installationPath(input.metadata.permission_db_path);
        }
        if (input.metadata?.approval_policy === "on-request")
            data.approval_policy = "on-request";
        if ((data.approval_policy || configured) && !data.access_db_path)
            throw unsupported("Interactive CLI requires a persistent Agent Control database.");
        if (configured) {
            if (configured.repo_dir !== data.cwd)
                throw unsupported("Configured-agent repository changed before launch.");
            const snapshot = { ...configured, execution_agent_id: input.agent.agent_id };
            const snapshotPath = join(agentRuntimeDir(input.agent.run_id, input.agent.agent_id), "configured-agent-snapshot.json");
            const snapshotHash = compiledSnapshotHash(snapshot);
            writeFileSync(snapshotPath, JSON.stringify(snapshot, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
            data.snapshot_hash = snapshotHash;
            data.definition_id = configured.definition_id;
            data.definition_name = configured.definition_name;
        }
        await this.launch(data, input.prompt ?? "", true, input.agentToken, input.attachments ?? [], flow);
        return { backend: this.kind, id: input.agent.agent_id, data: { ...data } };
    }
    async continueFlow(input, flowId, stepId) {
        const previous = input.agent.backend_handle;
        const ownerDir = join(agentRuntimeDir(input.agent.run_id, input.agent.agent_id), "codex-cli");
        if ((previous.dir !== ownerDir && (typeof previous.dir !== "string" || resolve(previous.dir) !== previous.dir || installationPath(previous.dir) !== ownerDir)) ||
            resolve(previous.cwd) !== resolve(input.agent.repo_dir ?? process.cwd()) || previous.flow_instance_id !== flowId) {
            throw unsupported("CLI flow continuation does not match the existing execution owner.");
        }
        if (input.server || input.metadata?.configured_agent !== undefined ||
            (input.model !== undefined && input.model !== (previous.model ?? previous.resolved_model)) ||
            (input.metadata?.model_provider !== undefined && input.metadata.model_provider !== previous.model_provider) ||
            (input.metadata?.codex_account !== undefined && input.metadata.codex_account !== previous.codex_account?.id) ||
            (input.metadata?.profile !== undefined && input.metadata.profile !== previous.profile) ||
            (input.metadata?.reasoning_effort !== undefined && input.metadata.reasoning_effort !== previous.reasoning_effort) ||
            (input.metadata?.approval_policy !== undefined && input.metadata.approval_policy !== previous.approval_policy)) {
            throw unsupported("CLI flow continuation must retain its frozen execution configuration.");
        }
        if (!previous.snapshot_hash && input.attachments?.length)
            throw unsupported("codex-cli does not support attachments; configure a Codex profile instead.");
        this.state(previous);
        const data = { ...previous, step_instance_id: stepId,
            sandbox: input.metadata?.sandbox === "read_only" ? "read-only" : "workspace-write",
            flow_writable_root: input.metadata?.sandbox === "workspace" && typeof input.metadata.flow_writable_root === "string"
                ? workerJobPath(previous, resolve(input.metadata.flow_writable_root)) : undefined };
        await this.launch(data, input.prompt ?? "", false, input.agentToken, input.attachments ?? [], true);
        return { backend: this.kind, id: input.agent.agent_id, data: { ...data } };
    }
    profileIdentity(profile, home = serviceCodexHome()) {
        const read = (path) => {
            try {
                return parseToml(readFileSync(path, "utf8"));
            }
            catch {
                return {};
            }
        };
        const base = read(join(home, "config.toml"));
        const selected = profile ? read(join(home, `${profile}.config.toml`)) : {};
        // Only export identity strings for display/pricing; endpoints and authentication stay private.
        const model = selected.model ?? base.model;
        const provider = selected.model_provider ?? base.model_provider ?? "openai";
        return { model: typeof model === "string" && model.trim() ? model : undefined,
            provider: typeof provider === "string" && provider.trim() ? provider : undefined };
    }
    profileHash(profile, home = serviceCodexHome()) {
        const path = join(home, `${profile}.config.toml`);
        if (!existsSync(path))
            throw unsupported("A persisted Codex profile file is required for managed CLI continuity.");
        return createHash("sha256").update(readFileSync(path)).digest("hex");
    }
    async launch(data, prompt, initial, agentToken, attachments = [], flowStart = false, recovery, recoveryTurn) {
        if (data.profile && this.profileHash(data.profile, data.codex_account?.home) !== data.profile_hash)
            throw unsupported("Codex profile changed since launch; review its model/provider before continuing.");
        const args = ["exec", "--json", "--skip-git-repo-check", "--sandbox", data.sandbox, "-c", 'approval_policy="never"'];
        if (data.flow_writable_root && data.sandbox === "workspace-write")
            args.push("--add-dir", data.flow_writable_root);
        if (data.profile)
            args.push("--profile", data.profile);
        if (data.model_provider_override)
            args.push("-c", `model_provider=${JSON.stringify(data.model_provider_override)}`);
        if (data.model)
            args.push("--model", data.model);
        if (data.reasoning_effort)
            args.push("-c", `model_reasoning_effort=${JSON.stringify(data.reasoning_effort)}`);
        const profilePath = data.profile ? join(data.codex_account?.home ?? serviceCodexHome(), `${data.profile}.config.toml`) : undefined;
        const snapshotPath = data.snapshot_hash
            ? join(agentRuntimeDirFromData(data), "configured-agent-snapshot.json")
            : undefined;
        let interactiveRequested = Boolean(data.approval_policy || snapshotPath);
        if (data.access_db_path && data.access_agent_id) {
            const db = new Database(installationPath(data.access_db_path));
            try {
                interactiveRequested ||= Boolean(new AgentAccessStore(db).getAgentAccess(data.access_agent_id).requested);
            }
            finally {
                db.close();
            }
        }
        if (interactiveRequested || (existsSync(join(data.dir, "state.json")) && this.state(data).transport === "app-server"))
            readInteractiveProfile(profilePath, data.profile_hash);
        if (agentToken)
            writeFileSync(join(data.dir, "credential"), agentToken, { mode: 0o600 });
        if (!initial && data.codex_account)
            await verifyCodexAccount(data.codex_account.id, data.codex_account);
        const job = { codex_account: data.codex_account, executable: data.executable ?? process.env.AGENT_CONTROL_CODEX_CLI_BIN ?? "codex", args, cwd: data.cwd, prompt,
            ...(recovery ? { quota_turn: recovery.turn, quota_fence: { ...recovery.fence, database: workerJobPath(data, recovery.fence.database) },
                idempotency_key: JSON.stringify(["quota", recovery.turn, recovery.fence.generation]) } : {}),
            ...(flowStart ? { idempotency_key: JSON.stringify([data.flow_instance_id, data.step_instance_id]) } : {}),
            ...(profilePath ? { profile_path: profilePath, profile_hash: data.profile_hash } : {}),
            ...(data.access_agent_id && data.access_db_path ? { interactive: { agent_id: data.access_agent_id, db_path: data.access_db_path,
                    model: data.model, model_provider: data.model_provider, model_provider_override: data.model_provider_override, reasoning_effort: data.reasoning_effort,
                    sandbox: data.sandbox === "read-only" ? "read_only" : "workspace", approval_policy: data.approval_policy,
                    ...(data.flow_instance_id ? { flow_instance_id: data.flow_instance_id, flow_writable_root: data.flow_writable_root } : {}),
                    attachments, snapshot_path: snapshotPath, snapshot_hash: data.snapshot_hash } } : {}) };
        const messageId = enqueueCliJob(data.dir, job, initial, recoveryTurn);
        await this.startSupervisor(data);
        if (initial) {
            for (let i = 0; i < 100; i++) {
                if (existsSync(join(data.dir, "ready")))
                    return messageId;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            throw unsupported("CLI supervisor did not acknowledge startup; inspect the existing execution before retrying.");
        }
        return messageId;
    }
    async startSupervisor(data) {
        // Each contender uses a process-owned lock. Enqueue and dispatch share a
        // separate short lock, so a finishing supervisor cannot lose a new message.
        const bundledRunner = fileURLToPath(new URL("./codex-cli-runner.js", import.meta.url));
        const runner = existsSync(bundledRunner) ? bundledRunner : fileURLToPath(new URL("../../dist/adapters/codex-cli-runner.js", import.meta.url));
        const env = { ...process.env, AGENT_CONTROL_HOME: defaultControlHome() };
        delete env.AGENT_CONTROL_TOKEN;
        delete env.AGENT_CONTROL_ADMIN_KEY;
        if (existsSync(join(data.dir, "credential")))
            env.AGENT_CONTROL_TOKEN = readFileSync(join(data.dir, "credential"), "utf8");
        await spawnDetachedSupervisor(runner, ["--supervise", data.dir], { cwd: data.dir, env, logFile: join(data.dir, "supervisor.log") });
    }
    async sendMessage(handle, message) {
        await this.sendMessageWithReceipt(handle, message);
    }
    async sendMessageWithReceipt(handle, message) {
        const data = handle.data;
        const observed = this.state(data); // Keep the recovery scope across asynchronous account verification.
        const recovery = message.metadata?.quota_recovery;
        const job = recovery ? { ...data, codex_account: recovery.account, model: recovery.model, reasoning_effort: recovery.effort } : data;
        const messageId = await this.launch(job, message.message, false, undefined, [], false, recovery, observed.recovered_turn_id);
        return { delivered: false, queued: true, message_id: messageId, orchestrator_action: null };
    }
    state(data) {
        let state = JSON.parse(readFileSync(join(data.dir, "state.json"), "utf8"));
        if (state.status === "blocked" || (state.status === "running" && Date.now() - Date.parse(state.updated_at) > 30_000)) {
            state = recoverCliSupervisor(data.dir) ?? state;
            if (state.status === "running" && Date.now() - Date.parse(state.updated_at) > 30_000)
                throw new ControllerError("CLI supervisor heartbeat is temporarily unavailable.", "backend_unavailable");
        }
        return state;
    }
    async getStatus(handle) {
        const data = handle.data, state = this.state(data);
        // A follow-up already accepted before the crash must not depend on
        // another user message to restart its supervisor.
        if (claimQueuedRestart(data.dir, state))
            await this.startSupervisor(data);
        let permissionId;
        if (state.status === "running" && data.access_db_path && data.access_agent_id) {
            const db = new Database(installationPath(data.access_db_path));
            try {
                permissionId = new PermissionRequests(db).list([data.access_agent_id]).find(request => request.state === "pending" && request.thread_id === state.thread_id)?.request_id;
            }
            finally {
                db.close();
            }
        }
        const account = data.codex_account;
        const wait = codexQuotaWait(handle.data);
        const checkingDispatch = state.status === "running" && wait?.thread === state.thread_id && !state.runtime_turn_id;
        const session = process.platform !== "win32" && account && !data.flow_instance_id && data.model_provider === "openai" &&
            (state.status === "failed" || checkingDispatch) && state.thread_id ? readCodexSession(state.thread_id, account.home) : null;
        const failure = session?.owner === account?.owner && session?.modelProvider === "openai" &&
            session.cwd === data.cwd && session.status === "failed" ? session.quotaFailure : undefined;
        const status = checkingDispatch && (!session?.turnId || session.turnId === wait?.failure.turn) ? "queued" : state.status;
        return { status: permissionId ? "waiting_for_input" : status, updatedAt: state.updated_at,
            ...(failure && state.thread_id ? { codexQuotaFailure: { thread: state.thread_id, failure } } : {}),
            data: { thread_id: state.thread_id, exit_code: state.exit_code, quota_intervention: state.quota_intervention,
                ...(state.error ? { error: state.error, reason: state.error.reason } : {}), ...(permissionId ? { permission_request_id: permissionId, reason: "backend_permission_request" } : {}) } };
    }
    readUsage(handle) {
        const data = handle.data;
        try {
            const state = JSON.parse(readFileSync(join(data.dir, "state.json"), "utf8"));
            const session = typeof state.thread_id === "string" ? readCodexSession(state.thread_id, data.codex_account?.home) : null;
            if (session?.usage) {
                if ((data.resolved_model && session.model !== data.resolved_model) || (data.model_provider && session.modelProvider !== data.model_provider))
                    return null;
                // The native ledger includes in-progress and interrupted requests too.
                // Interactive app-server completion events contain no CLI usage object.
                return sessionUsage({ ...handle, data: { codex_account: data.codex_account, thread_id: state.thread_id } });
            }
        }
        catch { /* Older CLI journals remain a supported, independently measured source. */ }
        const journal = join(data.dir, "events.jsonl");
        try {
            const turns = new Map();
            let generation = 0;
            const validCount = (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
            for (const line of readFileSync(journal, "utf8").split("\n")) {
                try {
                    const event = JSON.parse(line);
                    if (event.type === "agent_control.prompt")
                        generation++;
                    const usage = event.type === "turn.completed" ? event.usage : undefined;
                    if (event.type === "turn.completed") {
                        // One CLI invocation owns one turn. Repeated completion records must
                        // replace that turn, not charge it again. Cached input and reasoning
                        // output are breakdowns of the reported input/output totals, not extras.
                        turns.set(generation, { input: validCount(usage?.input_tokens) ? usage.input_tokens : null, output: validCount(usage?.output_tokens) ? usage.output_tokens : null,
                            writes: validCount(usage?.cache_write_input_tokens) && validCount(usage?.input_tokens) && usage.cache_write_input_tokens <= usage.input_tokens ? usage.cache_write_input_tokens : null,
                            cached: validCount(usage?.cached_input_tokens) && validCount(usage?.input_tokens) && usage.cached_input_tokens <= usage.input_tokens ? usage.cached_input_tokens : null,
                            reasoning: validCount(usage?.reasoning_output_tokens) && validCount(usage?.output_tokens) && usage.reasoning_output_tokens <= usage.output_tokens ? usage.reasoning_output_tokens : null });
                    }
                }
                catch { /* A partial trailing line is retried on the next observation. */ }
            }
            if (!turns.size)
                return null;
            const sum = (field) => {
                let total = 0;
                for (const turn of turns.values()) {
                    const value = turn[field];
                    if (value === null)
                        return null; // Never present a partial history as a complete total.
                    total += value;
                }
                return validCount(total) ? total : null;
            };
            const input = sum("input"), output = sum("output");
            if (input === null && output === null)
                return null;
            const total = input !== null && output !== null && validCount(input + output) ? input + output : null;
            return { input_tokens: input, output_tokens: output, total_tokens: total,
                cached_input_tokens: sum("cached"), cache_write_input_tokens: sum("writes"), reasoning_output_tokens: sum("reasoning"),
                context_used: null, context_limit: null, source: "codex-cli.turn.completed",
                model: data.resolved_model ?? data.model ?? null, captured_at: statSync(journal).mtime.toISOString() };
        }
        catch {
            return null;
        } // Missing historical journals remain unknown.
    }
    async readLatest(handle, options) {
        const data = handle.data;
        const messages = new Map();
        let generation = 0;
        let turn = 0;
        let nativeThread;
        let nativeTurn;
        // Persisted chat stays readable even if its supervisor is unavailable.
        const state = JSON.parse(readFileSync(join(data.dir, "state.json"), "utf8"));
        const updatedAt = state.updated_at;
        let failureGeneration = -1;
        for (const [index, line] of readFileSync(join(data.dir, "events.jsonl"), "utf8").split("\n").entries()) {
            try {
                const event = JSON.parse(line), item = event.item;
                if (event.type === "agent_control.prompt")
                    generation++;
                if (event.type === "thread.started")
                    nativeThread = event.thread_id;
                if (event.type === "turn.started") {
                    turn++;
                    nativeTurn = event.turn_id;
                }
                if (event.type === "agent_control.prompt")
                    messages.set(`prompt-${index}`, { id: `prompt-${index}`, role: "user", text: event.text, created_at: event.created_at });
                if (event.type === "turn.failed" || (event.type === "agent_control.turn_finished" && event.status === "failed")) {
                    failureGeneration = generation;
                    messages.set(`failure-${generation}`, this.failureMessage(generation, updatedAt));
                }
                if (!item)
                    continue;
                // Diagnostics and future unknown events are not tool invocations. Their raw
                // payload remains in the event journal and diagnostics in the technical log.
                if (!["agent_message", "todo_list", "command_execution", "mcp_tool_call", "web_search", "file_change", "collab_tool_call"].includes(item.type))
                    continue;
                const text = item.type === "agent_message" ? item.text : item.type === "todo_list" ? `update_plan\nInput: ${JSON.stringify({ plan: item.items?.map((task) => ({ step: task.text, status: task.completed ? "completed" : "pending" })) })}` : `${item.tool ?? item.command ?? item.type}\nInput: ${JSON.stringify(item)}${item.aggregated_output ? `\n${item.aggregated_output}` : ""}`;
                const id = `${generation}:${turn}:${item.id ?? `event-${index}`}`;
                messages.set(id, { id, role: item.type === "agent_message" ? "assistant" : "tool", text, created_at: updatedAt, metadata: { turnId: `${generation}:${turn}`, type: item.type === "agent_message" ? "text" : "tool", itemType: item.type,
                        ...(typeof nativeThread === "string" && typeof nativeTurn === "string" && typeof item.id === "string" ? { approval_identity: { thread_id: nativeThread, turn_id: nativeTurn, item_id: item.id } } : {}),
                        ...(item.type !== "agent_message" ? { tool_activity: toolActivity(item, id, event.type) } : {}) } });
            }
            catch { /* Ignore incomplete trailing event while the process is writing. */ }
        }
        if (state.status === "failed" && failureGeneration !== generation) {
            messages.set(`failure-${generation}`, this.failureMessage(generation, updatedAt));
        }
        return [...messages.values()].slice(-options.limit);
    }
    failureMessage(generation, created_at) {
        return { id: `failure-${generation}`, role: "system", text: "The agent could not complete this turn. See Logs for technical details.", created_at, metadata: { type: "text", itemType: "turn.failed" } };
    }
    async interrupt(handle) {
        return this.stop(handle, { mode: "interrupt" });
    }
    async stop(handle, options) {
        const data = handle.data;
        const target = requestCliStop(data.dir, options.mode);
        for (let i = 0; i < 50; i++) {
            const state = this.state(data);
            const settled = target === "legacy"
                ? state.status !== "running" && !existsSync(join(data.dir, "active"))
                : !target || state.turn_id !== target || state.status !== "running";
            if (settled)
                return { status: state.status };
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw unsupported("CLI stop is still pending; inspect status or explicitly request kill.");
    }
    watchStatus(handle, onChange) {
        let previous = "", busy = false;
        const timer = setInterval(async () => { if (busy)
            return; busy = true; try {
            const snapshot = await this.getStatus(handle), signature = JSON.stringify({ status: snapshot.status, data: snapshot.data });
            if (signature !== previous) {
                previous = signature;
                await onChange(snapshot);
            }
        }
        catch { /* Runtime may have been purged; controller owns diagnostics. */ }
        finally {
            busy = false;
        } }, 1000);
        timer.unref();
        return () => clearInterval(timer);
    }
}
