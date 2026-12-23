import { lstatSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
export const LEGACY_SERVICE_LABEL = "dev.agent-control.mcp";
export const MACHIYA_SERVICE_LABEL = "dev.machiya.mcp";
export function installationHomes(userHome = homedir()) {
    return { canonical: join(userHome, ".machiya"), legacy: join(userHome, ".agent-control") };
}
function entry(path) {
    return lstatSync(path, { throwIfNoEntry: false });
}
function isLegacyHomeAlias(canonical, legacy) {
    // A reverse alias would change the lexical credential scope, and two links
    // to a third directory do not establish an installation's authority.
    if (!entry(legacy)?.isDirectory() || !entry(canonical)?.isSymbolicLink())
        return false;
    try {
        return realpathSync(canonical) === realpathSync(legacy);
    }
    catch (error) {
        if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code ?? ""))
            return false;
        throw error;
    }
}
function requirePhysicalHome(path) {
    if (!entry(path)?.isDirectory()) {
        throw new Error("Machiya state must have a physical authority directory before migrating.");
    }
    return path;
}
/** Preserve the physical authority of an existing installation. Stored worker
 * paths, database namespaces and OS credential account hashes use this path. */
export function installationHome(env = process.env, userHome = homedir()) {
    const { canonical, legacy } = installationHomes(userHome);
    const configured = env.MACHIYA_HOME || env.MACHIYA_USER_DIR || env.AGENT_CONTROL_HOME || env.AGENT_CONTROL_USER_DIR;
    if (configured && resolve(configured) !== canonical && resolve(configured) !== legacy)
        return configured;
    const canonicalEntry = entry(canonical), legacyEntry = entry(legacy);
    if (canonicalEntry && legacyEntry) {
        if (isLegacyHomeAlias(canonical, legacy))
            return legacy;
        if (configured)
            return requirePhysicalHome(resolve(configured));
        throw new Error("Both Machiya and legacy state directories exist. Select the intended installation explicitly before migrating.");
    }
    // Both default names designate the same installation even before its alias
    // exists. An explicit new spelling must not open a second empty database.
    if (legacyEntry)
        return requirePhysicalHome(legacy);
    if (canonicalEntry)
        return requirePhysicalHome(canonical);
    return configured ?? canonical;
}
/** A new name for an existing installation must not create another database.
 * Leave its private physical directory and every stored absolute path intact. */
export function ensureMachiyaHomeAlias(userHome = homedir()) {
    const { canonical, legacy } = installationHomes(userHome);
    const legacyEntry = entry(legacy), canonicalEntry = entry(canonical);
    if (!legacyEntry) {
        if (canonicalEntry)
            requirePhysicalHome(canonical);
        return "fresh";
    }
    requirePhysicalHome(legacy);
    if (canonicalEntry) {
        if (!isLegacyHomeAlias(canonical, legacy))
            throw new Error("Machiya and legacy state directories differ; no files were moved.");
        return "existing";
    }
    try {
        symlinkSync(legacy, canonical, process.platform === "win32" ? "junction" : "dir");
    }
    catch (error) {
        // Another installer may have created exactly this alias first.
        if (error.code === "EEXIST" && isLegacyHomeAlias(canonical, legacy))
            return "existing";
        throw error;
    }
    if (!isLegacyHomeAlias(canonical, legacy))
        throw new Error("Machiya state alias could not be verified.");
    return "created";
}
/** Reuse the same lexical authority for DB overrides supplied under the new
 * alias. Do not resolve arbitrary symlinks or change an independent DB path. */
export function installationPath(path, userHome = homedir()) {
    if (!isAbsolute(path))
        return path;
    const { canonical, legacy } = installationHomes(userHome);
    const canonicalEntry = entry(canonical), legacyEntry = entry(legacy);
    // A canonical DB override can be supplied before the installer runs. Use
    // the existing installation's lexical authority, never an unrelated home.
    const physical = isLegacyHomeAlias(canonical, legacy) || (!canonicalEntry && legacyEntry?.isDirectory())
        ? legacy
        : !legacyEntry && canonicalEntry?.isDirectory() ? canonical : undefined;
    if (!physical)
        return path;
    for (const root of [canonical, legacy]) {
        const suffix = relative(root, path);
        if (suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`)))
            return join(physical, suffix);
    }
    return path;
}
/** Entrypoints translate public Machiya variables to the legacy internal
 * contract. Consume aliases so child-process security filtering cannot miss
 * a second spelling of a credential. Explicit new values take precedence. */
export function normalizeMachiyaEnvironment(env = process.env) {
    const home = env.MACHIYA_HOME || env.MACHIYA_USER_DIR;
    for (const [key, value] of Object.entries(env)) {
        if (!key.startsWith("MACHIYA_") || value === undefined)
            continue;
        env[`AGENT_CONTROL_${key.slice("MACHIYA_".length)}`] = value;
        delete env[key];
    }
    if (home)
        env.AGENT_CONTROL_HOME = home;
}
