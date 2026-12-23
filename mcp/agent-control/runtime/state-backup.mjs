import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, renameSync, rmSync, statfsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { withLock } from "./bootstrap.mjs";

const require = createRequire(new URL("../package.json", import.meta.url));

/** SQLite's backup API includes a consistent view of committed WAL writes.
 * Publish only a verified private backup and reuse it after interruptions. */
export async function backupLegacyState(home, nativeBinding, filename = "state.sqlite") {
  if (!/^(?:state|physical-home-before-[a-f0-9-]{36})\.sqlite$/.test(filename)) throw new Error("Invalid Machiya migration backup filename.");
  const source = join(home, "state.sqlite");
  const sourceStat = lstatSync(source, { throwIfNoEntry: false });
  if (!sourceStat) return "absent";
  if (!sourceStat.isFile()) throw new Error("The existing state database is not a regular file.");
  const directory = join(home, "identity-migration");
  const destination = join(directory, filename);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) throw new Error("The state backup directory is not private.");
  return withLock(join(directory, ".backup.lock"), async () => {
    const Database = require("better-sqlite3");
    const options = { readonly: true, fileMustExist: true, ...(nativeBinding ? { nativeBinding } : {}) };
    const saved = lstatSync(destination, { throwIfNoEntry: false });
    if (saved) {
      if (!saved.isFile() || saved.nlink !== 1 || (process.platform !== "win32" && (saved.mode & 0o077) !== 0)) throw new Error("The saved migration backup is not private.");
      // Detect truncated or unrelated files without scanning a large database
      // in full on every launch. Never replace an existing recovery copy.
      const copy = new Database(destination, options);
      try {
        const bytes = copy.pragma("page_size", { simple: true }) * copy.pragma("page_count", { simple: true });
        if (bytes === 0 || bytes !== saved.size) throw new Error("Invalid state backup size.");
        copy.prepare("SELECT name FROM sqlite_master LIMIT 1").get();
        if (filename !== "state.sqlite" && copy.pragma("quick_check", { simple: true }) !== "ok") throw new Error("The physical migration backup failed its integrity check.");
      } finally { copy.close(); }
      return "existing";
    }
    if (filename !== "state.sqlite") {
      if (sourceStat.nlink !== 1 || (process.getuid && sourceStat.uid !== process.getuid())) throw new Error("Machiya physical migration requires the original user-owned state database.");
      const available = statfsSync(directory, { bigint: true });
      const walBytes = lstatSync(source + "-wal", { throwIfNoEntry: false })?.size ?? 0;
      const requiredBytes = BigInt(sourceStat.size + walBytes) + 16n * 1024n * 1024n;
      if (available.bavail * available.bsize < requiredBytes) throw new Error("Insufficient space for a fresh physical migration backup; the state directory was not moved.");
    }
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
    } finally {
      db.close();
      for (const suffix of ["", "-wal", "-shm"]) rmSync(stage + suffix, { force: true });
    }
  });
}
