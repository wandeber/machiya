import { launchDirectory } from "./core/launch-context.js";
import { agentConversationThreadId } from "./core/agent-conversation-identity.js";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import {
  AgentDefinitionCatalog,
  configureAgentDefinitionSchema,
  definitionPatchSchema,
  deleteAgentDefinitionSchema,
  type AgentDefinition,
  type AgentDefinitionEditable,
  type ConfigureAgentDefinitionInput,
  type DeleteAgentDefinitionInput
} from "./core/agent-definitions.js";
import {
  compileAgentConfiguration,
  loadAgentDefinitionInventory,
  type AgentDefinitionInventory
} from "./core/agent-definition-inventory.js";
import type { AgentController } from "./core/controller.js";
import { ControllerError } from "./core/errors.js";
import { currentCodexThreadId } from "./core/caller-context.js";
import { AGENT_CONTROL_TOKEN_ENV, resolveAdminKey, verifyAdminKey } from "./core/identity.js";
import { EVENT_TYPES, type AgentRecord } from "./core/types.js";
import { launchWorker } from "./cli/worker.js";
import { DEFAULT_HARNESS, definitionHarness, getHarness } from "./core/harnesses.js";
import type { CliDeps } from "./cli/shared.js";

export const agentDefinitionListSchema = z.object({}).strict();
export const agentDefinitionGetSchema = z.object({
  definition_id: z.string().uuid().optional(),
  name: z.string().min(1).optional()
}).strict().refine((input) => Boolean(input.definition_id) !== Boolean(input.name), {
  message: "Provide exactly one of definition_id or name."
});
export const agentDefinitionInventorySchema = z.object({
  repo_dir: z.string().min(1).optional(),
  refresh: z.boolean().optional()
}).strict();

const catalogAuthFields = {
  admin_key: z.string().min(1).optional(),
  agent_token: z.string().min(1).optional()
};

const configureToolFields = { ...catalogAuthFields, repo_dir: z.string().trim().min(1).optional() };
const optionalRevision = z.string().length(64).optional();
export const agentDefinitionConfigureToolSchema = z.discriminatedUnion("operation", [
  configureAgentDefinitionSchema.options[0].extend({
    ...configureToolFields, expected_revision: optionalRevision,
    patch: definitionPatchSchema.extend({ name: z.string().trim().min(1) })
  }),
  configureAgentDefinitionSchema.options[1].extend({
    ...configureToolFields, expected_revision: optionalRevision,
    definition_id: z.string().uuid().optional(), name: z.string().trim().min(1).optional()
  }),
  configureAgentDefinitionSchema.options[2].extend(configureToolFields)
]).refine(input => input.operation !== "update" || Boolean(input.definition_id) !== Boolean(input.name),
  { message: "For an update, provide exactly one of definition_id or name." });
export const agentDefinitionDeleteToolSchema = deleteAgentDefinitionSchema.extend(catalogAuthFields);

const requesterFields = {
  requester_thread_id: z.string().min(1).optional(),
  requester_event_types: z.array(z.enum(EVENT_TYPES)).min(1).optional(),
  requester_delivery: z.enum(["wait", "notify"] as const).optional()
};

export const agentDefinitionLaunchSchema = z.object({
  definition_id: z.string().uuid().optional(),
  name: z.string().min(1).optional(),
  prompt: z.string().min(1).optional(),
  prompt_file: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  repo_dir: z.string().min(1).optional(),
  run_id: z.string().min(1).optional(),
  phase: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  objective: z.string().min(1).optional(),
  sandbox: z.enum(["read_only", "workspace"] as const).optional(),
  approval_policy: z.literal("on-request").optional(),
  output_artifact: z.string().min(1).optional(),
  input_handoffs: z.array(z.unknown()).optional(),
  input_artifacts: z.array(z.string()).optional(),
  constraints: z.array(z.string()).optional(),
  expected_artifacts: z.array(z.string()).optional(),
  attachments: z.array(z.string()).optional(),
  watch: z.boolean().optional(),
  admin_key: z.string().min(1).optional(),
  agent_token: z.string().min(1).optional(),
  ...requesterFields
}).strict()
  .refine((input) => Boolean(input.definition_id) !== Boolean(input.name), {
    message: "Provide exactly one of definition_id or name."
  })
  .refine((input) => Boolean(input.prompt) !== Boolean(input.prompt_file), {
    message: "Provide exactly one of prompt or prompt_file."
  });

