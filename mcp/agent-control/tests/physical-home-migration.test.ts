import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CREDENTIAL_IDENTITY_FILE, PHYSICAL_MIGRATION_JOURNAL, credentialIdentityPath, ensureMachiyaHomeAlias, installationHome, installationHomes, installationPath } from "../src/core/machiya-identity.js";
import { bindPhysicalHomeVolume, planPhysicalHomeMigration, relocatePhysicalHome } from "../src/core/physical-home-migration.js";
import { credentialsRoot, defaultStatePath } from "../src/core/paths.js";
import { LocalCredentialStore } from "../src/core/local-credential-store.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "machiya-physical-upgrade-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  for (const key of ["MACHIYA_HOME", "MACHIYA_USER_DIR", "MACHIYA_DB", "AGENT_CONTROL_HOME", "AGENT_CONTROL_USER_DIR", "AGENT_CONTROL_DB"]) vi.stubEnv(key, undefined);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

const scopeHash = () => createHash("sha256").update(credentialIdentityPath(credentialsRoot())).digest("hex");
const supported = process.platform === "darwin" || process.platform === "linux";

test.skipIf(!supported)("refuses an open SQLite authority and physically migrates its data and credential identities once closed", () => {
  const { legacy, canonical } = installationHomes(home);
  mkdirSync(legacy, { mode: 0o700 });
  expect(ensureMachiyaHomeAlias(home)).toBe("created");
  const originalScope = scopeHash();
  const customRoot = credentialsRoot(join(legacy, "custom.sqlite"));
  const prior = new SqliteStore(join(legacy, "state.sqlite"));
  const account = { id: "a".repeat(64), tenant: "common" as const, clientId: "11111111-1111-4111-8111-111111111111", userId: "fixture-user", label: "Fixture", refreshToken: "fixture-token" };
  const run = prior.createRun({ title: "Preserved run", repoDir: home });
  new LocalCredentialStore(prior, credentialsRoot()).writeTeamsAccount(account);
  const dbInode = statSync(join(legacy, "state.sqlite")).ino;
  try {
    expect(() => relocatePhysicalHome(home, "migrate")).toThrow("still in use");
    expect(planPhysicalHomeMigration(home).status).toBe("legacy");
    expect(lstatSync(join(home, PHYSICAL_MIGRATION_JOURNAL), { throwIfNoEntry: false })).toBeUndefined();
  } finally { prior.close(); }

  expect(relocatePhysicalHome(home, "migrate").status).toBe("migrated");
  expect(lstatSync(canonical).isDirectory()).toBe(true);
  expect(readlinkSync(legacy)).toBe(canonical);
  expect(statSync(join(canonical, "state.sqlite")).ino).toBe(dbInode);
  expect(installationHome()).toBe(canonical);
  expect(defaultStatePath()).toBe(join(canonical, "state.sqlite"));
  expect(installationPath(join(legacy, "custom.sqlite"))).toBe(join(canonical, "custom.sqlite"));
  expect(credentialsRoot(join(canonical, "custom.sqlite"))).toBe(installationPath(customRoot));
  expect(credentialIdentityPath(credentialsRoot())).toBe(join(legacy, "credentials"));
  expect(scopeHash()).toBe(originalScope);
  expect(statSync(join(canonical, CREDENTIAL_IDENTITY_FILE)).mode & 0o777).toBe(0o600);
  expect(ensureMachiyaHomeAlias(home)).toBe("existing");
  expect(relocatePhysicalHome(home, "migrate").status).toBe("migrated");

  const moved = new SqliteStore(defaultStatePath());
  try {
    expect(moved.getRun(run.run_id)?.title).toBe("Preserved run");
    const credentials = new LocalCredentialStore(moved, credentialsRoot());
    credentials.assertReady();
    expect(credentials.readTeamsAccount(account.id)).toEqual(account);
    moved.createRun({ title: "Created after move", repoDir: home });
  } finally { moved.close(); }
  expect(relocatePhysicalHome(home, "rollback").status).toBe("legacy");
  expect(lstatSync(legacy).isDirectory()).toBe(true);
  expect(readlinkSync(canonical)).toBe(legacy);
  expect(lstatSync(join(legacy, CREDENTIAL_IDENTITY_FILE), { throwIfNoEntry: false })).toBeUndefined();
  expect(scopeHash()).toBe(originalScope);
  const restored = new SqliteStore(defaultStatePath());
  try { expect(restored.listRuns().some(saved => saved.title === "Created after move")).toBe(true); }
  finally { restored.close(); }
});

