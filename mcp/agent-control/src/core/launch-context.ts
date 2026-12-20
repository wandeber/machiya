import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { AgentRecord, RunObserverResult } from "./types.js";
import type { AgentController } from "./controller.js";
import type { RequesterInput } from "./run-observation.js";
import { ControllerError } from "./errors.js";
import { verifyAdminKey } from "./identity.js";
import { currentCodexThreadId } from "./caller-context.js";
import { agentConversationThreadId } from "./agent-conversation-identity.js";
import { readCodexSession } from "../adapters/codex-session.js";

/** Shared MCP servers can be running in an unrelated repository. Only the
 * authenticated launcher, the run, or an explicit project supplies a cwd. */
export function launchDirectory(controller: AgentController, input: { repo_dir?: unknown; run_id?: unknown; agent_token?: unknown }) {
  const agentToken = typeof input.agent_token === "string" ? input.agent_token : undefined;
  const run = typeof input.run_id === "string" ? controller.getRun(input.run_id, { agentToken }) : undefined;
  const thread = currentCodexThreadId();
  const directory = input.repo_dir ?? run?.repo_dir ?? (agentToken ? controller.requireAgentToken(agentToken).repo_dir :
    thread ? readCodexSession(thread)?.cwd : undefined);
  if (typeof directory !== "string" || !isAbsolute(directory) || !statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    throw new ControllerError("Supply the existing absolute repo_dir of the task project or worktree.", "validation");
  }
  if (run?.repo_dir && realpathSync(run.repo_dir) !== realpathSync(directory)) {
    throw new ControllerError("The launch directory must match the existing run. Start a new run for another worktree.", "validation");
  }
  return realpathSync(directory);
}

/** Bootstrap local launches without exposing a coordinator token in task text. */
export function prepareLaunchOwner(controller: AgentController, input: RequesterInput & {
  title: string; repoDir?: string; runId?: string; agentToken?: string; adminKey?: string;
}) {
  if (input.agentToken) {
    const agent = controller.requireAgentToken(input.agentToken);
    return { agent, runId: input.runId ?? agent.run_id, agentToken: input.agentToken };
  }
  if (!verifyAdminKey(input.adminKey)) throw new ControllerError("Local launch requires Agent Control authorization.", "auth_required");
  const threadId = currentCodexThreadId();
  if (threadId) {
    // App-server workers do not inherit a per-worker MCP token. Recover their
    // existing participant locally, keeping its role and original run requester.
    const matchesThread = (agent: AgentRecord) => agentConversationThreadId(agent) === threadId;
    // Identify managed workers globally before applying a requested run filter.
    // A nested CLI worker cannot become a new operator by omitting its token.
    const workers = controller.listAgents().filter(agent => !agent.unregistered_at && matchesThread(agent) && ((agent.backend === "codex-cli" || agent.backend === "pi-rpc") || agent.work_generation > 0 || !["observer", "orchestrator"].includes(agent.role ?? "")));
    const candidates = workers.length ? workers : controller.listAgents().filter(agent => !agent.unregistered_at && matchesThread(agent) && agent.role !== "observer" &&
      (input.runId ? agent.run_id === input.runId : agent.role !== "orchestrator"));
    if (candidates.length > 1) throw new ControllerError("Current Codex thread belongs to multiple runs; supply run_id.", "auth_required");
    const agent = candidates[0];
    if (agent) return { agent, runId: input.runId ?? agent.run_id, agentToken: controller.issueAgentToken(agent.agent_id) };
  }
  // A requester id identifies the conversation, not the executing host. A
  // headless coordinator must never acquire that conversation's native authority.
  const login = controller.orchestratorLogin({ adminKey: input.adminKey!, title: `${input.title} coordinator`,
    runTitle: input.title, runId: input.runId, repoDir: input.repoDir, backend: threadId ? "codex-thread" : "manual", objective: input.title,
    model: threadId ? readCodexSession(threadId)?.model ?? undefined : undefined,
    backendHandle: threadId ? { thread_id: threadId, agent_control_role: "orchestrator", cwd: input.repoDir } : undefined });
  // Only the privileged bootstrap establishes operator authority. Routine
  // observation maintenance deliberately cannot synthesize this grant.
  const requester = input.requesterThreadId ?? controller.originalRequesterThread(login.run.run_id) ?? threadId;
  if (requester) controller.observeRun({ runId: login.run.run_id, threadId: requester, adminKey: input.adminKey });
  return { agent: login.agent, runId: login.run.run_id, agentToken: login.agent_token };
}

/** A separate executing conversation needs its own cursor and action visibility. */
export function observeLaunchCoordinator(controller: AgentController,
  owner: { agent: AgentRecord | null; agentToken?: string }, runId: string,
  requester: RunObserverResult | null) {
  const threadId = owner.agent?.backend === "codex-thread" ? owner.agent.backend_handle?.thread_id : undefined;
  if (typeof threadId !== "string" || !threadId || threadId === requester?.thread_id) return null;
  return controller.observeRun({ runId, threadId, title: "Executing coordinator", agentToken: owner.agentToken });
}