export type AgentDefinitionLaunchInput = z.infer<typeof agentDefinitionLaunchSchema>;

export class AgentDefinitionService {
  constructor(
    readonly controller: AgentController,
    readonly catalog = new AgentDefinitionCatalog()
  ) {}

  list(input: unknown = {}) {
    parseInput(agentDefinitionListSchema, input);
    return this.catalog.list();
  }

  get(input: z.infer<typeof agentDefinitionGetSchema>) {
    const parsed = parseInput(agentDefinitionGetSchema, input);
    return this.catalog.get({ definitionId: parsed.definition_id, name: parsed.name });
  }

  async inventory(input: z.infer<typeof agentDefinitionInventorySchema>, includeArtwork = false) {
    const parsed = parseInput(agentDefinitionInventorySchema, input);
    const inventory = await loadAgentDefinitionInventory(resolve(parsed.repo_dir ?? process.cwd()), parsed.refresh === true);
    if (includeArtwork) return inventory;
    // Artwork belongs in the console, not in model-facing MCP/CLI context.
    const withoutArtwork = <T extends { icon_url?: string; icon_dark_url?: string }>({ icon_url: _light, icon_dark_url: _dark, ...entry }: T) => entry;
    return { ...inventory, plugins: inventory.plugins.map(withoutArtwork), skills: inventory.skills.map(withoutArtwork), mcp_servers: inventory.mcp_servers.map(withoutArtwork) };
  }

  configure(
    input: ConfigureAgentDefinitionInput,
    authority: CatalogMutationAuthority = {}
  ) {
    assertCatalogMutationAuthority(this.controller, authority);
    return this.catalog.configure(parseInput(configureAgentDefinitionSchema, input));
  }

  async configureFromTool(input: unknown, signal?: AbortSignal) {
    const { admin_key, agent_token, repo_dir, ...request } = parseInput(agentDefinitionConfigureToolSchema, input);
    assertCatalogMutationAuthority(this.controller, {
      adminKey: admin_key, agentToken: agent_token ?? (process.env[AGENT_CONTROL_TOKEN_ENV]?.trim() || undefined)
    });
    const repoDir = resolve(repo_dir ?? process.cwd());
    const source = request.operation === "create" ? undefined : this.catalog.get(request.operation === "update"
      ? { definitionId: request.definition_id, name: request.name } : { definitionId: request.source_id });
    const revision = source?.revision ?? this.catalog.list().revision;
    const expected_revision = request.expected_revision ?? revision;
    if (revision !== expected_revision) {
      throw new ControllerError("The configured agent catalog changed. Read the current revision and retry.", "conflict", { current_revision: revision });
    }
    if (request.patch.capabilities_mode === "inherit" && [request.patch.plugins, request.patch.skills, request.patch.mcp_servers]
      .some(entries => entries?.some(entry => entry.enabled))) {
      throw new ControllerError("Choose inherited capabilities or explicit enabled entries in custom mode.", "validation");
    }

    if (request.operation === "create") {
      const harness = getHarness(request.patch.harness ?? DEFAULT_HARNESS).id;
      const inventory = await loadAgentDefinitionInventory(repoDir, false, undefined, { signal });
      const patch = createWithInventoryDefaults(request.patch, harness, inventory);
      const date = new Date().toISOString();
      // Compilation validates the selected harness and capabilities without
      // writing an execution snapshot or starting a worker.
      compileAgentConfiguration({ ...patch, definition_id: "00000000-0000-0000-0000-000000000000", created_at: date, updated_at: date }, revision, inventory, repoDir);
      signal?.throwIfAborted();
      return this.catalog.configure({ operation: "create", expected_revision, position: request.position, patch });
    }

    // Let operators edit descriptions and instructions even when an existing
    // definition has temporarily lost access to its chosen runtime.
    const definition = source!.definition;
    if (Object.keys(request.patch).some(key => !["name", "description", "instructions"].includes(key))) {
      const inventory = await loadAgentDefinitionInventory(repoDir, false, undefined, { signal });
      const proposed = { ...definition, ...request.patch } as AgentDefinition;
      if (request.patch.skills_catalog_token_budget === null) delete proposed.skills_catalog_token_budget;
      compileAgentConfiguration(proposed, revision, inventory, repoDir);
    }
    signal?.throwIfAborted();
    return this.catalog.configure(request.operation === "update"
      ? { operation: "update", definition_id: definition.definition_id, expected_revision, position: request.position, patch: request.patch }
      : { ...request, expected_revision });
  }

