import { execFileSync } from "node:child_process";
import { cliQueueState, queueCliMessage, resolveCliContinuity } from "../adapters/attached-cli-bridge.js";
import { readCodexSession } from "../adapters/codex-session.js";
import { inspectSessionControl } from "../adapters/session-control.js";
import { defaultCodexControlSocket, remoteSession } from "../adapters/codex-socket.js";
import { boundAccount, verifyCodexAccount } from "../adapters/codex-account.js";
import { requireCodexExecutable } from "../core/executables.js";
import { selectCodexAccount } from "../usage/codex-cli-profiles.js";
import { realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import { sameNativePath } from "../core/paths.js";
import { z } from "zod";
import { readCodexChatCatalog } from "../core/agent-definition-inventory.js";
import { supervisorState } from "../core/agent-conversation-identity.js";
import { ControllerError } from "../core/errors.js";
import { NativeInbox, nativeQuestionId } from "../core/native-inbox.js";
import { discoverHarnessRuntime } from "../core/harnesses.js";
import { readPiModels } from "../core/pi-inventory.js";
import { chamberModels, chamberSession, sendChamberChat } from "./chamber-chat.js";
import { codexChatOptions, originalPermissions, sendCodexChat } from "./codex-chat.js";
import { laterCliTurn } from "./cli-continuation.js";
import { PiChat } from "./pi-chat.js";
import { defaultAgentName } from "../agent-names.js";
import { desktopChatTarget, managed, projectKey } from "./monitor.js";
const key = z.string().min(1).max(512);
const targetSchema = z.union([
    z.object({ id: key }).strict(),
    z.object({ agentId: key, id: key.optional() }).strict(),
    z.object({
        codexAccount: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/).optional(),
        harness: z.enum(["pi", "codex-cli", "openchamber"]), directory: z.string().min(1).max(4096),
        title: z.string().trim().max(100).optional(), sandbox: z.enum(["read_only", "workspace"]).optional(),
        location: z.object({ companyId: z.string().uuid(), departmentId: z.string().uuid() }).strict().optional()
    }).strict()
]);
const messageSchema = z.object({
    target: targetSchema, text: z.string().trim().min(1).max(64_000),
    model: key.optional(), effort: key.optional(), replyTo: z.string().regex(nativeQuestionId).optional()
}).strict();
const unavailable = (reason) => ({ options: { models: [], reason } });
const invalid = (message) => new ControllerError(message, "validation");
function projectDir(value) {
    if (!value || !isAbsolute(value) || value.includes("\0") || !statSync(value, { throwIfNoEntry: false })?.isDirectory()) {
        throw invalid("Choose an existing project folder using its full path.");
    }
    return resolve(value);
}
function choices(models) {
    return models.filter(m => m.available).map(m => ({
        id: m.model_provider + "/" + m.id, label: m.display_name || m.id, provider: m.model_provider,
        efforts: m.supported_reasoning_efforts
    }));
}
function catalog(models, model, effort) {
    const match = models.find(m => m.id === model);
    return { models, model: match?.id ?? (models.length === 1 ? models[0].id : undefined),
        effort: effort && match?.efforts?.includes(effort) ? effort : undefined,
        reason: models.length ? undefined : "No available models. Check this harness and its provider sign-in." };
}
function selected(models, input) {
    const choice = models.find(m => m.id === input.model);
    if (!choice)
        throw invalid("Choose a model available for this conversation.");
    return { provider: choice.provider, model: choice.id.slice(choice.provider.length + 1), effort: input.effort };
}
async function piModels(directory) {
    return choices(await readPiModels(discoverHarnessRuntime("pi"), directory));
}
function nativeId(item) {
    return item.id.slice(item.id.indexOf(":") + 1);
}
export class ChatService {
    store;
    controller;
    activity;
    offices;
    pi = new PiChat();
    sending = new Set();
    constructor(store, controller, activity, offices) {
        this.store = store;
        this.controller = controller;
        this.activity = activity;
        this.offices = offices;
        // A one-off guest belongs in the room where it was started, without
        // modifying the reusable team, its assignments or its context policy.
        store.db.exec(`create table if not exists chat_locations(
      identity text primary key, company_id text not null, department_id text not null)`);
    }
    close() { this.pi.close(); }
    locate(snapshot) {
        const rows = this.store.db.prepare("select identity, company_id, department_id from chat_locations").all();
        if (!rows.length)
            return snapshot;
        const rooms = new Set(this.offices.list().companies.flatMap(c => c.departments.map(d => c.id + "/" + d.id)));
        const locations = new Map(rows.filter(r => rooms.has(r.company_id + "/" + r.department_id))
            .map(row => [row.identity, { companyId: row.company_id, departmentId: row.department_id }]));
        for (const item of snapshot.items) {
            const room = locations.get(item.id) ?? locations.get("control:" + item.agentId);
            if (room) {
                item.location = room;
                item.inOffice = true;
            }
        }
        return snapshot;
    }
    async projects() {
        const { companies, directory } = this.offices.list();
        if (!this.activity.directories().length)
            await this.activity.snapshot();
        const paths = new Set([directory, ...companies.map(c => c.repo), ...this.activity.directories()]);
        return [...paths].flatMap(path => {
            try {
                const directory = projectDir(path);
                return [{ directory, name: basename(directory) || directory, id: projectKey(directory) }];
            }
            catch {
                return [];
            }
        });
    }
    async options(params) {
        const parsed = targetSchema.safeParse(Object.fromEntries(params));
        if (!parsed.success)
            throw invalid("Invalid conversation target.");
        return (await this.route(parsed.data)).options;
    }
    async send(body) {
        const parsed = messageSchema.safeParse(body);
        if (!parsed.success)
            throw invalid("Choose a conversation and enter a message of up to 64,000 characters.");
        const { target, ...input } = parsed.data;
        if (input.replyTo && (!("id" in target) || !target.id || input.model || input.effort || input.text.length > 8000)) {
            throw invalid("Reply to the original question using its existing thread and settings.");
        }
        const owner = "agentId" in target ? target.agentId : "id" in target ? this.activity.find(target.id)?.agentId : undefined;
        const identity = owner ? "control:" + owner : "id" in target ? target.id : undefined;
        if (identity && this.sending.has(identity))
            throw invalid("A message is already being sent.");
        if (identity)
            this.sending.add(identity);
        try {
            // Resolve again at dispatch. Never trust a browser-supplied executable,
            // credential, session path, permission policy or stale model list.
            const { options, deliver, desktopChat } = await this.route(target, true);
            if (options.reason || !deliver)
                throw invalid(options.reason || "This conversation is read-only.");
            if (input.replyTo && !desktopChat)
                throw invalid("Check the original question in Codex Desktop.");
            const model = options.models.find(m => m.id === input.model);
            if (input.model && !model)
                throw invalid("The selected model is no longer available.");
            if (input.effort && !model?.efforts?.includes(input.effort))
                throw invalid("Invalid effort for this model.");
            return await deliver(input);
        }
        finally {
            if (identity)
                this.sending.delete(identity);
        }
    }
    /** An existing conversation may coordinate another one without becoming
     * its operator. The caller cannot select a model, permissions or a new chat. */
    async continuation(item) {
        if (item.voiceActive || item.questionPending || ["working", "waiting", "queued", "quota"].includes(item.state)) {
            return { reason: "This conversation is busy or waiting for input. Check it again before sending." };
        }
        const agent = item.agentId ? this.controller.getAgent(item.agentId) : undefined;
        if (agent?.unregistered_at)
            return { reason: "This conversation is no longer available." };
        if (agent && managed(agent, Date.now()).id !== item.id) {
            return { reason: "The agent's original conversation could not be verified." };
        }
        if (item.id.startsWith("control:"))
            return { reason: "The agent has no verified native conversation yet." };
        if (agent?.backend === "opencode-server") {
            const { server, sessionId } = agent.backend_handle ?? {};
            if (typeof server !== "string" || typeof sessionId !== "string" || item.id !== "openchamber:" + sessionId) {
                return { reason: "OpenCode did not record an exact conversation ID." };
            }
            if (URL.canParse(server) && new URL(server).pathname.replace(/\/+$/, "").endsWith("/api")) {
                const session = await chamberSession(sessionId, server);
                if (session.busy || !session.model || !session.directory || !agent.repo_dir || !sameNativePath(resolve(session.directory), resolve(agent.repo_dir))) {
                    return { reason: "Check the original OpenChamber conversation, project and active turn." };
                }
            }
        }
        const { options, deliver } = await this.existing(item, agent, true);
        if (!deliver || options.reason)
            return { reason: options.reason ?? "This conversation is read-only." };
        return { send: (text, requestId) => deliver({ text }, requestId) };
    }
    async route(target, fresh = false) {
        if ("harness" in target)
            return this.create(target);
        let agent;
        let item;
        if ("agentId" in target) {
            agent = this.controller.getAgent(target.agentId);
            item = managed(agent, Date.now());
            if (target.id && target.id !== item.id)
                return unavailable("This agent changed conversations. Refresh the chat.");
            if (item.id.startsWith("codex:")) {
                const observed = fresh ? await this.activity.conversation(item.id) : this.activity.find(item.id) ?? await this.activity.conversation(item.id);
                if (observed?.agentId && observed.agentId !== agent.agent_id)
                    return unavailable("The conversation owner changed. Refresh the chat.");
                item = observed ?? item;
            }
        }
        else if (target.id.startsWith("codex:") && !target.id.startsWith("codex:remote:")) {
            item = fresh ? await this.activity.conversation(target.id) : this.activity.find(target.id) ?? await this.activity.conversation(target.id);
            if (item?.agentId)
                agent = this.controller.getAgent(item.agentId);
        }
        else {
            if (fresh || !this.activity.find(target.id))
                await this.activity.snapshot();
            item = this.activity.find(target.id);
            if (item?.agentId)
                agent = this.controller.getAgent(item.agentId);
        }
        if (!item || agent?.unregistered_at)
            return unavailable("This conversation is no longer available.");
        return this.existing(item, agent, false);
    }
    async existing(item, agent, keepSettings) {
        if (agent && agent.role !== "observer" && agent.role !== "orchestrator" && agent.backend !== "codex-session") {
            return this.worker(agent, item, keepSettings);
        }
        if (agent?.backend === "codex-session" && (keepSettings || (agent.backend_handle && remoteSession(agent.backend_handle)) || boundAccount(agent.backend_handle))) {
            const data = agent.backend_handle;
            if (!data || data.cancel_requested || (boundAccount(data) && !data.cli_continuity))
                return unavailable("Reattach to the original Codex session.");
            if (keepSettings && (remoteSession(data) || data.prefer_app_server || !data.cli_continuity)) {
                try {
                    if (String(data.app_server_url ?? "").startsWith("stdio"))
                        return unavailable("Connect the persistent Codex app-server.");
                    const thread = await inspectSessionControl({ id: agent.agent_id, backend: agent.backend, data });
                    if (thread.status.type !== "idle" || thread.canAcceptDirectInput === false || thread.turns?.some(turn => turn.status === "inProgress")) {
                        return unavailable("The original Codex app-server has no idle writer for this thread.");
                    }
                }
                catch {
                    return unavailable("Check the original Codex app-server connection.");
                }
            }
            return { options: { models: [], note: "Uses this session’s original Codex account and model." }, deliver: async (input) => {
                    const result = await this.controller.sendMessage(agent.agent_id, input.text);
                    return { id: item.id, agentId: agent.agent_id, queued: !result.delivered,
                        ...(keepSettings && !result.delivered && result.message_id ? { messageId: result.message_id } : {}) };
                } };
        }
        if (item.id.startsWith("codex:")) {
            const owner = item.codexOwner;
            if (owner?.accountId && !agent && !item.parentId && item.source === "codex-cli" &&
                !statSync(defaultCodexControlSocket(owner.home), { throwIfNoEntry: false }) &&
                ["failed", "completed", "stopped", "paused"].includes(item.state)) {
                const session = readCodexSession(owner.threadId, owner.home);
                const queue = cliQueueState(owner.threadId);
                if (!session?.owner || session.path !== owner.rolloutPath || session.cwd !== item.directory ||
                    session.status !== (item.state === "paused" ? "stopped" : item.state) || !originalPermissions(session) || queue.pending || queue.uncertain) {
                    return unavailable("Continue in the original Codex CLI session.");
                }
                try {
                    const account = await verifyCodexAccount(owner.accountId, { home: owner.home, owner: session.owner });
                    const continuity = resolveCliContinuity(owner.threadId, undefined, null, account);
                    return { options: { models: [], note: "Uses this session’s original Codex account and model." }, deliver: async (input) => {
                            const messageId = queueCliMessage(continuity, input.text);
                            return { id: item.id, queued: true, ...(keepSettings ? { messageId } : {}) };
                        } };
                }
                catch {
                    return unavailable("Check the original Codex CLI account and session.");
                }
            }
            const desktopChat = !keepSettings && desktopChatTarget(item, agent);
            return { options: await codexChatOptions(item, { includeCatalog: !keepSettings, desktopChat }), desktopChat, deliver: async (input, requestId) => {
                    const nativeId = input.replyTo;
                    const inbox = nativeId ? new NativeInbox(this.store) : undefined;
                    const receipt = await sendCodexChat(item, input, { requestId, desktopChat, reply: nativeId && inbox ?
                            (messageId, turnId) => inbox.reserveMessage(item.id, nativeId, input.text, messageId, turnId) : undefined });
                    if (inbox && receipt.messageId)
                        inbox.acknowledgeMessage(receipt.messageId, !!receipt.queued);
                    return receipt;
                } };
        }
        if (item.id.startsWith("openchamber:")) {
            const sessionId = nativeId(item);
            const session = await chamberSession(sessionId);
            if (session.busy)
                return unavailable("OpenChamber is working. Reply when this turn finishes.");
            const directory = projectDir(session.directory);
            if (item.directory && !sameNativePath(directory, resolve(item.directory)))
                return unavailable("The session project has changed.");
            if (keepSettings && !session.model)
                return unavailable("OpenChamber could not verify the conversation model.");
            const options = keepSettings ? { models: [] } : catalog(await chamberModels(directory), session.model, session.effort);
            return { options, deliver: async (input, requestId) => {
                    const model = keepSettings ? session.model : input.model;
                    if (!model)
                        throw invalid("Choose an OpenChamber model.");
                    await sendChamberChat({ text: input.text, sessionId, directory, model, keepSettings, requestId,
                        effort: keepSettings ? session.effort : input.effort });
                    return { id: item.id, queued: true, ...(requestId ? { messageId: "msg_" + requestId } : {}) };
                } };
        }
        if (item.id.startsWith("pi:")) {
            if (process.platform === "win32")
                return unavailable("Pi sessions are read-only here because the required process sandbox is unavailable.");
            const state = await this.pi.inspect(item);
            if (state.reason)
                return unavailable(state.reason);
            if (keepSettings) {
                const { model, provider, effort } = state;
                if (!model || !provider)
                    return unavailable("Pi could not verify the conversation model.");
                return { options: { models: [] }, deliver: async (input) => {
                        await this.pi.send(item, { text: input.text, model, provider, effort }, true);
                        return { id: item.id };
                    } };
            }
            const models = await piModels(projectDir(item.directory));
            const options = catalog(models, state.provider + "/" + state.model, state.effort);
            return { options: { ...options, note: "Resumes this Pi session in text-only mode." }, deliver: async (input) => {
                    await this.pi.send(item, { text: input.text, ...selected(models, input) });
                    return { id: item.id };
                } };
        }
        return unavailable("Continue in the original application.");
    }
    async worker(agent, item, keepSettings) {
        const data = agent.backend_handle;
        if (agent.backend === "pi-rpc" && process.platform === "win32")
            return unavailable("Pi sessions are read-only here because the required process sandbox is unavailable.");
        const supervised = agent.backend === "pi-rpc" || agent.backend === "codex-cli";
        if (!data || (!supervised && !["opencode-server", "codex-thread"].includes(agent.backend)) ||
            data.agent_control_role === "orchestrator" || data.agent_control_role === "observer") {
            return unavailable("This conversation is controlled by its parent.");
        }
        if (agent.status === "stopping" || data.flow_instance_id || data.bridge_grant_id) {
            return unavailable("This agent cannot receive a direct message.");
        }
        const reconcile = agent.status === "stopped" && managed(agent, Date.now()).id === item.id
            ? await laterCliTurn(this.store, agent, item).catch(() => undefined) : undefined;
        if (agent.status === "stopped" && !reconcile)
            return unavailable("This agent is stopped. Check its original conversation before continuing.");
        if (supervised) {
            const state = supervisorState(agent);
            if (!state || (!state.thread_id && !state.session_id && !["queued", "running"].includes(String(state.status)))) {
                return unavailable("This worker has no session to resume.");
            }
        }
        let options = { models: [], note: "Uses the agent’s saved configuration." };
        if (!keepSettings && !reconcile && agent.backend === "codex-cli" && agent.role === "chat" && !data.snapshot_hash && !data.profile) {
            const account = boundAccount(data);
            const available = await readCodexChatCatalog(projectDir(agent.repo_dir), account && requireCodexExecutable(), account?.home);
            const models = choices(available.models).filter(m => m.provider === data.model_provider);
            const current = data.model_provider + "/" + agent.model;
            if (models.some(m => m.id === current)) {
                options = catalog(models, current, typeof data.reasoning_effort === "string" ? data.reasoning_effort : undefined);
            }
        }
        return { options, deliver: async (input) => {
                const selection = input.model ? selected(options.models, input) : undefined;
                if (reconcile && !reconcile())
                    throw invalid("The original CLI session changed. Check its latest turn before sending.");
                const result = await this.controller.sendMessage(agent.agent_id, input.text, selection);
                return { id: item.id, agentId: agent.agent_id, queued: !result.delivered,
                    ...(keepSettings && !result.delivered && result.message_id ? { messageId: result.message_id } : {}) };
            } };
    }
    checkRoom(directory, location) {
        const company = this.offices.list().companies.find(c => c.id === location.companyId);
        if (!company?.departments.some(d => d.id === location.departmentId) || !isOfficeProject(directory, company.repo)) {
            throw invalid("The room or its project has changed. Reopen the door and try again.");
        }
    }
    async create(target) {
        const { harness, location, codexAccount } = target;
        if (codexAccount && harness !== "codex-cli")
            throw invalid("The account selector requires Codex CLI.");
        const directory = projectDir(target.directory);
        let options;
        if (harness === "codex-cli") {
            const account = codexAccount ? await selectCodexAccount(codexAccount) : undefined;
            const available = await readCodexChatCatalog(directory, account && requireCodexExecutable(), account?.home);
            const models = choices(available.models).filter(model => !account || model.provider === "openai");
            options = catalog(models, available.provider + "/" + available.model, available.effort);
        }
        else if (harness === "pi") {
            if (process.platform === "win32")
                return unavailable("Starting Pi requires the macOS process sandbox.");
            options = { ...catalog(await piModels(directory)), note: "Pi keeps the selected model for this session." };
        }
        else {
            options = { ...catalog(await chamberModels(directory)), note: "Uses OpenChamber permissions." };
        }
        return { options, deliver: async (input) => {
                if (location)
                    this.checkRoom(directory, location);
                const title = target.title || defaultAgentName(crypto.randomUUID(), this.activity.recentNames());
                let result;
                if (harness === "openchamber") {
                    if (!input.model || target.sandbox)
                        throw invalid("Choose an OpenChamber model and use its native permissions.");
                    const { sessionId } = await sendChamberChat({ ...input, directory, model: input.model, title });
                    result = { id: "openchamber:" + sessionId, queued: true };
                }
                else {
                    const agent = await this.controller.startChat({ title, directory, codexAccount, text: input.text,
                        backend: harness === "pi" ? "pi-rpc" : "codex-cli", sandbox: target.sandbox ?? "read_only",
                        ...selected(options.models, input) });
                    result = { id: "control:" + agent.agent_id, agentId: agent.agent_id, queued: true };
                }
                if (location)
                    this.store.db.prepare("insert or replace into chat_locations values (?, ?, ?)")
                        .run(result.id, location.companyId, location.departmentId);
                return { ...result, projectId: projectKey(directory) };
            } };
    }
}
// Only an explicit room selection associates a linked checkout with the main
// office. Keep the actual working directory for its own instructions and tools.
export function isOfficeProject(directory, project) {
    try {
        const target = realpathSync(directory);
        const main = realpathSync(project);
        if (sameNativePath(target, main))
            return true;
        const env = { ...process.env };
        for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"])
            delete env[key];
        const linked = (cwd) => execFileSync("git", ["-C", cwd, "worktree", "list", "--porcelain", "-z"], { env, encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] }).split("\0")
            .filter(field => field.startsWith("worktree ")).map(field => field.slice(9));
        return linked(main).some(path => sameNativePath(path, target)) && linked(target).some(path => sameNativePath(path, main));
    }
    catch {
        return false;
    }
}
