import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { defaultCodexControlSocket, existingCodexControlUrl } from "../adapters/codex-socket.js";
import { isDeepStrictEqual } from "node:util";
import { cliQueueState } from "../adapters/attached-cli-bridge.js";
import { hasRolloutWriter } from "../adapters/cli-writer.js";
import { belongsToThread, codexUsagePaths, isCliSession, readCodexSession } from "../adapters/codex-session.js";
import { CodexAppServerClient } from "../adapters/codex-thread-adapter.js";
import { ControllerError } from "../core/errors.js";
import { sameNativePath } from "../core/paths.js";
import { containsPath } from "../core/portable-resources.js";
import { record, type Observation } from "./local.js";

interface ChatModel {
  id: string;
  label: string;
  provider: string;
  efforts?: string[];
  defaultEffort?: string;
}

interface ChatOptions {
  models: ChatModel[];
  model?: string;
  effort?: string;
  reason?: string;
}

interface ChatInput { text: string; model?: string; effort?: string }
type CodexOwner = NonNullable<Observation["codexOwner"]>;
type Target = { id: string; cwd: string; cli: boolean; owner?: CodexOwner };
type Thread = { id: string; cwd: string; provider: string; model?: string; effort?: string; path?: string; status?: string; direct: boolean };
type SessionPermissions = { approvalPolicy: string; sandbox: Record<string, unknown> };
type Resume = { params: Record<string, unknown>; permissions: SessionPermissions };
type ReplyAccess = { ready: true; resume?: Resume } | { ready: false; reason: string };

const sending = new Set<string>();
const terminal = new Set(["completed", "interrupted", "failed"]);
const busy = "This Codex thread is busy. Wait for its current turn or submission to finish.";
const permissionsChanged = "Codex could not preserve this CLI thread's original permissions. Resume it in Codex CLI.";
const desktopOwner = "Reply from Codex Desktop. The local app server cannot accept direct input for this thread.";
const unavailable = "Machiya could not verify the Codex thread with its local app server.";
const profileUnavailable = "Continue in the original Codex CLI session. Machiya could not verify a reply route for this profile.";
const profileResume = "Open this thread in its Codex CLI profile to reply.";

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function observedTarget(item: Observation): Target {
  const owner = item.codexOwner;
  if (owner && item.source !== "codex-cli") {
    throw new ControllerError("Open this thread in its original Codex client to reply.", "unsupported_operation");
  }
  const id = owner?.threadId ?? /^codex:([^:]+)$/.exec(item.id)?.[1];
  if (!id || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id) || !item.directory || !isAbsolute(item.directory) ||
      item.parentId || !["codex", "codex-cli"].includes(item.source)) {
    throw new ControllerError("This observation does not identify a standalone Codex thread.", "unsupported_operation");
  }
  return { id, cwd: item.directory, cli: item.source === "codex-cli", owner };
}

function matchesOwnedRollout(owner: CodexOwner, path?: string) {
  if (!path || !isAbsolute(path) || !isAbsolute(owner.rolloutPath)) return false;
  try {
    const actual = realpathSync(path);
    return containsPath(owner.home, actual) && sameNativePath(actual, realpathSync(owner.rolloutPath)) &&
      belongsToThread(actual, owner.home, owner.threadId);
  } catch { return false; }
}

function verifiedThread(response: unknown, target: Target): Thread {
  const thread = record(record(response)?.thread);
  const provider = nonempty(thread?.modelProvider);
  const source = nonempty(thread?.source);
  const originator = nonempty(thread?.originator);
  const matchingSource = target.cli ? isCliSession({ source, originator }) : /desktop/i.test(originator ?? "") && Boolean(source);
  const path = nonempty(thread?.path);
  if (!thread || thread.id !== target.id || typeof thread.cwd !== "string" || !sameNativePath(thread.cwd, target.cwd) || !provider || !matchingSource ||
      thread.parentThreadId || thread.attachedToThreadId || thread.threadSource === "subagent" || thread.ephemeral === true ||
      (target.owner && !matchesOwnedRollout(target.owner, path))) {
    throw new ControllerError("The local app server did not verify this Codex thread's identity and working directory.", "backend_unavailable");
  }
  return { id: target.id, cwd: target.cwd, provider, model: nonempty(thread.model), effort: nonempty(thread.reasoningEffort),
    path, status: nonempty(record(thread.status)?.type), direct: thread.canAcceptDirectInput === true };
}

async function withClient<T>(target: Target, action: (client: CodexAppServerClient) => Promise<T>): Promise<T> {
  // Use the existing local socket explicitly so a read does not start a daemon.
  const owner = target.owner;
  const socket = owner ? realpathSync(defaultCodexControlSocket(owner.home)) : undefined;
  if (owner && socket && !containsPath(owner.home, socket)) {
    throw new ControllerError(profileUnavailable, "backend_unavailable");
  }
  const client = new CodexAppServerClient(existingCodexControlUrl(socket), undefined, undefined, owner ? ":memory:" : undefined);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      client.initialize().then(() => action(client)),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new ControllerError("The local Codex app server stopped responding.", "backend_unavailable")), 10_000);
      })
    ]);
  } finally {
    clearTimeout(timeout);
    client.close();
  }
}

