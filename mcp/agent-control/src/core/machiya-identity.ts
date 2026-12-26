import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

type Environment = NodeJS.ProcessEnv;

export const LEGACY_SERVICE_LABEL = "dev.agent-control.mcp";
export const MACHIYA_SERVICE_LABEL = "dev.machiya.mcp";
export const CREDENTIAL_IDENTITY_FILE = ".credential-identity.json";
export const PHYSICAL_MIGRATION_JOURNAL = ".machiya-physical-migration.json";

export interface CredentialIdentity {
  version: 1;
  previousHome: string;
  originalCanonicalAlias: boolean;
  physicalBackup?: string;
  physicalBackupVersion?: string;
  authority: { device: string; inode: string; volumeUUID?: string };
}

export function installationHomes(userHome = homedir()) {
  return { canonical: join(userHome, ".machiya"), legacy: join(userHome, ".agent-control") };
}

function entry(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

export function sameInstallationAlias(alias: string, physical: string): boolean {
  if (!entry(physical)?.isDirectory() || !entry(alias)?.isSymbolicLink()) return false;
  try { return realpathSync(alias) === realpathSync(physical); }
  catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
}

function requirePhysicalHome(path: string) {
  if (!entry(path)?.isDirectory()) {
    throw new Error("Machiya state must have a physical authority directory before migrating.");
  }
  return path;
}

const volumeFormat = /^[0-9A-F]{8}-(?:[0-9A-F]{4}-){3}[0-9A-F]{12}$/;
let volumeCache: { key: string; uuid: string } | undefined;

// macOS can assign a different st_dev on the next boot. Foundation queries
// the mounted volume directly, including inside the Codex sandbox where
// diskutil cannot connect to Disk Arbitration. Pass the path only as data.
function volumeIdentity(path: string, key: string): string {
  if (volumeCache?.key === key) return volumeCache.uuid;
  const query = `ObjC.import("Foundation")
    function run(argv) {
      const url = $.NSURL.fileURLWithPath(argv[0]), value = Ref()
      if (url.getResourceValueForKeyError(value, $.NSURLVolumeUUIDStringKey, null)) return ObjC.unwrap(value[0])
    }`;
  try {
    const uuid = execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", query, path],
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim().toUpperCase();
    if (volumeFormat.test(uuid)) {
      volumeCache = { key, uuid };
      return uuid;
    }
  } catch { /* Do not expose subprocess diagnostics or fall back to a device number. */ }
  throw new Error("Cannot verify the Machiya state volume UUID. Mount the original volume and check local filesystem access.");
}

export function physicalHomeIdentity(path: string): CredentialIdentity["authority"] {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Machiya state must have a physical authority directory before migrating.");
  const authority = { device: String(stat.dev), inode: String(stat.ino) };
  if (process.platform !== "darwin") return authority;
  const volumeUUID = volumeIdentity(path, `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`);
  const after = lstatSync(path, { bigint: true });
  if (!after.isDirectory() || after.dev !== stat.dev || after.ino !== stat.ino) throw new Error("Machiya state directory changed during volume verification.");
  return { ...authority, volumeUUID };
}

export function matchesPhysicalHome(recorded: CredentialIdentity["authority"], current: CredentialIdentity["authority"]) {
  return recorded.inode === current.inode && (recorded.volumeUUID !== undefined
    ? recorded.volumeUUID === current.volumeUUID : recorded.device === current.device);
}

/** Credentials and transition records must be private, regular, unlinked files. */
export function readPrivateIdentityRecord(path: string): unknown | undefined {
  const initial = entry(path);
  if (!initial) return undefined;
  if (!initial.isFile()) throw new Error("Machiya identity record is not a private regular file.");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.dev !== initial.dev || stat.ino !== initial.ino || stat.nlink !== 1 || stat.size > 4096 ||
        (process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) ||
        (process.getuid && stat.uid !== process.getuid())) {
      throw new Error("Machiya identity record is not a private regular file.");
    }
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

export function validateCredentialIdentity(value: unknown, userHome: string): CredentialIdentity {
  const record = value as Partial<CredentialIdentity> | null;
  if (!record || record.version !== 1 || record.previousHome !== installationHomes(userHome).legacy ||
      typeof record.originalCanonicalAlias !== "boolean" ||
      (record.physicalBackup !== undefined && (typeof record.physicalBackup !== "string" || !/^physical-home-before-[a-f0-9-]{36}\.sqlite$/.test(record.physicalBackup) ||
        typeof record.physicalBackupVersion !== "string" || !/^[0-9:|absent]{1,512}$/.test(record.physicalBackupVersion))) ||
      (record.physicalBackup === undefined && record.physicalBackupVersion !== undefined) || !record.authority ||
      typeof record.authority.device !== "string" || !/^\d+$/.test(record.authority.device) ||
      (record.authority.volumeUUID !== undefined && (typeof record.authority.volumeUUID !== "string" || !volumeFormat.test(record.authority.volumeUUID))) ||
      typeof record.authority.inode !== "string" || !/^\d+$/.test(record.authority.inode)) {
    throw new Error("Invalid Machiya credential identity record.");
  }
  return record as CredentialIdentity;
}

export function readCredentialIdentity(physical: string, userHome: string): CredentialIdentity | undefined {
  const value = readPrivateIdentityRecord(join(physical, CREDENTIAL_IDENTITY_FILE));
  if (value === undefined) return undefined;
  const stat = lstatSync(physical);
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) ||
      (process.getuid && stat.uid !== process.getuid())) throw new Error("Machiya credential identity requires its original private state directory.");
  const marker = validateCredentialIdentity(value, userHome);
  const current = physicalHomeIdentity(physical);
  if (!matchesPhysicalHome(marker.authority, current)) {
    const legacy = process.platform === "darwin" && !marker.authority.volumeUUID && marker.authority.inode === current.inode;
    throw new Error("Machiya credential identity does not belong to this state directory. " +
      "Check MACHIYA_HOME, MACHIYA_DB and the ~/.agent-control alias. " +
      (legacy ? "The legacy device number changed. Verify the original volume and backup before using physical-home-migration.mjs bind-volume (docs/machiya-migration.md)."
        : "Restore the original private directory and marker together. Do not copy or delete the marker."));
  }
  return marker;
}

