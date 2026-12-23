import { installationHome, installationHomes, ensureMachiyaHomeAlias, normalizeMachiyaEnvironment } from "./mcp/agent-control/dist/core/machiya-identity.js";
import { backupLegacyState } from "./mcp/agent-control/runtime/state-backup.mjs";

normalizeMachiyaEnvironment();
// Explicit isolated/custom homes retain their own state and installation policy.
if (!process.env.AGENT_CONTROL_HOME && !process.env.AGENT_CONTROL_USER_DIR && !process.env.AGENT_CONTROL_DB) {
  try {
    ensureMachiyaHomeAlias();
    const home = installationHome();
    if (home === installationHomes().legacy) await backupLegacyState(home);
  } catch (error) {
    console.error(`Could not prepare the existing Machiya data: ${error.message}`);
    process.exitCode = 1;
  }
}
