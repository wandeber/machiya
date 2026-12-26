import { cliEnvironment } from "../usage/codex-cli-profiles.js";
import type { CodexAccountBinding } from "./codex-account.js";
import { requireCodexExecutable } from "../core/executables.js";
import { executionHarness } from "../core/harnesses.js";
import Database from "../storage/database.js";
import { workerError } from "../core/errors.js";
import { CodexAppServerClient } from "./codex-thread-adapter.js";
import { attachApprovalBroker } from "./codex-approval-broker.js";
import { AgentAccessStore, accessTurnOverrides, type AccessPolicy } from "../core/agent-access.js";
import { readInteractiveProfile, interactiveProfileOverrides } from "./codex-interactive-profile.js";
import { resolve } from "node:path";
import { installationPath } from "../core/machiya-identity.js";
import {
  loadAgentDefinitionInventory,
  refreshCompiledAgentConfiguration,
  type CompiledAgentConfiguration
} from "../core/agent-definition-inventory.js";
import {
  configuredCapabilityContext,
  readConfiguredAgentExecutionSnapshot,
  verifyConfiguredAgentThread
} from "../core/configured-agent-runtime.js";

export interface InteractiveCliJob {
  codex_account?: CodexAccountBinding;
  executable: string;
  cwd: string;
  prompt: string;
  profile_path?: string;
  profile_hash?: string;
  model?: string;
  model_provider?: string;
  model_provider_override?: string;
  reasoning_effort?: string;
  sandbox: "read_only" | "workspace";
  approval_policy?: "on-request";
  agent_id: string;
  db_path: string;
  attachments?: string[];
  snapshot_path?: string;
  snapshot_hash?: string;
  flow_instance_id?: string;
  flow_writable_root?: string;
}
export interface InteractiveTurnControl {
  session?: string;
  event(event: Record<string, unknown>): void;
  thread(id: string): void;
  turn(id: string): void;
  heartbeat(): void;
  stop(): "interrupt" | "graceful" | "kill" | undefined;
  /** Recheck cancellation and send the already-connected request under the dispatch lock. */
  dispatch<T>(send: () => Promise<T>, turn?: { pid?: number; policy: ReturnType<typeof accessTurnOverrides> }): Promise<T>;
}

const record = (value: unknown): Record<string, any> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};