async function readThread(client: CodexAppServerClient, target: Target): Promise<Thread> {
  return verifiedThread(await client.requestConnected("thread/read", { threadId: target.id, includeTurns: false }), target);
}

export function originalPermissions(session: NonNullable<ReturnType<typeof readCodexSession>>): SessionPermissions | undefined {
  const approvalPolicy = session.approvalPolicy;
  const policy = session.sandboxPolicy;
  if (!approvalPolicy || !["never", "on-request", "untrusted"].includes(approvalPolicy) || !policy) return;
  const { type, network_access, writable_roots, exclude_tmpdir_env_var, exclude_slash_tmp, ...other } = policy;
  if (Object.keys(other).length) return;
  let sandbox: Record<string, unknown>;
  switch (type) {
    case "danger-full-access": sandbox = { type: "dangerFullAccess" }; break;
    case "read-only": sandbox = { type: "readOnly", networkAccess: network_access ?? false }; break;
    case "workspace-write": sandbox = { type: "workspaceWrite", networkAccess: network_access ?? false,
      writableRoots: writable_roots ?? [], excludeTmpdirEnvVar: exclude_tmpdir_env_var ?? false,
      excludeSlashTmp: exclude_slash_tmp ?? false }; break;
    default: return;
  }
  return { approvalPolicy, sandbox };
}

function cliResume(thread: Thread): ReplyAccess {
  const session = readCodexSession(thread.id);
  if (!session || !isCliSession(session) || !thread.path || session.path !== thread.path || session.cwd !== thread.cwd || session.modelProvider !== thread.provider || !session.model) {
    return { ready: false, reason: "The app server and local CLI history do not identify the same session." };
  }
  if (session.status === "running") return { ready: false, reason: busy };
  if (!["completed", "stopped", "failed"].includes(session.status)) {
    return { ready: false, reason: "The local CLI history has no verified terminal turn." };
  }
  const paths = codexUsagePaths(thread.id, session.path);
  const queue = cliQueueState(thread.id);
  if (!paths.length || paths.some(hasRolloutWriter) || queue.pending || queue.uncertain) return { ready: false, reason: busy };
  if ((thread.model && thread.model !== session.model) || (thread.effort && thread.effort !== session.effort)) {
    return { ready: false, reason: "The app server and CLI history disagree on the current model settings." };
  }
  const permissions = originalPermissions(session);
  if (!permissions) return { ready: false, reason: permissionsChanged };
  return { ready: true, resume: { permissions, params: { threadId: thread.id, cwd: thread.cwd,
    modelProvider: thread.provider, model: session.model, excludeTurns: true,
    ...(session.effort ? { config: { model_reasoning_effort: session.effort } } : {}) } } };
}

async function access(client: CodexAppServerClient, target: Target, thread: Thread): Promise<ReplyAccess> {
  if (thread.status === "active") return { ready: false, reason: busy };
  if (thread.status === "idle" && thread.direct) return { ready: true };
  // The resume checks and attached CLI queue are scoped to the service home.
  if (target.owner) return { ready: false, reason: profileResume };
  if (!target.cli) return { ready: false, reason: desktopOwner };
  if (process.platform === "win32" && thread.status === "notLoaded") return { ready: false, reason: "Resume this CLI thread in Codex. Machiya cannot verify exclusive access to an unloaded Windows session." };
  if (thread.status !== "notLoaded") return { ready: false, reason: "The Codex app server is not accepting direct input for this CLI thread." };
  const history = record(await client.requestConnected("thread/turns/list", { threadId: thread.id, limit: 1, sortDirection: "desc" }));
  const turn = Array.isArray(history?.data) ? record(history.data[0]) : undefined;
  if (turn?.status === "inProgress") return { ready: false, reason: busy };
  if (!terminal.has(String(turn?.status))) return { ready: false, reason: "The Codex app server has no verified terminal turn for this CLI thread." };
  return cliResume(thread);
}

