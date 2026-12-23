import { randomUUID } from "node:crypto";
import { existsSync, renameSync, unlinkSync, writeFileSync } from "node:fs";

/** Switch the owner of the MCP listener without allowing two launchd jobs to
 * share the same port. Keep a recoverable copy of the retired job's plist. */
export async function switchLaunchAgent({ from, to, fromPlist, toPlist, backup, contents, registered, stop, start, verify, beforeStop }) {
  if (!existsSync(fromPlist) || existsSync(toPlist) || existsSync(backup) || registered(to)) {
    throw new Error("Conflicting Machiya service migration state; no launch agents were changed.");
  }
  const stage = `${toPlist}.staged-${randomUUID()}`;
  const wasRegistered = registered(from);
  writeFileSync(stage, contents, { flag: "wx", mode: 0o600 });
  try {
    await beforeStop?.();
    if (wasRegistered) await stop(from);
    if (registered(from)) throw new Error("The previous Machiya service is still registered.");
    renameSync(fromPlist, backup);
    renameSync(stage, toPlist);
    await start(toPlist);
    await verify(to);
  } catch (error) {
    try {
      if (registered(to)) await stop(to);
      if (registered(to)) throw new Error("The replacement service did not retire.");
      if (existsSync(toPlist)) renameSync(toPlist, `${toPlist}.failed-${randomUUID()}`);
      if (existsSync(backup) && !existsSync(fromPlist)) renameSync(backup, fromPlist);
      if (wasRegistered && !registered(from)) {
        await start(fromPlist);
        await verify(from);
      }
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "Machiya service migration and rollback failed; inspect the retained plists.");
    }
    throw error;
  } finally {
    if (existsSync(stage)) unlinkSync(stage);
  }
}
