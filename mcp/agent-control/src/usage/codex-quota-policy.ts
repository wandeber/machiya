import { verifyCodexAccount, type CodexAccountBinding } from "../adapters/codex-account.js";
import type Database from "../storage/database.js";

export interface CodexQuotaFailure {
  turn: string;
  at: number;
  bucket: string;
  exhaustedWindows: string[];
  resetsAt?: number;
  plan?: string;
}

export interface CodexQuotaWait {
  failure: CodexQuotaFailure;
  thread: string;
  generation: number;
  policyRevision: number;
  paused?: boolean;
}

export interface CodexQuotaFence {
  database: string;
  allowCredits: boolean;
  model: string;
  agent: string;
  generation: number;
  policyRevision: number;
}

export function isCodexQuotaNotice(reason: unknown) {
  return reason === "codex_quota_exhausted" || reason === "codex_quota_paused" ||
    reason === "codex_quota_resumed" || reason === "codex_quota_reset_updated";
}

type QuotaPolicy = { enabled: number; allow_credits: number; revision: number };

export function initializeCodexQuotaPolicy(db: Database.Database) {
  db.exec(`create table if not exists codex_quota_policy (
    owner text primary key, enabled integer not null, allow_credits integer not null, revision integer not null);
    create table if not exists codex_quota_policy_accounts (
    account_id text primary key, owner text not null references codex_quota_policy(owner));
    create table if not exists codex_quota_external (owner text primary key, since integer not null);
    create table if not exists codex_quota_resumes (thread_id text not null, turn_id text not null,
      claimed_at integer not null, primary key(thread_id,turn_id));
    create table if not exists codex_quota_watch (id integer primary key, since integer not null);`);
}

export function codexQuotaPolicy(db: Database.Database, owner: string) {
  return db.prepare("select enabled,allow_credits,revision from codex_quota_policy where owner=?").get(owner) as QuotaPolicy | undefined;
}

// Retain the last verified alias for offline revocation. Never grant a policy from a stale alias.
export async function resolveQuotaAlias(db: Database.Database, account: string) {
  const binding = await verifyCodexAccount(account).catch(() => undefined);
  if (!binding) return;
  db.transaction(() => {
    db.prepare("delete from codex_quota_policy_accounts where account_id=? and owner<>?").run(account, binding.owner);
    db.prepare("insert or ignore into codex_quota_policy_accounts select ?,owner from codex_quota_policy where owner=?")
      .run(account, binding.owner);
  }).immediate();
}

export function externalQuotaSince(db: Database.Database, owner: string) {
  return db.prepare(`select since from codex_quota_external join codex_quota_policy using(owner)
    where enabled=1 and owner=?`).pluck().get(owner) as number | undefined;
}

// Same three-column receipt as the original Desktop and MCP watcher. Never expire
// a receipt on timeout. A transport may have accepted the turn before disconnect.
export function claimQuotaTurn(db: Database.Database, thread: string, turn: string) {
  return db.prepare("insert or ignore into codex_quota_resumes values (?,?,?)").run(thread, turn, Date.now()).changes === 1;
}

export function codexQuotaAccountPolicy(db: Database.Database, account: string) {
  const row = db.prepare(`select p.enabled,p.allow_credits,p.revision,p.owner from codex_quota_policy p
    join codex_quota_policy_accounts a using(owner) where a.account_id=?`).get(account) as (QuotaPolicy & { owner: string }) | undefined;
  return { enabled: row?.enabled === 1, allowCredits: row?.allow_credits === 1,
    ...(row && externalQuotaSince(db, row.owner) !== undefined ? { external: true } : {}) };
}

export function setCodexQuotaPolicy(db: Database.Database, account: CodexAccountBinding, enabled: boolean, allowCredits: boolean, external = false) {
  db.transaction(() => {
    const previous = codexQuotaPolicy(db, account.owner);
    const wasExternal = externalQuotaSince(db, account.owner) !== undefined;
    db.prepare(`insert into codex_quota_policy values (?,?,?,1)
      on conflict(owner) do update set enabled=excluded.enabled,allow_credits=excluded.allow_credits,revision=revision+1
      where enabled<>excluded.enabled or allow_credits<>excluded.allow_credits`).run(account.owner, Number(enabled), Number(allowCredits));
    if (enabled && external) {
      if (!wasExternal || previous?.allow_credits !== Number(allowCredits)) {
        db.prepare("insert or replace into codex_quota_external values (?,?)").run(account.owner, Date.now());
      }
    } else db.prepare("delete from codex_quota_external where owner=?").run(account.owner);
    db.prepare(`insert into codex_quota_policy_accounts values (?,?)
      on conflict(account_id) do update set owner=excluded.owner`).run(account.id, account.owner);
  }).immediate();
}

export function disableCodexQuotaPolicy(db: Database.Database, account: string) {
  db.transaction(() => {
    db.prepare("delete from codex_quota_external where owner=(select owner from codex_quota_policy_accounts where account_id=?)").run(account);
    db.prepare(`update codex_quota_policy set enabled=0,allow_credits=0,revision=revision+1 where enabled=1
    and owner=(select owner from codex_quota_policy_accounts where account_id=?)`).run(account);
  }).immediate();
}

export function codexQuotaWait(handle: Record<string, unknown> | null): CodexQuotaWait | undefined {
  return handle?.codex_quota_wait as CodexQuotaWait | undefined;
}

/** Rechecked by the detached CLI supervisor immediately before dispatch. */
export function permitsCodexQuotaDispatch(db: Database.Database, account: CodexAccountBinding, fence: CodexQuotaFence, turn: string) {
  const row = db.prepare(`select a.status,a.work_generation,a.backend_handle_json,a.unregistered_at,r.status as run_status
    from agents a join runs r using(run_id) where a.agent_id=? and a.backend='codex-cli'`).get(fence.agent) as
    { status: string; work_generation: number; backend_handle_json: string | null; unregistered_at: string | null; run_status: string } | undefined;
  if (!row || row.status !== "waiting_for_quota" || row.work_generation !== fence.generation ||
      row.unregistered_at || ["stopping", "stopped", "paused", "cancelled"].includes(row.run_status)) return false;
  const handle = row.backend_handle_json ? JSON.parse(row.backend_handle_json) : null;
  const wait = codexQuotaWait(handle);
  const policy = codexQuotaPolicy(db, account.owner);
  return wait?.failure.turn === turn && wait.generation === fence.generation && !(Number(handle.manual_stop_at) >= wait.failure.at) &&
    wait.policyRevision === fence.policyRevision && !wait.paused && policy?.enabled === 1 &&
    policy.revision === fence.policyRevision;
}
