import { record } from "../activity/local.js";
import { boundAccount, codexOwnerKey, withCodexAccount, type CodexAccountBinding } from "../adapters/codex-account.js";
import type { CodexQuotaFailure } from "./codex-quota-policy.js";
import { readCodexAccount } from "./quotas.js";

export const continuation = "Continue the interrupted task in this same conversation from its last checkpoint. Check what already succeeded before taking any further action. Keep the original instructions and permissions.";

function quotaBuckets(result: ReturnType<typeof record>) {
  const keyed = record(result?.rateLimitsByLimitId);
  const legacy = record(result?.rateLimits);
  return keyed && Object.keys(keyed).length ? keyed : legacy ? { [String(legacy.limitId ?? "codex")]: legacy } : {};
}

export function estimatedReset(payload: unknown, failure: CodexQuotaFailure, now: number) {
  const buckets = quotaBuckets(record(payload));
  const names = new Set([failure.bucket, ...failure.exhaustedWindows.map(key => key.split("/")[0])]);
  const exhausted = [...names].flatMap(name => {
    const bucket = record(buckets[name]);
    return [record(bucket?.primary), record(bucket?.secondary)]
      .filter(window => typeof window?.usedPercent === "number" && window.usedPercent >= 100);
  });
  if (!exhausted.length) return failure.resetsAt && failure.resetsAt > now ? failure.resetsAt : undefined;
  const dates = exhausted.map(window => window?.resetsAt);
  if (dates.every((time): time is number =>
    typeof time === "number" && Number.isSafeInteger(time) && time * 1000 > now && time <= 8_640_000_000_000)) return Math.max(...dates) * 1000;
  return undefined;
}

/** Reset times tell us when to check again. They do not authorize a retry. */
export function hasRecoveredQuota(payload: unknown, failure: CodexQuotaFailure, now = Date.now(), allowCredits = false, plan?: string) {
  const result = record(payload);
  const buckets = quotaBuckets(result);
  const ordinary = result?.ordinaryUsageAllowed;
  // A positive ordinary-use decision can supersede an obsolete premium bucket
  // after a reset or plan change, but cannot override a current spending lock.
  const rejected = record(buckets[failure.bucket]);
  const included = record(buckets.codex);
  const planChanged = ordinary === true && !!failure.plan && !!plan && failure.plan !== plan;
  const bucket = (failure.bucket === "premium" && (!rejected || ordinary === true && rejected.rateLimitReachedType)) ||
    (planChanged && !rejected)
    ? included : rejected;
  const spendBlocked = (limit: ReturnType<typeof record>) =>
    limit?.spendControlReached === true || record(limit?.individualLimit)?.reached === true;
  const unlocked = (limit: ReturnType<typeof record>) => !!limit && !limit.rateLimitReachedType && !spendBlocked(limit);
  if (!unlocked(bucket) || spendBlocked(included) || spendBlocked(rejected)) return false;
  if (failure.exhaustedWindows.some(key => !/^[\w-]+\/(primary|secondary)$/.test(key))) return false;
  const freshWindow = (window: unknown, requireReset: boolean) => {
    const reading = record(window);
    return typeof reading?.usedPercent === "number" && Number.isFinite(reading.usedPercent) &&
      reading.usedPercent >= 0 && reading.usedPercent < 100 &&
      ((!requireReset && reading.resetsAt == null) ||
        typeof reading.resetsAt === "number" && Number.isFinite(reading.resetsAt) && reading.resetsAt * 1000 > now);
  };
  if (ordinary !== true && ordinary !== false) return false;
  const paid = ordinary === false;
  const credits = record(bucket?.credits);
  if (paid && !(allowCredits && (credits?.unlimited === true || credits?.hasCredits === true))) return false;
  // Paid capacity may cover the rejected bucket's included allowance, never
  // a separate spend lock or an exhausted model-specific allowance.
  for (const id of new Set([failure.bucket, ...failure.exhaustedWindows.map(key => key.split("/")[0])])) {
    const limit = id === failure.bucket ? bucket : record(buckets[id]);
    if (!limit && planChanged) continue;
    if (!unlocked(limit)) return false;
    const valid = (value: unknown, required: boolean) => {
      if (!required && value == null) return true;
      if (paid && limit === bucket) {
        const w = record(value);
        return typeof w?.usedPercent === "number" && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 &&
          ((w.resetsAt == null && !required) || (typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt) && w.resetsAt * 1000 > now));
      }
      return freshWindow(value, required);
    };
    for (const name of ["primary", "secondary"]) {
      if (!valid(limit?.[name], !planChanged && failure.exhaustedWindows.includes(id + "/" + name))) return false;
    }
  }
  return true;
}

export async function currentQuota(account: CodexAccountBinding) {
  return withCodexAccount(account.id, async (client, binding, before) => {
    const quota = record(await client.requestConnected("account/rateLimits/read", null));
    const after = await readCodexAccount(client);
    if (after.origin !== before.origin || after.plan !== before.plan || after.account?.type !== "chatgpt" ||
        codexOwnerKey(after.workspace, after.user) !== binding.owner ||
        (quota?.accountId != null && quota.accountId !== before.workspace)) return;
    if (quota) return { quota, plan: after.plan, snapshot: after, checkedAt: Date.now() };
  }, account);
}

export async function verifyQuotaBeforeDispatch(account: CodexAccountBinding, failure: CodexQuotaFailure, allowCredits: boolean) {
  const reading = await currentQuota(account).catch(() => undefined);
  return !!reading && Date.now() - reading.checkedAt < 15_000 &&
    hasRecoveredQuota(reading.quota, failure, Date.now(), allowCredits, reading.plan);
}
