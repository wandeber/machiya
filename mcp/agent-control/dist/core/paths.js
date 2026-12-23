import { createHash } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { containsPath } from "./portable-resources.js";
import { credentialIdentityPath, installationHome, installationPath } from "./machiya-identity.js";
/** Native clients can report Windows paths with different casing or separators. */
export function sameNativePath(left, right) {
    if (left === right)
        return true;
    if (process.platform !== "win32" || !isAbsolute(left) || !isAbsolute(right))
        return false;
    try {
        return realpathSync.native(left) === realpathSync.native(right);
    }
    catch {
        return false;
    }
}
export function defaultControlHome() {
    return installationHome();
}
export function defaultStatePath() {
    const configured = process.env.MACHIYA_DB || process.env.AGENT_CONTROL_DB;
    return configured ? installationPath(configured) : defaultStateFilePath();
}
export function defaultStateFilePath() {
    return join(defaultControlHome(), "state.sqlite");
}
export function agentDefinitionCatalogPath() {
    return join(defaultControlHome(), "agents", "catalog.json");
}
export function credentialsRoot(dbPath = defaultStatePath()) {
    dbPath = installationPath(dbPath);
    const controlHome = defaultControlHome();
    if (dbPath !== ":memory:" && resolve(dbPath) === resolve(defaultStateFilePath())) {
        return join(controlHome, "credentials");
    }
    // Credential cleanup is authoritative only for the SQLite database that
    // created the records. A stable database-specific sibling prevents one
    // overridden AGENT_CONTROL_DB from deleting another database's secrets while
    // preserving the historical path for the default state database.
    const authorityPath = dbPath === ":memory:" ? dbPath : credentialIdentityPath(resolve(dbPath));
    const namespace = createHash("sha256").update(authorityPath).digest("hex").slice(0, 20);
    return join(controlHome, `credentials-${namespace}`);
}
export function bridgeCredentialsDir(dbPath = defaultStatePath()) {
    return join(credentialsRoot(dbPath), "bridges");
}
export function actionClaimCredentialsDir(dbPath = defaultStatePath()) {
    return join(credentialsRoot(dbPath), "action-claims");
}
export function runRuntimeDir(runId) {
    const dir = join(defaultControlHome(), "runs", runId);
    mkdirSync(dir, { recursive: true });
    return dir;
}
export function runsRuntimeRoot() {
    return join(defaultControlHome(), "runs");
}
export function runRuntimePath(runId) {
    return join(runsRuntimeRoot(), runId);
}
export function agentRuntimePath(runId, agentId) {
    return join(runRuntimePath(runId), "agents", agentId);
}
export function isInsideRunsRuntimeRoot(path) {
    return containsPath(runsRuntimeRoot(), path);
}
export function agentRuntimeDir(runId, agentId) {
    const dir = agentRuntimePath(runId, agentId);
    mkdirSync(dir, { recursive: true });
    return dir;
}
