import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { defaultCodexControlSocket, existingCodexControlUrl } from "../adapters/codex-socket.js";
import { isDeepStrictEqual } from "node:util";
import { cliQueueState } from "../adapters/attached-cli-bridge.js";
import { hasRolloutWriter } from "../adapters/cli-writer.js";
import { belongsToThread, codexUsagePaths, isCliSession, readCodexSession } from "../adapters/codex-session.js";
import { CodexAppServerClient } from "../adapters/codex-thread-adapter.js";
import { ControllerError } from "../core/errors.js";
import { findCodexExecutable } from "../core/executables.js";
import { sameNativePath } from "../core/paths.js";
import { containsPath } from "../core/portable-resources.js";
import { serviceCodexHome } from "../usage/codex-cli-profiles.js";
import { record } from "./local.js";
const sending = new Set();
const terminal = new Set(["completed", "interrupted", "failed"]);
const busy = "This Codex thread is busy. Wait for its current turn or submission to finish.";
const permissionsChanged = "Codex could not preserve this CLI thread's original permissions. Resume it in Codex CLI.";
const desktopOwner = "Reply from Codex Desktop. The local app server cannot accept direct input for this thread.";
const unavailable = "Machiya could not verify the Codex thread with its local app server.";
const profileUnavailable = "Continue in the original Codex CLI session. Machiya could not verify a reply route for this profile.";
const profileResume = "Open this thread in its Codex CLI profile to reply.";
function nonempty(value) {
    return typeof value === "string" && value.trim() ? value : undefined;
}
function observedTarget(item, desktopChat = false) {
    const owner = item.codexOwner;
    if (owner && item.source !== "codex-cli") {
        throw new ControllerError("Open this thread in its original Codex client to reply.", "unsupported_operation");
    }
    const id = owner?.threadId ?? /^codex:([^:]+)$/.exec(item.id)?.[1];
    const desktop = desktopChat && !owner && item.source === "codex" && !!id && item.desktopThreadId === id;
    if (!id || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id) || !item.directory || !isAbsolute(item.directory) ||
        (item.parentId && !desktop) || !["codex", "codex-cli"].includes(item.source)) {
        throw new ControllerError("This observation does not identify a standalone Codex thread.", "unsupported_operation");
    }
    if (desktop && (item.voiceActive || ["quota", "waiting", "queued"].includes(item.state))) {
        throw new ControllerError("Check the pending request or live session in Codex Desktop before sending.", "unsupported_operation");
    }
    return { id, cwd: item.directory, cli: item.source === "codex-cli", owner, desktop, working: item.state === "working" };
}
function matchesOwnedRollout(owner, path) {
    if (!path || !isAbsolute(path) || !isAbsolute(owner.rolloutPath))
        return false;
    try {
        const actual = realpathSync(path);
        return containsPath(owner.home, actual) && sameNativePath(actual, realpathSync(owner.rolloutPath)) &&
            belongsToThread(actual, owner.home, owner.threadId);
    }
    catch {
        return false;
    }
}
function verifiedThread(response, target) {
    const thread = record(record(response)?.thread);
    const provider = nonempty(thread?.modelProvider);
    const source = nonempty(thread?.source);
    const originator = nonempty(thread?.originator);
    const matchingSource = target.cli ? isCliSession({ source, originator }) : source === "vscode" && originator === "Codex Desktop";
    const path = nonempty(thread?.path);
    if (!thread || thread.id !== target.id || typeof thread.cwd !== "string" || !sameNativePath(thread.cwd, target.cwd) || !provider || !matchingSource ||
        thread.parentThreadId || thread.attachedToThreadId || thread.threadSource === "subagent" || thread.ephemeral === true ||
        (target.owner && !matchesOwnedRollout(target.owner, path))) {
        throw new ControllerError("The local app server did not verify this Codex thread's identity and working directory.", "backend_unavailable");
    }
    const status = record(thread.status);
    return { id: target.id, cwd: target.cwd, provider, model: nonempty(thread.model), effort: nonempty(thread.reasoningEffort),
        path, status: nonempty(status?.type), direct: thread.canAcceptDirectInput === true,
        waiting: status?.type === "active" && (!Array.isArray(status.activeFlags) || status.activeFlags.length > 0) };
}
async function withClient(target, action, queueOnly = target.desktop && !existsSync(defaultCodexControlSocket())) {
    // Use the existing local socket explicitly so a read does not start a daemon.
    const owner = target.owner;
    const socket = owner ? realpathSync(defaultCodexControlSocket(owner.home)) : undefined;
    if (owner && socket && !containsPath(owner.home, socket)) {
        throw new ControllerError(profileUnavailable, "backend_unavailable");
    }
    const executable = queueOnly ? findCodexExecutable(undefined, true) : undefined;
    if (queueOnly && !executable)
        throw new ControllerError(unavailable, "backend_unavailable");
    const client = executable
        ? new CodexAppServerClient("stdio://", undefined, { executable, args: ["app-server", "--stdio"] }, ":memory:")
        : new CodexAppServerClient(existingCodexControlUrl(socket), undefined, undefined, owner ? ":memory:" : undefined);
    let timeout;
    try {
        const deadline = new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new ControllerError("The local Codex app server stopped responding.", "backend_unavailable")), 10_000);
        });
        const response = await Promise.race([deadline, client.initialize().then(() => client.requestConnected("thread/read", { threadId: target.id, includeTurns: false }))]);
        const raw = record(record(response)?.thread);
        // Older daemons can report their own launch directory for an unloaded
        // Desktop thread. Recheck with the installed client before any write.
        if (target.desktop && !queueOnly && raw?.id === target.id && record(raw.status)?.type === "notLoaded" &&
            typeof raw.cwd === "string" && !sameNativePath(raw.cwd, target.cwd)) {
            return withClient(target, action, true);
        }
        const thread = verifiedThread(response, target);
        if (queueOnly && thread.status !== "notLoaded")
            throw new ControllerError(unavailable, "backend_unavailable");
        return await Promise.race([deadline, action(client, thread)]);
    }
    finally {
        clearTimeout(timeout);
        client.close();
    }
}
async function readThread(client, target) {
    return verifiedThread(await client.requestConnected("thread/read", { threadId: target.id, includeTurns: false }), target);
}
export function originalPermissions(session) {
    const approvalPolicy = session.approvalPolicy;
    const policy = session.sandboxPolicy;
    if (!approvalPolicy || !["never", "on-request", "untrusted"].includes(approvalPolicy) || !policy)
        return;
    const { type, network_access, writable_roots, exclude_tmpdir_env_var, exclude_slash_tmp, ...other } = policy;
    if (Object.keys(other).length)
        return;
    let sandbox;
    switch (type) {
        case "danger-full-access":
            sandbox = { type: "dangerFullAccess" };
            break;
        case "read-only":
            sandbox = { type: "readOnly", networkAccess: network_access ?? false };
            break;
        case "workspace-write":
            sandbox = { type: "workspaceWrite", networkAccess: network_access ?? false,
                writableRoots: writable_roots ?? [], excludeTmpdirEnvVar: exclude_tmpdir_env_var ?? false,
                excludeSlashTmp: exclude_slash_tmp ?? false };
            break;
        default: return;
    }
    return { approvalPolicy, sandbox };
}
function cliResume(thread) {
    const session = readCodexSession(thread.id);
    if (!session || !isCliSession(session) || !thread.path || session.path !== thread.path || session.cwd !== thread.cwd || session.modelProvider !== thread.provider || !session.model) {
        return { ready: false, reason: "The app server and local CLI history do not identify the same session." };
    }
    if (session.status === "running")
        return { ready: false, reason: busy };
    if (!["completed", "stopped", "failed"].includes(session.status)) {
        return { ready: false, reason: "The local CLI history has no verified terminal turn." };
    }
    const paths = codexUsagePaths(thread.id, session.path);
    const queue = cliQueueState(thread.id);
    if (!paths.length || paths.some(hasRolloutWriter) || queue.pending || queue.uncertain)
        return { ready: false, reason: busy };
    if ((thread.model && thread.model !== session.model) || (thread.effort && thread.effort !== session.effort)) {
        return { ready: false, reason: "The app server and CLI history disagree on the current model settings." };
    }
    const permissions = originalPermissions(session);
    if (!permissions)
        return { ready: false, reason: permissionsChanged };
    return { ready: true, resume: { permissions, params: { threadId: thread.id, cwd: thread.cwd,
                modelProvider: thread.provider, model: session.model, excludeTurns: true,
                ...(session.effort ? { config: { model_reasoning_effort: session.effort } } : {}) } } };
}
async function access(client, target, thread) {
    // Desktop can own the live turn in another process. Its native queue is shared
    // by the home. A successful add must never be followed by a resume or start.
    if (target.desktop && !thread.waiting &&
        (thread.status === "notLoaded" || (thread.direct && (thread.status === "active" || thread.status === "idle")))) {
        if (!thread.path || !isAbsolute(thread.path) || !belongsToThread(thread.path, serviceCodexHome(), target.id)) {
            return { ready: false, reason: unavailable };
        }
        if (thread.status === "active")
            return target.working ? { ready: true, steer: true } : { ready: false, reason: busy };
        try {
            const page = record(await client.requestConnected("thread/queue/list", { threadId: target.id, limit: 1 }));
            if (Array.isArray(page?.data))
                return { ready: true, queue: { pending: page.data.length > 0 } };
        }
        catch (error) {
            // Only a missing method on an idle owner permits the legacy direct route.
            if (thread.status === "idle" && !target.working && error instanceof ControllerError &&
                record(error.details.error)?.code === -32601)
                return { ready: true };
        }
        return { ready: false, reason: desktopOwner };
    }
    if (thread.status === "active")
        return { ready: false, reason: busy };
    if (thread.status === "idle" && thread.direct)
        return { ready: true };
    // The resume checks and attached CLI queue are scoped to the service home.
    if (target.owner)
        return { ready: false, reason: profileResume };
    if (!target.cli)
        return { ready: false, reason: desktopOwner };
    if (process.platform === "win32" && thread.status === "notLoaded")
        return { ready: false, reason: "Resume this CLI thread in Codex. Machiya cannot verify exclusive access to an unloaded Windows session." };
    if (thread.status !== "notLoaded")
        return { ready: false, reason: "The Codex app server is not accepting direct input for this CLI thread." };
    const history = record(await client.requestConnected("thread/turns/list", { threadId: thread.id, limit: 1, sortDirection: "desc" }));
    const turn = Array.isArray(history?.data) ? record(history.data[0]) : undefined;
    if (turn?.status === "inProgress")
        return { ready: false, reason: busy };
    if (!terminal.has(String(turn?.status)))
        return { ready: false, reason: "The Codex app server has no verified terminal turn for this CLI thread." };
    return cliResume(thread);
}
async function modelCatalog(client, provider) {
    const models = new Map();
    const seen = new Set();
    let cursor;
    do {
        const page = record(await client.requestConnected("model/list", { modelProvider: provider, cursor }));
        if (!Array.isArray(page?.data) || (page.nextCursor != null && typeof page.nextCursor !== "string")) {
            throw new ControllerError("Codex returned an invalid model catalog.", "backend_unavailable");
        }
        for (const value of page.data) {
            const model = record(value);
            const id = nonempty(model?.model) ?? nonempty(model?.id);
            if (!id || model?.hidden === true)
                continue;
            const efforts = Array.isArray(model?.supportedReasoningEfforts) ? [...new Set(model.supportedReasoningEfforts.flatMap(value => {
                    const effort = nonempty(record(value)?.reasoningEffort);
                    return effort ? [effort] : [];
                }))] : [];
            const defaultEffort = nonempty(model?.defaultReasoningEffort);
            models.set(id, { id, label: nonempty(model?.displayName) ?? id, provider,
                ...(efforts.length ? { efforts } : {}), ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}) });
        }
        cursor = page.nextCursor ?? undefined;
        if (cursor && seen.has(cursor))
            throw new ControllerError("Codex returned a repeated model catalog cursor.", "backend_unavailable");
        if (cursor)
            seen.add(cursor);
    } while (cursor);
    return [...models.values()];
}
function selection(input, thread, models) {
    if (input.model === undefined && input.effort === undefined)
        return {};
    const model = models.find(model => model.id === (input.model ?? thread.model));
    if (!model)
        throw new ControllerError("The selected model is unavailable for this Codex thread's provider.", "validation");
    if (input.effort !== undefined && !model.efforts?.includes(input.effort)) {
        throw new ControllerError("The selected model does not support that reasoning effort.", "validation");
    }
    const effort = input.effort ?? (model.id !== thread.model && (!thread.effort || !model.efforts?.includes(thread.effort)) ? model.defaultEffort : undefined);
    return { ...(input.model !== undefined ? { model: model.id } : {}), ...(effort ? { effort } : {}) };
}
export async function codexChatOptions(item, { includeCatalog = true, desktopChat = false } = {}) {
    try {
        const target = observedTarget(item, desktopChat);
        if (sending.has(item.id))
            return { models: [], reason: busy };
        return await withClient(target, async (client, thread) => {
            const available = await access(client, target, thread);
            if (!available.ready)
                return { models: [], model: thread.model, effort: thread.effort, reason: available.reason };
            if (available.queue)
                return { models: [], queued: available.queue.pending,
                    note: available.queue.pending ? "Messages queued · Keep Codex Desktop open to process them."
                        : "Codex Desktop queue · Messages run when the thread is free and Desktop is open." };
            if (available.steer)
                return { models: [], note: "Send a message to the active Codex Desktop turn." };
            if (target.desktop)
                return { models: [], note: "Uses this thread’s Codex Desktop settings." };
            // A catalog is needed for overrides only. An unavailable catalog does not prevent use of the current model.
            const models = includeCatalog ? await modelCatalog(client, thread.provider).catch(() => []) : [];
            return { models, model: thread.model, effort: thread.effort };
        });
    }
    catch (error) {
        return { models: [], reason: error instanceof ControllerError && error.reason === "unsupported_operation"
                ? error.message : item.codexOwner ? profileUnavailable : unavailable };
    }
}
export async function sendCodexChat(item, input, { requestId, desktopChat, reply } = {}) {
    const messageId = requestId ?? randomUUID();
    if (!input.text.trim())
        throw new ControllerError("Enter a message before sending.", "validation");
    const target = observedTarget(item, desktopChat);
    if (sending.has(item.id))
        throw new ControllerError(busy, "backend_unavailable");
    sending.add(item.id);
    let dispatchAttempted = false;
    try {
        return await withClient(target, async (client, thread) => {
            let available = await access(client, target, thread);
            if (!available.ready)
                throw new ControllerError(available.reason, "backend_unavailable");
            const hasOverrides = input.model !== undefined || input.effort !== undefined;
            if (target.desktop && hasOverrides)
                throw new ControllerError("Keep the original Desktop settings for this message.", "validation");
            const models = hasOverrides ? await modelCatalog(client, thread.provider) : [];
            if (hasOverrides) {
                // Refresh after the catalog RPC so a stale picker cannot start a second turn.
                const current = await readThread(client, target);
                if (current.provider !== thread.provider)
                    throw new ControllerError("The Codex thread's provider changed. Refresh its options before sending.", "backend_unavailable");
                thread = current;
                available = await access(client, target, thread);
                if (!available.ready)
                    throw new ControllerError(available.reason, "backend_unavailable");
            }
            if (available.queue || available.steer) {
                let expectedTurnId;
                if (available.steer) {
                    const history = record(await client.requestConnected("thread/turns/list", { threadId: target.id, limit: 1, sortDirection: "desc" }));
                    const turn = Array.isArray(history?.data) ? record(history.data[0]) : undefined;
                    expectedTurnId = nonempty(turn?.id);
                    if (!expectedTurnId || turn?.status !== "inProgress" || item.workRevision !== expectedTurnId + ":inProgress") {
                        throw new ControllerError(busy, "backend_unavailable");
                    }
                }
                const text = reply?.(messageId, expectedTurnId) ?? input.text;
                const params = { threadId: target.id, clientUserMessageId: messageId, input: [{ type: "text", text, text_elements: [] }] };
                if (available.steer) {
                    dispatchAttempted = true;
                    const result = record(await client.requestConnected("turn/steer", { ...params, expectedTurnId }));
                    if (result?.turnId !== expectedTurnId)
                        throw new Error("Missing Codex turn receipt.");
                    return { id: item.id, messageId, turnId: expectedTurnId };
                }
                dispatchAttempted = true;
                const result = record(await client.requestConnected("thread/queue/add", params));
                const receipt = record(result?.queuedSubmission);
                if (!nonempty(receipt?.id) || receipt?.clientUserMessageId !== messageId || !isDeepStrictEqual(receipt.input, params.input)) {
                    throw new Error("Missing Codex queue receipt.");
                }
                return { id: item.id, queued: true, messageId };
            }
            if (reply)
                throw new ControllerError("The question is no longer on an active Desktop turn. Refresh the inbox.", "conflict");
            const overrides = selection(input, thread, models);
            if (available.resume) {
                const response = record(await client.requestConnected("thread/resume", available.resume.params));
                try {
                    const resumed = verifiedThread(response, target);
                    if (resumed.status !== "idle" || !resumed.direct || resumed.provider !== thread.provider)
                        throw new ControllerError(busy, "backend_unavailable");
                    const { approvalPolicy, sandbox } = available.resume.permissions;
                    if (response?.approvalPolicy !== approvalPolicy || !isDeepStrictEqual(response.sandbox, sandbox)) {
                        throw new ControllerError(permissionsChanged, "backend_unavailable");
                    }
                }
                catch (error) {
                    await client.requestConnected("thread/unsubscribe", { threadId: target.id }).catch(() => undefined);
                    throw error;
                }
            }
            dispatchAttempted = true;
            const result = record(await client.requestConnected("turn/start", { threadId: target.id, clientUserMessageId: messageId,
                input: [{ type: "text", text: input.text, text_elements: [] }], ...overrides }));
            const turnId = nonempty(record(result?.turn)?.id);
            if (!turnId)
                throw new Error("Missing Codex turn receipt.");
            return { id: item.id, ...(requestId ? { turnId, messageId } : {}) };
        });
    }
    catch (error) {
        if (dispatchAttempted)
            throw new ControllerError("Codex did not confirm delivery. Check the thread before resending.", "backend_unavailable");
        if (target.owner)
            throw new ControllerError(profileUnavailable, "backend_unavailable");
        throw error;
    }
    finally {
        sending.delete(item.id);
    }
}