test.skipIf(!supported)("recovers an interrupted directory rename and refuses to open either default path while the journal is present", () => {
  const { canonical, legacy } = installationHomes(home);
  mkdirSync(legacy, { mode: 0o700 });
  expect(relocatePhysicalHome(home, "migrate", () => {}).status).toBe("migrated");
  const marker = JSON.parse(readFileSync(join(canonical, CREDENTIAL_IDENTITY_FILE), "utf8"));
  const journal = join(home, PHYSICAL_MIGRATION_JOURNAL);
  // Recreate the boundary immediately after publishing the renamed directory,
  // before the migration publishes its verified reverse alias.
  unlinkSync(legacy);
  writeFileSync(journal, JSON.stringify({ version: 1, direction: "migrate", identity: marker }), { mode: 0o600 });
  expect(planPhysicalHomeMigration(home)).toMatchObject({ status: "interrupted", authority: canonical, pending: "migrate" });
  expect(() => installationHome()).toThrow("unfinished");
  expect(() => installationPath(join(canonical, "state.sqlite"))).toThrow("unfinished");
  expect(relocatePhysicalHome(home, "migrate", () => {}).status).toBe("migrated");
  expect(readlinkSync(legacy)).toBe(canonical);
  // A rollback interrupted after its directory rename can be resumed as well.
  writeFileSync(journal, JSON.stringify({ version: 1, direction: "rollback", identity: marker }), { mode: 0o600 });
  unlinkSync(legacy);
  renameSync(canonical, legacy);
  expect(relocatePhysicalHome(home, "rollback", () => {}).status).toBe("legacy");
  // This fixture never had a forward alias; rollback restores that fact.
  expect(lstatSync(canonical, { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(journal, { throwIfNoEntry: false })).toBeUndefined();
});

test.skipIf(!supported)("does not accept an unrelated reverse alias or copied identity marker", () => {
  const { canonical, legacy } = installationHomes(home);
  mkdirSync(legacy, { mode: 0o700 });
  relocatePhysicalHome(home, "migrate", () => {});
  const marker = readFileSync(join(canonical, CREDENTIAL_IDENTITY_FILE), "utf8");
  unlinkSync(legacy);
  renameSync(canonical, join(home, "preserved"));
  mkdirSync(canonical, { mode: 0o700 });
  writeFileSync(join(canonical, CREDENTIAL_IDENTITY_FILE), marker, { mode: 0o600 });
  symlinkSync(canonical, legacy, "dir");
  expect(() => installationHome()).toThrow("does not belong");
  expect(() => relocatePhysicalHome(home, "rollback", () => {})).toThrow("does not belong");
  expect(lstatSync(join(home, "preserved")).isDirectory()).toBe(true);
});

test.skipIf(process.platform !== "darwin")("preserves credential paths across device renumbering but rejects a different volume on the same device", () => {
  const { legacy, canonical } = installationHomes(home);
  mkdirSync(legacy, { mode: 0o700 });
  relocatePhysicalHome(home, "migrate", () => {});
  const path = join(canonical, CREDENTIAL_IDENTITY_FILE);
  const marker = JSON.parse(readFileSync(path, "utf8"));
  const { device, volumeUUID } = marker.authority;
  expect(volumeUUID).toMatch(/^[A-F0-9-]{36}$/);
  marker.authority.device = "0";
  writeFileSync(path, JSON.stringify(marker));
  expect(installationHome()).toBe(canonical);
  expect(credentialIdentityPath(credentialsRoot())).toBe(join(legacy, "credentials"));
  marker.authority.device = device;
  marker.authority.volumeUUID = "11111111-1111-1111-1111-111111111111";
  writeFileSync(path, JSON.stringify(marker));
  expect(() => installationHome()).toThrow("does not belong");
  expect(() => bindPhysicalHomeVolume(home, volumeUUID)).toThrow("does not match");
});

test.skipIf(process.platform !== "darwin")("requires independent confirmation and the original database to upgrade a stale device-only marker", () => {
  const { legacy, canonical } = installationHomes(home);
  mkdirSync(legacy, { mode: 0o700 });
  const db = join(legacy, "state.sqlite");
  const original = new SqliteStore(db);
  const run = original.createRun({ title: "Preserved", repoDir: home });
  original.close();
  const file = "physical-home-before-11111111-1111-4111-8111-111111111111.sqlite";
  mkdirSync(join(legacy, "identity-migration"), { mode: 0o700 });
  writeFileSync(join(legacy, "identity-migration", file), "backup", { mode: 0o600 });
  relocatePhysicalHome(home, "migrate", () => {}, { file, version: `0:${statSync(db).ino}:9:1:1|absent` });
  const path = join(canonical, CREDENTIAL_IDENTITY_FILE);
  const marker = JSON.parse(readFileSync(path, "utf8"));
  const { volumeUUID } = marker.authority;
  delete marker.authority.volumeUUID;
  writeFileSync(path, JSON.stringify(marker));
  expect(installationHome()).toBe(canonical);
  marker.authority.device = "0";
  writeFileSync(path, JSON.stringify(marker));
  expect(() => installationHome()).toThrow("bind-volume");
  expect(() => bindPhysicalHomeVolume(home, "11111111-1111-1111-1111-111111111111")).toThrow("does not match");
  expect(() => bindPhysicalHomeVolume(home, volumeUUID)).toThrow("not a database");
  writeFileSync(join(legacy, "identity-migration", file), readFileSync(db));
  renameSync(db, db + ".original");
  writeFileSync(db, "different");
  expect(() => bindPhysicalHomeVolume(home, volumeUUID)).toThrow("original Machiya database");
  expect(readFileSync(path, "utf8")).toBe(JSON.stringify(marker));
  renameSync(db + ".original", db);
  expect(bindPhysicalHomeVolume(home, volumeUUID).status).toBe("migrated");
  expect(credentialIdentityPath(credentialsRoot())).toBe(join(legacy, "credentials"));
  const restored = new SqliteStore(defaultStatePath());
  try { expect(restored.getRun(run.run_id)?.title).toBe("Preserved"); }
  finally { restored.close(); }
});
