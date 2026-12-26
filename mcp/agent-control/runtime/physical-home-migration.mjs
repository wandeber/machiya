#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lstatSync } from "node:fs";
import { installationHomes } from "../dist/core/machiya-identity.js";
import { assertPhysicalHomeQuiescent, bindPhysicalHomeVolume, planPhysicalHomeMigration, relocatePhysicalHome } from "../dist/core/physical-home-migration.js";
import { backupLegacyState } from "./state-backup.mjs";
import { ensureRuntime, withLock } from "./bootstrap.mjs";

export { planPhysicalHomeMigration };

function databaseVersion(authority, recorded) {
  const device = lstatSync(authority, { bigint: true }).dev;
  return ["state.sqlite", "state.sqlite-wal"].map(name => {
    const stat = lstatSync(join(authority, name), { bigint: true, throwIfNoEntry: false });
    // A read-only SQLite connection may create an empty WAL sidecar. It
    // contains no committed data, so treat an absent and empty WAL alike.
    if (!stat || (name === "state.sqlite-wal" && stat.size === 0n)) return "absent";
    // Only normalize the boot-local device component after the journal's
    // volume UUID and directory inode have been verified.
    if (!stat.isFile() || stat.dev !== device) throw new Error("Machiya SQLite files must belong to the state volume.");
    return [recorded?.volumeUUID ? recorded.device : stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
  }).join("|");
}

async function changePhysicalHome(userHome, direction, { useBundledRuntime = false, nativeBinding } = {}) {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Physical Machiya migration is unsupported on this platform.");
  return withLock(join(userHome, ".machiya-physical-migration.lock"), async () => {
    const plan = planPhysicalHomeMigration(userHome);
    if (plan.status === "fresh" || (direction === "migrate" && plan.status === "migrated") || (direction === "rollback" && plan.status === "legacy")) return plan;
    assertPhysicalHomeQuiescent(plan.authority);
    const version = databaseVersion(plan.authority);
    let backupFile = plan.backupFile;
    const repairAliasOnly = plan.status === "interrupted" && !plan.pending && plan.authority === plan.canonical;
    if (direction === "migrate" && plan.backupFile && version.startsWith("absent|")) {
      throw new Error("The original Machiya SQLite database is missing. Restore it before resuming the migration.");
    }
    if (direction === "migrate" && !repairAliasOnly && lstatSync(join(plan.authority, "state.sqlite"), { throwIfNoEntry: false })) {
      // Create a distinct backup of the current committed WAL state. On an
      // interrupted transaction, reuse its verified recorded backup; the
      // journal blocks updated runtime writers until the move is completed.
      if (plan.backupVersion && plan.backupVersion !== databaseVersion(plan.authority, plan.backupAuthority)) throw new Error("Machiya SQLite state changed since the interrupted migration backup. Roll back the directory move before attempting a fresh backup.");
      backupFile ??= `physical-home-before-${randomUUID()}.sqlite`;
      const binding = nativeBinding ?? (useBundledRuntime ? undefined : await ensureRuntime());
      await backupLegacyState(plan.authority, binding, backupFile);
    }
    if (databaseVersion(plan.authority) !== version) throw new Error("Machiya SQLite state changed while preparing the migration backup; retry after stopping all writers.");
    return relocatePhysicalHome(userHome, direction, authority => {
      assertPhysicalHomeQuiescent(authority);
      if (databaseVersion(authority) !== version) throw new Error("Machiya SQLite state changed after preparing the migration; retry after stopping all writers.");
    }, backupFile ? { file: backupFile, version } : undefined);
  });
}

export function migratePhysicalHome(userHome = homedir(), options) { return changePhysicalHome(userHome, "migrate", options); }
export function rollbackPhysicalHome(userHome = homedir(), options) { return changePhysicalHome(userHome, "rollback", options); }

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const userHome = homedir();
    const configured = process.env.MACHIYA_HOME || process.env.MACHIYA_USER_DIR || process.env.AGENT_CONTROL_HOME || process.env.AGENT_CONTROL_USER_DIR;
    if (configured && !Object.values(installationHomes(userHome)).includes(resolve(configured))) throw new Error("Physical migration does not change an explicitly configured independent state home.");
    const command = process.argv[2] ?? "plan";
    if (!["plan", "migrate", "rollback", "bind-volume"].includes(command) || (command === "bind-volume" && !process.argv[3])) {
      throw new Error("Usage: physical-home-migration.mjs plan|migrate|rollback|bind-volume <verified-volume-uuid>");
    }
    const result = command === "bind-volume"
      ? await withLock(join(userHome, ".machiya-physical-migration.lock"), async () =>
        bindPhysicalHomeVolume(userHome, process.argv[3].toUpperCase(), await ensureRuntime()))
      : command === "plan" ? planPhysicalHomeMigration(userHome) : command === "migrate" ? await migratePhysicalHome(userHome) : await rollbackPhysicalHome(userHome);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