  delete(
    input: DeleteAgentDefinitionInput,
    authority: CatalogMutationAuthority = {}
  ) {
    assertCatalogMutationAuthority(this.controller, authority);
    return this.catalog.delete(parseInput(deleteAgentDefinitionSchema, input));
  }

  async launch(input: unknown, deps: CliDeps) {
    const parsed = parseInput(agentDefinitionLaunchSchema, input);
    const selected = this.catalog.get({
      definitionId: parsed.definition_id,
      name: parsed.name
    });
    const repoDir = launchDirectory(this.controller, parsed);
    const inventory = await loadAgentDefinitionInventory(repoDir, true);
    const configuredAgent = compileAgentConfiguration(
      selected.definition,
      selected.revision,
      inventory,
      repoDir
    );
    const baseAuth = deps.authOptions({ allowStoredAdminKey: true });
    const launch = await launchWorker({
      backend: getHarness(definitionHarness(selected.definition)).backend,
      title: parsed.title ?? selected.definition.name,
      prompt: parsed.prompt,
      promptFile: parsed.prompt_file,
      phase: parsed.phase ?? "task",
      role: parsed.role,
      objective: parsed.objective,
      repo: repoDir,
      runId: parsed.run_id,
      sandbox: parsed.sandbox,
      approvalPolicy: parsed.approval_policy,
      model: getHarness(definitionHarness(selected.definition)).portableResources ? `${selected.definition.model_provider}/${selected.definition.model}` : selected.definition.model,
      reasoningEffort: selected.definition.reasoning_effort,
      outputArtifact: parsed.output_artifact,
      inputHandoffsJson: parsed.input_handoffs === undefined
        ? undefined
        : JSON.stringify(parsed.input_handoffs),
      inputArtifact: parsed.input_artifacts ?? [],
      constraint: parsed.constraints ?? [],
      expectArtifact: parsed.expected_artifacts ?? [],
      file: parsed.attachments ?? [],
      subscriberAgentId: [],
      subscribeEvent: [],
      startTimeoutMs: 30_000,
      watchIntervalMs: 5000,
      watch: parsed.watch !== false,
      requesterThreadId: parsed.requester_thread_id,
      requesterEvent: parsed.requester_event_types,
      requesterDelivery: parsed.requester_delivery,
      agentToken: parsed.agent_token,
      configuredAgent
    }, {
      ...deps,
      authOptions: () => ({
        agentToken: parsed.agent_token ?? baseAuth.agentToken,
        adminKey: parsed.admin_key ?? baseAuth.adminKey
      })
    });
    const executionAgentId = String(launch.agent_id);
    const agent = this.controller.getAgent(executionAgentId);
    const snapshotHash = typeof agent.backend_handle?.snapshot_hash === "string"
      ? agent.backend_handle.snapshot_hash
      : null;
    if (!snapshotHash) {
      throw new ControllerError(
        "Configured worker started without a verified immutable snapshot.",
        "tool_error",
        { definition_id: selected.definition.definition_id, agent_id: executionAgentId }
      );
    }
    return {
      ...launch,
      definition_id: selected.definition.definition_id,
      definition_name: selected.definition.name,
      catalog_revision: selected.revision,
      snapshot_hash: snapshotHash
    };
  }
}

