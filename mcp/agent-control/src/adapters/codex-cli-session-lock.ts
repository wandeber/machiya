import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "../storage/database.js";
import { defaultControlHome, defaultStatePath } from "../core/paths.js";
import { serviceCodexHome } from "../usage/codex-cli-profiles.js";
import { installationPath } from "../core/machiya-identity.js";
import type { CodexAccountBinding } from "./codex-account.js";

type AccountScope = Partial<Pick<CodexAccountBinding, "id" | "home" | "owner">>;

function canonicalHome(account?: AccountScope): string {
  const home = account?.home || serviceCodexHome();
  try { return realpathSync.native(home); } catch { return resolve(home); }
}

function cliSessionLockPath(threadId: string, account?: AccountScope): string {
  const scope = createHash("sha256").update(`${canonicalHome(account)}\0${threadId}`).digest("hex");
  const dir = join(defaultControlHome(), "locks", "codex-cli");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, `${scope}.sqlite`);
}

export function takeCliSessionLock(threadId: string, account?: AccountScope): Database.Database | null {
  const database = new Database(cliSessionLockPath(threadId, account));
  try { database.pragma("busy_timeout = 0"); database.exec("BEGIN IMMEDIATE"); return database; }
  catch { database.close(); return null; }
}

export function releaseCliSessionLock(database: Database.Database) {
  try { if (database.inTransaction) database.exec("ROLLBACK"); } finally { database.close(); }
}

// A managed session keeps its owner even after the detached process exits.
// A profile alias or a changed login in the same home cannot transfer it.
export function managedCliOwner(threadId: string, account?: AccountScope, controller?: string): string | undefined {
  const paths = new Set([defaultStatePath()]);
  if (controller) paths.add(installationPath(controller));
  for (const path of paths) {
    const owner = ownerInDatabase(path, threadId, canonicalHome(account));
    if (owner) return owner;
  }
}

function ownerInDatabase(databasePath: string, threadId: string, home: string): string | undefined {
  if (!existsSync(databasePath)) return undefined;
  const database = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const controlHome = realpathSync(defaultControlHome());
    const rows = database.prepare(
      "select agent_id, run_id, backend_handle_json from agents where backend = 'codex-cli' and unregistered_at is null and backend_handle_json is not null"
    ).iterate() as Iterable<{ agent_id: string; run_id: string; backend_handle_json: string }>;
    for (const row of rows) {
      const handle = JSON.parse(row.backend_handle_json) as { dir: string; codex_account?: AccountScope };
      if (canonicalHome(handle.codex_account) !== home) continue;
      const dir = join(controlHome, "runs", row.run_id, "agents", row.agent_id, "codex-cli");
      if (realpathSync(resolve(handle.dir)) !== dir) throw new Error("Registered codex-cli agent directory does not match its runtime identity.");
      const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
      if (state.thread_id === threadId) return row.agent_id;
    }
  } finally { database.close(); }
}
