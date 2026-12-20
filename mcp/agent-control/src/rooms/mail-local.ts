import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import type { LocalMailSource } from "./mail-types.js";

const execFileAsync = promisify(execFile);
export const localMailSources = ["apple-mail", "outlook"] as const;
const bundleIds: Record<LocalMailSource, string> = {
  "apple-mail": "com.apple.mail",
  outlook: "com.microsoft.Outlook",
};

type LocalRequest = { mode: "authorize" | "list" } | { mode: "message"; accountId: string; messageId: string; offset?: number };
const mailboxSchema = z.object({
  id: z.string().min(1), label: z.string(),
  messages: z.array(z.object({
    id: z.string().min(1), subject: z.string(), sender: z.string(), receivedAt: z.string().datetime(),
    unread: z.boolean().nullable(),
  })).max(30),
});
const responseSchema = z.union([
  z.object({ authorized: z.literal(true) }),
  z.object({ mailboxes: z.array(mailboxSchema).max(12) }),
  z.object({ text: z.string().nullable(), truncated: z.boolean().optional(), nextOffset: z.number().int().positive().optional() }),
]);
export type LocalMailbox = z.infer<typeof mailboxSchema>;
export type LocalMailResult = z.infer<typeof responseSchema>;

export class LocalMailError extends Error {}

export async function readLocalMailbox(source: LocalMailSource, request: LocalRequest, signal: AbortSignal): Promise<LocalMailResult> {
  const name = source === "apple-mail" ? "Apple Mail" : "Outlook for Mac";
  if (process.platform !== "darwin") throw new LocalMailError("Local Mail connections require macOS.");
  let result: unknown;
  try {
    const { stdout } = await execFileAsync("/usr/bin/osascript",
      ["-l", "JavaScript", "-e", readScript, bundleIds[source], JSON.stringify(request)],
      { signal, timeout: request.mode === "authorize" ? 60_000 : 12_000, maxBuffer: 1_000_000 });
    result = JSON.parse(stdout);
  } catch {
    throw new LocalMailError(`${name} did not respond to the read-only request.`);
  }
  switch (z.object({ error: z.string() }).safeParse(result).data?.error) {
    case "not-running": throw new LocalMailError(`Open ${name} before connecting or refreshing.`);
    case "permission": throw new LocalMailError(`Allow Machiya to read ${name} in macOS Automation settings, then reconnect.`);
    case "unsupported": throw new LocalMailError(source === "outlook"
      ? "This Outlook for Mac configuration does not expose a scriptable Inbox. Connect its Microsoft account directly."
      : "Apple Mail does not currently expose its Inbox.");
    case "missing-message": throw new LocalMailError("This message is no longer in the available Inbox.");
  }
  const parsed = responseSchema.safeParse(result);
  if (!parsed.success) throw new LocalMailError(`${name} returned unavailable Inbox data.`);
  return parsed.data;
}

