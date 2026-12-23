import Database from "better-sqlite3";
import { mkdtempSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { backupLegacyState } from "../runtime/state-backup.mjs";

let home: string;
afterEach(() => rmSync(home, { recursive: true, force: true }));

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