function migratedIdentity(canonical: string, legacy: string, userHome: string): CredentialIdentity | undefined {
  if (!sameInstallationAlias(legacy, canonical)) return undefined;
  return readCredentialIdentity(canonical, userHome);
}

function assertNoPendingPhysicalMigration(userHome: string) {
  if (entry(join(userHome, PHYSICAL_MIGRATION_JOURNAL))) {
    throw new Error("Machiya physical state migration is unfinished. Resume or roll it back before opening this installation.");
  }
}

/** A verified physical migration retains the old credential identity while
 * every runtime uses the new physical directory. Before it runs, preserve the
 * old installation as the authority. Never resolve arbitrary symlinks. */
export function installationHome(env: Environment = process.env, userHome = homedir()): string {
  const { canonical, legacy } = installationHomes(userHome);
  const configured = env.MACHIYA_HOME || env.MACHIYA_USER_DIR || env.AGENT_CONTROL_HOME || env.AGENT_CONTROL_USER_DIR;
  if (configured && resolve(configured) !== canonical && resolve(configured) !== legacy) return configured;
  assertNoPendingPhysicalMigration(userHome);
  const canonicalEntry = entry(canonical), legacyEntry = entry(legacy);
  if (canonicalEntry && legacyEntry) {
    if (sameInstallationAlias(canonical, legacy)) return legacy;
    if (sameInstallationAlias(legacy, canonical)) {
      if (migratedIdentity(canonical, legacy, userHome)) return canonical;
      throw new Error("Both Machiya and legacy state directories exist; the reverse alias has no verified credential identity.");
    }
    if (configured) return requirePhysicalHome(resolve(configured));
    throw new Error("Both Machiya and legacy state directories exist. Select the intended installation explicitly before migrating.");
  }
  if (legacyEntry) return requirePhysicalHome(legacy);
  if (canonicalEntry) {
    requirePhysicalHome(canonical);
    if (readCredentialIdentity(canonical, userHome)) throw new Error("Machiya state migration is missing its verified legacy alias.");
    return canonical;
  }
  return configured ?? canonical;
}