export interface CatalogMutationAuthority {
  adminKey?: string;
  agentToken?: string;
  currentThreadId?: string;
  trustedCatalogCapability?: boolean;
}

function createWithInventoryDefaults(
  patch: z.infer<typeof definitionPatchSchema> & { name: string },
  harness: string,
  inventory: AgentDefinitionInventory
): AgentDefinitionEditable {
  const choices = inventory.models.filter(model => model.available && model.compatibility?.[harness]?.supported !== false
    && (!patch.model || model.id === patch.model) && (!patch.model_provider || model.model_provider === patch.model_provider));
  if (patch.model && !patch.model_provider && choices.length > 1) {
    throw new ControllerError("Choose a provider for this model.", "validation", {
      model: patch.model, providers: [...new Set(choices.map(model => model.model_provider))]
    });
  }
  const defaultModel = harness === "codex" ? inventory.tool_host_model : undefined;
  const model = choices.find(entry => entry.id === defaultModel?.model && entry.model_provider === defaultModel.provider) ?? choices[0];
  if (!model) {
    throw new ControllerError("No matching model is available for this harness. Check the configured-agent inventory.",
      "capability_unavailable", { harness, model: patch.model, model_provider: patch.model_provider });
  }
  const efforts = model.reasoning_efforts_by_harness?.[harness] ?? model.supported_reasoning_efforts;
  const preferred = model.id === defaultModel?.model && model.model_provider === defaultModel.provider ? defaultModel.effort : "medium";
  const reasoning_effort = patch.reasoning_effort ?? (efforts.includes(preferred) ? preferred : efforts[0] ?? preferred);
  return {
    name: patch.name, description: patch.description ?? "", instructions: patch.instructions ?? "",
    harness, model: model.id, model_provider: model.model_provider, reasoning_effort,
    capabilities_mode: patch.capabilities_mode ?? "custom",
    plugins: patch.plugins ?? [], skills: patch.skills ?? [], mcp_servers: patch.mcp_servers ?? [],
    ...(patch.skills_catalog_token_budget != null && { skills_catalog_token_budget: patch.skills_catalog_token_budget })
  };
}

export function assertCatalogMutationAuthority(
  controller: AgentController,
  authority: CatalogMutationAuthority
): void {
  if (authority.agentToken) {
    throw new ControllerError(
      "Worker and run-scoped credentials cannot modify the personal configured-agent catalog.",
      "auth_required"
    );
  }
  const threadId = authority.currentThreadId ?? currentCodexThreadId();
  if (threadId && managedAgentsForThread(controller, threadId).length > 0) {
    throw new ControllerError(
      "A managed worker thread cannot modify the personal configured-agent catalog.",
      "auth_required"
    );
  }
  if (authority.trustedCatalogCapability) {
    return;
  }
  const adminKey = authority.adminKey ?? resolveAdminKey();
  if (!verifyAdminKey(adminKey)) {
    throw new ControllerError(
      "Configured-agent catalog changes require local operator authorization.",
      "auth_required"
    );
  }
}

export function managedAgentsForThread(
  controller: AgentController,
  threadId: string
): AgentRecord[] {
  return controller.listAgents().filter((agent) => {
    if (agent.unregistered_at) return false;
    if (agent.backend === "codex-thread") {
      return agent.backend_handle?.thread_id === threadId &&
        (agent.work_generation > 0 || !["observer", "orchestrator"].includes(agent.role ?? ""));
    }
    return ["codex-cli", "pi-rpc"].includes(agent.backend) && agentConversationThreadId(agent) === threadId;
  });
}

function parseInput<T>(schema: z.ZodType<T>, value: unknown): T {
  try {
    return schema.parse(value);
  } catch (error) {
    throw new ControllerError("Configured agent input is invalid.", "validation", {
      issue: error instanceof Error ? error.message : String(error)
    });
  }
}