async function modelCatalog(client: CodexAppServerClient, provider: string): Promise<ChatModel[]> {
  const models = new Map<string, ChatModel>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = record(await client.requestConnected("model/list", { modelProvider: provider, cursor }));
    if (!Array.isArray(page?.data) || (page.nextCursor != null && typeof page.nextCursor !== "string")) {
      throw new ControllerError("Codex returned an invalid model catalog.", "backend_unavailable");
    }
    for (const value of page.data) {
      const model = record(value);
      const id = nonempty(model?.model) ?? nonempty(model?.id);
      if (!id || model?.hidden === true) continue;
      const efforts = Array.isArray(model?.supportedReasoningEfforts) ? [...new Set(model.supportedReasoningEfforts.flatMap(value => {
        const effort = nonempty(record(value)?.reasoningEffort);
        return effort ? [effort] : [];
      }))] : [];
      const defaultEffort = nonempty(model?.defaultReasoningEffort);
      models.set(id, { id, label: nonempty(model?.displayName) ?? id, provider,
        ...(efforts.length ? { efforts } : {}), ...(defaultEffort && efforts.includes(defaultEffort) ? { defaultEffort } : {}) });
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor && seen.has(cursor)) throw new ControllerError("Codex returned a repeated model catalog cursor.", "backend_unavailable");
    if (cursor) seen.add(cursor);
  } while (cursor);
  return [...models.values()];
}

function selection(input: ChatInput, thread: Thread, models: ChatModel[]) {
  if (input.model === undefined && input.effort === undefined) return {};
  const model = models.find(model => model.id === (input.model ?? thread.model));
  if (!model) throw new ControllerError("The selected model is unavailable for this Codex thread's provider.", "validation");
  if (input.effort !== undefined && !model.efforts?.includes(input.effort)) {
    throw new ControllerError("The selected model does not support that reasoning effort.", "validation");
  }
  const effort = input.effort ?? (model.id !== thread.model && (!thread.effort || !model.efforts?.includes(thread.effort)) ? model.defaultEffort : undefined);
  return { ...(input.model !== undefined ? { model: model.id } : {}), ...(effort ? { effort } : {}) };
}

export async function codexChatOptions(item: Observation): Promise<ChatOptions> {
  try {
    const target = observedTarget(item);
    if (sending.has(item.id)) return { models: [], reason: busy };
    return await withClient(target, async client => {
      const thread = await readThread(client, target);
      const available = await access(client, target, thread);
      if (!available.ready) return { models: [], model: thread.model, effort: thread.effort, reason: available.reason };
      // A catalog is needed for overrides only. An unavailable catalog does not prevent use of the current model.
      const models = await modelCatalog(client, thread.provider).catch(() => []);
      return { models, model: thread.model, effort: thread.effort };
    });
  } catch (error) {
    return { models: [], reason: error instanceof ControllerError && error.reason === "unsupported_operation"
      ? error.message : item.codexOwner ? profileUnavailable : unavailable };
  }
}

export async function sendCodexChat(item: Observation, input: ChatInput): Promise<void> {
  if (!input.text.trim()) throw new ControllerError("Enter a message before sending.", "validation");
  const target = observedTarget(item);
  if (sending.has(item.id)) throw new ControllerError(busy, "backend_unavailable");
  sending.add(item.id);
  let dispatchAttempted = false;
  try {
    await withClient(target, async client => {
      let thread = await readThread(client, target);
      let available = await access(client, target, thread);
      if (!available.ready) throw new ControllerError(available.reason, "backend_unavailable");
      const hasOverrides = input.model !== undefined || input.effort !== undefined;
      const models = hasOverrides ? await modelCatalog(client, thread.provider) : [];
      if (hasOverrides) {
        // Refresh after the catalog RPC so a stale picker cannot start a second turn.
        const current = await readThread(client, target);
        if (current.provider !== thread.provider) throw new ControllerError("The Codex thread's provider changed. Refresh its options before sending.", "backend_unavailable");
        thread = current;
        available = await access(client, target, thread);
        if (!available.ready) throw new ControllerError(available.reason, "backend_unavailable");
      }
      const overrides = selection(input, thread, models);
      if (available.resume) {
        const response = record(await client.requestConnected("thread/resume", available.resume.params));
        try {
          const resumed = verifiedThread(response, target);
          if (resumed.status !== "idle" || !resumed.direct || resumed.provider !== thread.provider) throw new ControllerError(busy, "backend_unavailable");
          const { approvalPolicy, sandbox } = available.resume.permissions;
          if (response?.approvalPolicy !== approvalPolicy || !isDeepStrictEqual(response.sandbox, sandbox)) {
            throw new ControllerError(permissionsChanged, "backend_unavailable");
          }
        } catch (error) {
          await client.requestConnected("thread/unsubscribe", { threadId: target.id }).catch(() => undefined);
          throw error;
        }
      }
      dispatchAttempted = true;
      const result = record(await client.requestConnected("turn/start", { threadId: target.id, clientUserMessageId: randomUUID(),
        input: [{ type: "text", text: input.text, text_elements: [] }], ...overrides }));
      if (!nonempty(record(result?.turn)?.id)) throw new Error("Missing Codex turn receipt.");
    });
  } catch (error) {
    if (dispatchAttempted) throw new ControllerError("Codex did not confirm delivery. Check the thread before resending.", "backend_unavailable");
    if (target.owner) throw new ControllerError(profileUnavailable, "backend_unavailable");
    throw error;
  } finally {
    sending.delete(item.id);
  }
}
