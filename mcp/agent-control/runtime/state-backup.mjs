import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { withLock } from "./bootstrap.mjs";

const require = createRequire(new URL("../package.json", import.meta.url));

/** SQLite's backup API includes a consistent view of committed WAL writes.
 * Publish only a verified private backup and reuse it after interruptions. */
export async function backupLegacyState(home, nativeBinding) {
  const source = join(home, "state.sqlite");
  if (!existsSync(source)) return "absent";
  if (!lstatSync(source).isFile()) throw new Error("The existing state database is not a regular file.");
  const directory = join(home, "identity-migration");
  const destination = join(directory, "state.sqlite");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) throw new Error("The state backup directory is not private.");
  return withLock(join(directory, ".backup.lock"), async () => {
    if (existsSync(destination)) {
      const stat = lstatSync(destination);
      if (!stat.isFile() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) throw new Error("The saved migration backup is not private.");
      return "existing";
    }
    const Database = require("better-sqlite3");
    const options = { readonly: true, fileMustExist: true, ...(nativeBinding ? { nativeBinding } : {}) };
    const stage = join(directory, `.state-${randomUUID()}.sqlite`);
    const db = new Database(source, options);
    try {
      await db.backup(stage);
      chmodSync(stage, 0o600);
      const copy = new Database(stage, options);
      try { if (copy.pragma("quick_check", { simple: true }) !== "ok") throw new Error("The state backup failed its integrity check."); }
      finally { copy.close(); }
      renameSync(stage, destination);
      return "created";
    } finally { db.close(); rmSync(stage, { force: true }); }
  });
}