// Only fixed application bundle IDs and read commands reach this helper. The permission preflight
// never prompts during polling. Use the existing process address so reading cannot launch a client.
const readScript = String.raw`
ObjC.import("AppKit");
ObjC.import("CoreServices");
ObjC.import("ScriptingBridge");
ObjC.bindFunction("AEDeterminePermissionToAutomateTarget", ["int", ["void*", "unsigned int", "unsigned int", "bool"]]);

function output(value) { return JSON.stringify(value); }
function present(value) { return value != null && !value.isNil(); }
function read(get, fallback) {
  try {
    const value = get();
    return value == null ? fallback : value;
  } catch (_) { return fallback; }
}
function string(value, limit) {
  if (!value) return "";
  const js = typeof value === "string" ? value : ObjC.unwrap(value);
  return typeof js === "string" ? js.slice(0, limit) : "";
}
function identifier(value) {
  return typeof value === "number" && value > 0 ? String(value) : string(value, 500);
}
function recent(array) {
  if (!present(array)) throw Error("No mail collection");
  const count = array.count;
  if (!Number.isSafeInteger(count)) throw Error("No mail collection count");
  // The dictionaries don't expose a portable received-date sort. Sample both ends of the Inbox
  // sequence, which clients may expose in either chronological order.
  const indexes = Array.from({ length: Math.min(count, 30) }, (_, index) =>
    count <= 30 || index < 15 ? index : count - (30 - index));
  return indexes.map(index => array.objectAtIndex(index));
}
function mailbox(id, label, box) { return { id, label, box }; }
function appleMail(app) {
  const inbox = app.inbox;
  if (!present(inbox)) throw Error("Inbox not available");
  const children = inbox.mailboxes;
  const count = Math.min(children.count, 12);
  if (!count) {
    const account = read(() => inbox.account, null);
    const id = read(() => identifier(account.id), "");
    return [mailbox(id || "inbox", read(() => string(account.name, 240), "") || "Apple Mail Inbox", inbox)];
  }
  const byId = new Map();
  for (let index = 0; index < count; index++) {
    const box = children.objectAtIndex(index);
    const account = read(() => box.account, null);
    const id = read(() => identifier(account.id), "");
    if (id) byId.set(id, mailbox(id, read(() => string(account.name, 240), "") || "Apple Mail Inbox", box));
  }
  return byId.size ? [...byId.values()] : [mailbox("inbox", "Apple Mail Inbox", inbox)];
}
function outlookMail(app) {
  const byId = new Map();
  for (const kind of ["exchangeAccounts", "imapAccounts", "popAccounts"]) {
    const accounts = app[kind];
    const count = read(() => Math.min(accounts.count, 12 - byId.size), 0);
    for (let index = 0; index < count; index++) {
      const account = accounts.objectAtIndex(index);
      const id = read(() => identifier(account.id), "");
      const box = read(() => account.inbox, null);
      if (id && present(box)) byId.set(id, mailbox(id, read(() => string(account.name, 240), "") || "Outlook Inbox", box));
    }
  }
  if (byId.size) return [...byId.values()];
  if (!present(app.inbox)) throw Error("Inbox not available");
  return [mailbox("inbox", "Outlook Inbox", app.inbox)];
}
function summaries(box, apple) {
  return recent(box.messages).flatMap(message => read(() => {
    const id = identifier(message.id);
    const date = apple ? message.dateReceived : message.timeReceived;
    if (!id || !present(date)) return [];
    const receivedAt = new Date(date.timeIntervalSince1970 * 1000).toISOString();
    const status = read(() => apple ? message.readStatus : message.isRead, null);
    const unread = typeof status === "boolean" ? !status : null;
    const sender = read(() => {
      const value = message.sender;
      if (apple) return string(value, 500);
      const address = present(value) ? ObjC.deepUnwrap(value) : null;
      return string(address && (address.name || address.address), 500);
    }, "");
    return [{ id, sender, subject: read(() => string(message.subject, 500), ""), receivedAt, unread }];
  }, [])).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
}
function bodyText(box, messageId, apple, offset) {
  if (!/^\d+$/.test(messageId)) return { error: "missing-message" };
  const id = Number(messageId);
  if (!Number.isSafeInteger(id) || id < 1) return { error: "missing-message" };
  const message = box.messages.objectWithID($(id));
  if (identifier(message.id) !== messageId) return { error: "missing-message" };
  let value = apple ? message.content : message.plainTextContent;
  if (apple && typeof value !== "string" && present(value) && value.respondsToSelector("get")) value = value.get;
  const text = typeof value === "string" ? value : ObjC.unwrap(value);
  if (typeof text !== "string") return { text: null };
  let end = offset + 40000;
  const tail = text.charCodeAt(end - 1);
  if (end < text.length && tail >= 0xd800 && tail <= 0xdbff) end--;
  return text.length > end
    ? { text: text.slice(offset, end), truncated: true, nextOffset: end }
    : { text: text.slice(offset), truncated: false };
}
function run(argv) {
  const [bundle, payload] = argv;
  const request = JSON.parse(payload);
  const apple = bundle === "com.apple.mail";
  if (!apple && bundle !== "com.microsoft.Outlook") return output({ error: "unsupported" });
  const targets = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(bundle);
  if (targets.count !== 1) return output({ error: targets.count === 0 ? "not-running" : "unsupported" });
  const pid = targets.firstObject.processIdentifier;
  const target = $.NSAppleEventDescriptor.descriptorWithProcessIdentifier(pid);
  const ask = request.mode === "authorize";
  const allowed = $.AEDeterminePermissionToAutomateTarget(target.aeDesc, 0x636f7265, 0x67657464, ask);
  if (allowed !== 0) return output({ error: allowed === -600 ? "not-running" : "permission" });
  try {
    const app = $.SBApplication.applicationWithProcessIdentifier(pid);
    if (!present(app) || !app.isRunning) return output({ error: "unsupported" });
    // kAEWaitReply | kAENeverInteract. All subsequent operations are read-only.
    app.setSendMode(0x13);
    app.setTimeout(180);
    const folders = (apple ? appleMail : outlookMail)(app);
    if (ask) {
      // Check the Inbox collection too: some Outlook versions declare terms but reject reads.
      if (!folders.length || !present(folders[0].box.messages) || !Number.isSafeInteger(folders[0].box.messages.count)) {
        return output({ error: "unsupported" });
      }
      return output({ authorized: true });
    }
    if (request.mode === "message") {
      const selected = folders.find(box => box.id === request.accountId);
      return output(selected ? bodyText(selected.box, request.messageId, apple, request.offset || 0) : { error: "missing-message" });
    }
    if (request.mode !== "list") return output({ error: "unsupported" });
    return output({ mailboxes: folders.map(({ id, label, box }) => ({ id, label, messages: summaries(box, apple) })) });
  } catch (_) {
    return output({ error: request.mode === "message" ? "missing-message" : "unsupported" });
  }
}
`;
