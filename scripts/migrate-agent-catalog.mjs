#!/usr/bin/env node
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureRuntime } from "../mcp/agent-control/runtime/bootstrap.mjs";
import { normalizeMachiyaEnvironment } from "../mcp/agent-control/dist/core/machiya-identity.js";

normalizeMachiyaEnvironment();
process.env.AGENT_CONTROL_SQLITE_BINDING = await ensureRuntime();
const { AgentDefinitionCatalog } = await import("../mcp/agent-control/dist/core/agent-definitions.js");
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
console.log(JSON.stringify(new AgentDefinitionCatalog().migrateMachiyaSelections(packageRoot)));
