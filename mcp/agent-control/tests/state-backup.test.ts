import Database from "better-sqlite3";
import { mkdtempSync, rmSync, statSync } from "node:fs";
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