/** The detached CLI supervisor owns this RPC connection for the whole turn. */
export async function runInteractiveCliTurn(job: InteractiveCliJob, control: InteractiveTurnControl): Promise<{ thread_id?: string; status: "completed" | "failed" | "waiting_for_input"; error?: ReturnType<typeof workerError> }> {
  // Keep the queued job immutable; the runtime opens its physical database
  // and supplies the physical flow grant to the resumed app-server turn.
  const dbPath = installationPath(job.db_path);
  const hasSnapshot = Boolean(job.snapshot_path || job.snapshot_hash);
  if (hasSnapshot && (!job.snapshot_path || !job.snapshot_hash)) {
    throw new Error("Configured-agent snapshot binding is incomplete.");
  }
  let configured: CompiledAgentConfiguration | undefined;
  let capabilityContext: string | undefined;
  if (job.snapshot_path && job.snapshot_hash) {
    const snapshot = readConfiguredAgentExecutionSnapshot(job.snapshot_path, job.snapshot_hash, job.agent_id);
    if (
      executionHarness(snapshot) !== "codex" ||
      snapshot.executable !== job.executable ||
      resolve(snapshot.repo_dir) !== resolve(job.cwd) ||
      snapshot.model !== job.model ||
      snapshot.model_provider !== job.model_provider ||
      snapshot.reasoning_effort !== job.reasoning_effort ||
      job.profile_path
    ) {
      throw new Error("Configured-agent execution no longer matches its immutable snapshot.");
    }
    const inventory = await loadAgentDefinitionInventory(job.cwd, true, snapshot.executable);
    configured = refreshCompiledAgentConfiguration(snapshot, inventory);
  }
  const client = new CodexAppServerClient("stdio://", undefined, {
    executable: process.platform === "win32" && !configured
      ? requireCodexExecutable(job.executable === "codex" ? undefined : job.executable) : job.executable,
    args: [
      "app-server", "--listen", "stdio://",
      ...(configured?.app_server_overrides ?? []).flatMap((entry) => ["-c", entry])
    ],
    cwd: job.cwd, env: cliEnvironment(job.codex_account?.home),
    detached: true
  }, dbPath);
  const db = new Database(dbPath);
  db.pragma("busy_timeout = 5000");
  const access = new AgentAccessStore(db);
  let threadId = control.session, turnId: string | undefined;
  let creatingThread = false;
  let expectedPolicy: ReturnType<typeof accessTurnOverrides>;
  let requestRevision = 0;
  let requestedPolicy: ReturnType<typeof accessTurnOverrides> | undefined;
  let interrupted = false;
  let closing = false;
  let turnFinished = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let settle!: (result: { thread_id?: string; status: "completed" | "failed" | "waiting_for_input" }) => void;
  const done = new Promise<{ thread_id?: string; status: "completed" | "failed" | "waiting_for_input" }>(resolve => { settle = resolve; });
  const items = new Map<string, Record<string, any>>();
  const early: Array<{ method: string; params?: unknown }> = [];
  const finish = (status: "completed" | "failed" | "waiting_for_input") => {
    if (turnFinished) return;
    turnFinished = true;
    settle({ thread_id: threadId, status });
  };
  const confirmAccess = (response: Record<string, any>) => {
    if (!threadId) return;
    access.confirmAgentAccess(job.agent_id, requestRevision, { approval_policy: response.approvalPolicy,
      sandbox_policy: response.sandboxPolicy ?? response.sandbox, thread_id: threadId }, {
        ...(requestedPolicy ?? expectedPolicy), ...(response.cwd === job.cwd ? { implicitCwd: job.cwd } : {})
      });
  };
  const notification = (message: { method: string; params?: unknown }) => {
    if (message.method === "account/rateLimits/updated" || message.method === "account/updated") {
      // Only a wake-up signal. The watcher will verify owner and capacity again.
      try { db.prepare("delete from codex_quota_watch where id=2").run(); } catch { /* Older controller. */ }
      return;
    }
    const p = record(message.params);
    if (!threadId || p.threadId !== threadId) return;
    if (message.method === "thread/settings/updated") { confirmAccess(record(p.threadSettings)); return; }
    if (!turnId) { early.push(message); return; }
    if (p.turnId && p.turnId !== turnId) return;
    if (message.method === "item/started" || message.method === "item/completed") {
      const item = record(p.item);
      if (typeof item.id !== "string") return;
      items.set(item.id, item);
      control.event({ type: message.method === "item/started" ? "item.started" : "item.completed", item: cliItem(item), turn_id: turnId });
    } else if (message.method === "item/agentMessage/delta" && typeof p.itemId === "string" && typeof p.delta === "string") {
      const item = { ...items.get(p.itemId), id: p.itemId, type: "agentMessage", text: `${items.get(p.itemId)?.text ?? ""}${p.delta}`, status: "inProgress" };
      items.set(p.itemId, item);
      control.event({ type: "item.updated", item: cliItem(item), turn_id: turnId });
    } else if (message.method === "turn/completed") {
      const turn = record(p.turn);
      if (turn.id !== turnId) return;
      if (turn.status === "completed") { control.event({ type: "turn.completed", turn_id: turnId }); finish("completed"); }
      else if (turn.status === "interrupted") finish("waiting_for_input");
      else { control.event({ type: "turn.failed", error: turn.error, turn_id: turnId }); finish("failed"); }
    }
  };
  const removeNotification = client.onNotification(notification);
  const removeClose = client.onClose(() => { if (!closing) finish("failed"); });
  const removeElicitation = client.onServerRequest(request => {
    const params = record(request.params);
    if (!configured || request.method !== "mcpServer/elicitation/request" || params.mode !== "url") return;
    const owned = threadId ? params.threadId === threadId : creatingThread &&
      typeof params.threadId === "string" && configured.mcp_servers.some(server => server.enabled && server.name === params.serverName);
    if (!owned) return;
    // URL interactions can include OAuth. Never open them automatically or
    // leave an unsupported request hanging; the model receives cancellation
    // and can ask through the required Agent Control question channel.
    // During thread/start this dedicated process owns exactly one new thread;
    // cancellation must not depend on the response it may itself be blocking.
    client.respond(request.id, { action: "cancel", content: null, _meta: null });
  });
  try {
    await startup(client.initialize());
    const profile = configured ? {} : readInteractiveProfile(job.profile_path, job.profile_hash);
    const loaded = Object.keys(profile).length ? await startup(client.request("config/read", { cwd: job.cwd, includeLayers: true })) : {};
    const config = interactiveProfileOverrides(profile, loaded);
    if (!configured && job.model_provider_override) config.model_provider = job.model_provider_override;
    if (!configured && job.reasoning_effort) config.model_reasoning_effort = job.reasoning_effort;
    const requested = access.getAgentAccess(job.agent_id);
    requestRevision = requested.revision;
    // Flow phases own their sandbox boundary. A previous user access choice
    // cannot widen a later review turn or enable approval-based escalation.
    const phasePolicy: AccessPolicy = { sandbox: job.sandbox,
      approval_policy: job.sandbox === "read_only" ? "never" : job.approval_policy ?? "never" };
    const policy: AccessPolicy = job.flow_instance_id ? phasePolicy
      : requested.requested ?? { sandbox: job.sandbox, approval_policy: job.approval_policy ?? "never" };
    expectedPolicy = accessTurnOverrides(policy, job.cwd, job.flow_instance_id && job.flow_writable_root ? installationPath(job.flow_writable_root) : undefined);
    if (job.flow_instance_id && requested.requested) requestedPolicy = accessTurnOverrides(requested.requested, job.cwd);
    const params = { ...(control.session ? { threadId: control.session } : {}), cwd: job.cwd, config,
      ...(job.model ? { model: job.model } : {}), approvalPolicy: expectedPolicy.approvalPolicy,
      ...(!control.session && configured ? { developerInstructions: configured.developer_instructions } : {}),
      approvalsReviewer: "user", sandbox: policy.sandbox === "read_only" ? "read-only" : policy.sandbox === "full_access" ? "danger-full-access" : "workspace-write" };
    creatingThread = !control.session;
    const response = record(await startup(control.dispatch(() => client.requestConnected(control.session ? "thread/resume" : "thread/start", params))));
    creatingThread = false;
    const actualId = record(response.thread).id;
    if (typeof actualId !== "string" || (control.session && actualId !== control.session)) throw new Error("Codex interactive continuation returned a different session.");
    threadId = actualId;
    const expectedModel = job.model ?? config.model;
    const expectedProvider = config.model_provider ?? job.model_provider;
    if (expectedModel && response.model !== expectedModel) throw new Error("Codex did not retain the selected model; no prompt was sent.");
    if (expectedProvider && response.modelProvider !== expectedProvider) throw new Error("Codex did not retain the selected model provider; no prompt was sent.");
    if (configured) {
      const inventory = await loadAgentDefinitionInventory(job.cwd, false, configured.executable);
      const readiness = await verifyConfiguredAgentThread(client, configured, inventory, response, actualId, job.cwd);
      capabilityContext = configuredCapabilityContext(readiness);
    }
    if (job.flow_instance_id) {
      if (policy.sandbox === "workspace") {
        // Keep the runtime's network/tmp restrictions, but replace writable
        // roots with those of this phase instead of inheriting earlier roots.
        const sandbox = record(response.sandbox);
        expectedPolicy.sandboxPolicy = { ...expectedPolicy.sandboxPolicy,
          networkAccess: sandbox.type === "workspaceWrite" && sandbox.networkAccess === true,
          ...(sandbox.type === "workspaceWrite" && typeof sandbox.excludeTmpdirEnvVar === "boolean"
            ? { excludeTmpdirEnvVar: sandbox.excludeTmpdirEnvVar } : {}),
          ...(sandbox.type === "workspaceWrite" && typeof sandbox.excludeSlashTmp === "boolean"
            ? { excludeSlashTmp: sandbox.excludeSlashTmp } : {}) };
      }
    } else if (!requested.requested) {
      if (typeof record(response.sandbox).type !== "string") throw new Error("Codex did not confirm the existing sandbox; no prompt was sent.");
      // Transport selection must retain profile/base network and filesystem
      // restrictions. Only an explicit per-agent access choice selects a preset.
      expectedPolicy = { approvalPolicy: policy.approval_policy, sandboxPolicy: response.sandbox };
    }
    control.thread(actualId);
    control.event({ type: "thread.started", thread_id: actualId });
    confirmAccess(response);
    const beforeTurn = control.stop();
    if (beforeTurn) return { thread_id: actualId, status: beforeTurn === "interrupt" ? "waiting_for_input" : "failed" };
    attachApprovalBroker(client, { agent_id: job.agent_id, thread_id: actualId, db_path: dbPath, closeOnTurnCompleted: false });
    const started = record(await startup(control.dispatch(() => client.requestConnected("turn/start", { threadId: actualId,
      input: [
        { type: "text", text: job.prompt },
        ...(capabilityContext ? [{ type: "text", text: capabilityContext }] : []),
        ...(job.attachments ?? []).map((path) => ({ type: "localImage", path }))
      ], ...expectedPolicy,
      ...(job.reasoning_effort ? { effort: job.reasoning_effort } : {}) }), { pid: client.stdioPid, policy: expectedPolicy })));
    turnId = record(started.turn).id;
    if (typeof turnId !== "string") throw new Error("Codex did not confirm the interactive turn identity.");
    control.turn(turnId);
    control.event({ type: "turn.started", turn_id: turnId });
    for (const message of early.splice(0)) notification(message);
    client.bindApprovalTurn?.(turnId);
    if (record(started.turn).status === "completed") finish("completed");
    // Loaded-thread resume is a readback here, never our policy mutation. The
    // accepted turn/start and settings notification own application of changes.
    try {
      const effective = record(await startup(client.request("thread/resume", { threadId })));
      if (record(effective.thread).id === threadId) confirmAccess(effective);
    } catch { /* Keep an unconfirmed access revision pending without inventing an applied policy. */ }
    let checking = false;
    timer = setInterval(() => {
      if (checking || turnFinished) return;
      checking = true;
      try {
        control.heartbeat();
        const mode = control.stop();
        if (mode === "kill") { closing = true; client.close(true); finish("failed"); }
        else if (mode && !interrupted) {
          interrupted = true;
          void client.request("turn/interrupt", { threadId, turnId }).catch(() => finish("failed"));
        }
      } catch { finish("failed"); }
      finally { checking = false; }
    }, 100);
    return await done;
  } catch (error) {
    const diagnostic = workerError(error);
    control.event({ type: "error", ...diagnostic });
    return { thread_id: threadId, status: "failed", error: diagnostic };
  } finally {
    closing = true;
    if (timer) clearInterval(timer);
    removeNotification(); removeClose(); removeElicitation();
    try { await client.closeAndWait(); } finally { db.close(); }
  }
}

function cliItem(item: Record<string, any>): Record<string, any> {
  const types: Record<string, string> = { agentMessage: "agent_message", commandExecution: "command_execution", mcpToolCall: "mcp_tool_call", webSearch: "web_search", fileChange: "file_change", collabAgentToolCall: "collab_tool_call" };
  return { ...item, type: types[item.type] ?? item.type, ...(item.aggregatedOutput !== undefined ? { aggregated_output: item.aggregatedOutput } : {}), ...(item.exitCode !== undefined ? { exit_code: item.exitCode } : {}) };
}

async function startup<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Codex interactive setup did not respond; the same execution is retained.")), 15000); })]); }
  finally { if (timer) clearTimeout(timer); }
}
