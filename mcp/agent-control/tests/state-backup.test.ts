import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { backupLegacyState } from "../runtime/state-backup.mjs";
import { migratePhysicalHome } from "../runtime/physical-home-migration.mjs";
import { PHYSICAL_MIGRATION_JOURNAL, physicalHomeIdentity } from "../src/core/machiya-identity.js";

let home: string;
afterEach(() => rmSync(home, { recursive: true, force: true }));

test.skipIf(process.platform !== "darwin")("resumes a verified journal after renumbering but still detects a modified database", async () => {
  home = mkdtempSync(join(tmpdir(), "machiya-journal-"));
  const legacy = join(home, ".agent-control");
  mkdirSync(legacy, { mode: 0o700 });
  const source = join(legacy, "state.sqlite");
  const db = new Database(source);
  db.exec("CREATE TABLE records(value TEXT)");
  db.close();
  const saved = "physical-home-before-11111111-1111-4111-8111-111111111111.sqlite";
  await backupLegacyState(legacy, undefined, saved);
  const stat = statSync(source, { bigint: true });
  const identity = {
    version: 1, previousHome: legacy, originalCanonicalAlias: false, physicalBackup: saved,
    physicalBackupVersion: `0:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}|absent`,
    authority: { ...physicalHomeIdentity(legacy), device: "0" }
  };
  const journal = join(home, PHYSICAL_MIGRATION_JOURNAL);
  const resume = () => migratePhysicalHome(home, { useBundledRuntime: true });
  writeFileSync(journal, JSON.stringify({ version: 1, direction: "migrate", identity: {
    ...identity, physicalBackupVersion: identity.physicalBackupVersion.replace(`:${stat.size}:`, ":0:")
  } }), { mode: 0o600 });
  await expect(resume()).rejects.toThrow("SQLite state changed");
  writeFileSync(journal, JSON.stringify({ version: 1, direction: "migrate", identity }));
  renameSync(source, source + ".saved");
  await expect(resume()).rejects.toThrow("database is missing");
  renameSync(source + ".saved", source);
  // Renaming the original file changes ctime, independently of its contents.
  identity.physicalBackupVersion = identity.physicalBackupVersion.replace(`:${stat.ctimeNs}|`, `:${statSync(source, { bigint: true }).ctimeNs}|`);
  writeFileSync(journal, JSON.stringify({ version: 1, direction: "migrate", identity }));
  await expect(resume()).resolves.toMatchObject({ status: "migrated", backupFile: saved });
});

test("backs up committed WAL data while the legacy database stays open and never replaces that backup", async () => {
  home = mkdtempSync(join(tmpdir(), "machiya-state-backup-"));
  const db = new Database(join(home, "state.sqlite"));
  try {
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE records(value TEXT); INSERT INTO records VALUES ('existing worker')");
    expect(await backupLegacyState(home)).toBe("created");
    const saved = join(home, "identity-migration", "state.sqlite");
    const copy = new Database(saved, { readonly: true });
    try { expect(copy.prepare("SELECT value FROM records").all()).toEqual([{ value: "existing worker" }]); }
    finally { copy.close(); }
    if (process.platform !== "win32") expect(statSync(saved).mode & 0o777).toBe(0o600);
    db.exec("INSERT INTO records VALUES ('later worker')");
    expect(await backupLegacyState(home)).toBe("existing");
    const previous = new Database(saved, { readonly: true });
    try { expect(previous.prepare("SELECT value FROM records").all()).toEqual([{ value: "existing worker" }]); }
    finally { previous.close(); }
    expect(db.prepare("SELECT COUNT(*) AS count FROM records").get()).toEqual({ count: 2 });
  } finally { db.close(); }
});

test("refuses to reuse or overwrite a truncated previous recovery copy", async () => {
  home = mkdtempSync(join(tmpdir(), "machiya-state-backup-"));
  const db = new Database(join(home, "state.sqlite"));
  try {
    db.exec("CREATE TABLE records(value TEXT)");
    await backupLegacyState(home);
    const saved = join(home, "identity-migration", "state.sqlite");
    truncateSync(saved, 0);
    await expect(backupLegacyState(home)).rejects.toThrow("Invalid state backup size");
    expect(statSync(saved).size).toBe(0);
  } finally { db.close(); }
});

test("preserves the original upgrade backup and takes a distinct current backup for the physical move", async () => {
  home = mkdtempSync(join(tmpdir(), "machiya-physical-state-backup-"));
  const db = new Database(join(home, "state.sqlite"));
  const filename = "physical-home-before-11111111-1111-4111-8111-111111111111.sqlite";
  try {
    db.pragma("journal_mode = WAL");
    db.exec("CREATE TABLE records(value TEXT); INSERT INTO records VALUES ('before first upgrade')");
    await backupLegacyState(home);
    db.exec("INSERT INTO records VALUES ('after first upgrade')");
    expect(await backupLegacyState(home, undefined, filename)).toBe("created");
    const directory = join(home, "identity-migration");
    const original = new Database(join(directory, "state.sqlite"), { readonly: true });
    const current = new Database(join(directory, filename), { readonly: true });
    try {
      expect(original.prepare("SELECT COUNT(*) AS count FROM records").get()).toEqual({ count: 1 });
      expect(current.prepare("SELECT COUNT(*) AS count FROM records").get()).toEqual({ count: 2 });
      expect(current.pragma("quick_check", { simple: true })).toBe("ok");
    } finally { original.close(); current.close(); }
    if (process.platform !== "win32") expect(statSync(join(directory, filename)).mode & 0o777).toBe(0o600);
  } finally { db.close(); }
});