/** Preserve the old directory or accept a verified migrated directory. The
 * alias-only stage is safe while services are still using the old authority. */
export function ensureMachiyaHomeAlias(userHome = homedir()): "created" | "existing" | "fresh" {
  assertNoPendingPhysicalMigration(userHome);
  const { canonical, legacy } = installationHomes(userHome);
  const legacyEntry = entry(legacy), canonicalEntry = entry(canonical);
  if (!legacyEntry) {
    if (canonicalEntry) {
      requirePhysicalHome(canonical);
      if (readCredentialIdentity(canonical, userHome)) throw new Error("Machiya state migration is missing its verified legacy alias.");
    }
    return "fresh";
  }
  if (migratedIdentity(canonical, legacy, userHome)) return "existing";
  requirePhysicalHome(legacy);
  if (canonicalEntry) {
    if (!sameInstallationAlias(canonical, legacy)) throw new Error("Machiya and legacy state directories differ; no files were moved.");
    return "existing";
  }
  try {
    symlinkSync(legacy, canonical, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST" && sameInstallationAlias(canonical, legacy)) return "existing";
    throw error;
  }
  if (!sameInstallationAlias(canonical, legacy)) throw new Error("Machiya state alias could not be verified.");
  return "created";
}

function installationSuffix(path: string, userHome: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  for (const root of Object.values(installationHomes(userHome))) {
    const suffix = relative(root, path);
    if (suffix === "" || (!isAbsolute(suffix) && suffix !== ".." && !suffix.startsWith(`..${sep}`))) return suffix;
  }
  return undefined;
}

/** Map the two trusted top-level names to the physical authority. Do not
 * follow nested symlinks or change an independent path. */
export function installationPath(path: string, userHome = homedir()): string {
  const suffix = installationSuffix(path, userHome);
  if (suffix === undefined) return path;
  assertNoPendingPhysicalMigration(userHome);
  const { canonical, legacy } = installationHomes(userHome);
  const canonicalEntry = entry(canonical), legacyEntry = entry(legacy);
  if (sameInstallationAlias(canonical, legacy) || (!canonicalEntry && legacyEntry?.isDirectory())) return join(legacy, suffix);
  if (sameInstallationAlias(legacy, canonical)) {
    if (!migratedIdentity(canonical, legacy, userHome)) throw new Error("Machiya reverse alias has no verified credential identity.");
    return join(canonical, suffix);
  }
  if (!legacyEntry && canonicalEntry?.isDirectory()) {
    if (readCredentialIdentity(canonical, userHome)) throw new Error("Machiya state migration is missing its verified legacy alias.");
    return join(canonical, suffix);
  }
  return path;
}

/** Keep path-derived credential scopes stable even after the physical home
 * moves. Only paths inside a verified default installation are normalized. */
export function credentialIdentityPath(path: string, userHome = homedir()): string {
  const suffix = installationSuffix(path, userHome);
  if (suffix === undefined) return path;
  const physical = installationPath(path, userHome);
  const { canonical, legacy } = installationHomes(userHome);
  const marker = migratedIdentity(canonical, legacy, userHome);
  return marker ? join(marker.previousHome, suffix) : physical;
}

/** Entrypoints translate public Machiya variables to the legacy internal
 * contract. Consume aliases so child-process security filtering cannot miss
 * a second spelling of a credential. Explicit new values take precedence. */
export function normalizeMachiyaEnvironment(env: Environment = process.env): void {
  const home = env.MACHIYA_HOME || env.MACHIYA_USER_DIR;
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("MACHIYA_") || value === undefined) continue;
    env[`AGENT_CONTROL_${key.slice("MACHIYA_".length)}`] = value;
    delete env[key];
  }
  if (home) env.AGENT_CONTROL_HOME = home;
}
