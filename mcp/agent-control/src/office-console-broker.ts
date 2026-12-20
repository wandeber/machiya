import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, realpathSync, unlinkSync } from "node:fs";
import { createServer, request, type IncomingMessage, type RequestListener, type Server } from "node:http";
import { request as secureRequest, type Server as SecureServer } from "node:https";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { defaultStatePath } from "./core/paths.js";
import {
  officeDestinationSchema, type OfficeDestination, type resolveOfficeDestination,
} from "./office-console-destinations.js";
import type { MailConsoleIntent, OfficeConsoleTarget } from "./office-console-protocol.js";
import { mailDestinationSchema, type MailDestination, type MailResolution } from "./office-mail-destination.js";
import { inboxOperationSchema, inboxViewSchema, type InboxOperation, type InboxView } from "./office-inbox-protocol.js";
import { widgetOperationSchema, widgetResultSchema, type WidgetOperation, type WidgetResult } from "./office-widget-protocol.js";
import {
  discoverWindowsOfficeConsoles, listenWindowsOfficeConsole, windowsOfficeClientOptions, type WindowsOfficeEndpoint,
} from "./office-console-windows-ipc.js";

export const OFFICE_CONSOLE_POLL = "/api/control/office-console/poll";
const tabLifetime = 6_000;
const commandLifetime = 18_000;
const receiptWait = 4_000;
const mailReceiptWait = 14_000;
const maxPages = 128;

const pageIdentity = z.object({ tabId: z.string().uuid(), pageId: z.string().uuid() });
const receiptSchema = z.object({
  id: z.string().uuid(),
  status: z.enum(["applied", "unavailable"]),
  message: z.string().max(512).optional(),
  inbox: inboxViewSchema.optional(),
  widget: widgetResultSchema.optional(),
}).strict();
export const officeConsolePollSchema = pageIdentity.extend({
  visible: z.boolean(),
  focused: z.boolean(),
  desktop: z.boolean().optional(),
  inboxViewId: z.string().uuid().nullable().optional(),
  mailReaderId: z.string().uuid().optional(),
  receipt: receiptSchema.optional(),
}).strict();

const commandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("inbox"), operation: inboxOperationSchema }).strict(),
  z.object({ action: z.literal("widget"), operation: widgetOperationSchema }).strict(),
  z.object({ action: z.literal("open_mail"), destination: mailDestinationSchema }).strict(),
  z.object({ action: z.literal("navigate"), destination: officeDestinationSchema }).strict(),
  z.object({ action: z.literal("reload") }).strict(),
]);
const dispatchSchema = pageIdentity.extend({ command: commandSchema }).strict();
type Command = z.infer<typeof commandSchema>;
type Page = z.infer<typeof pageIdentity>;
type Poll = z.infer<typeof officeConsolePollSchema>;
type Receipt = z.infer<typeof receiptSchema>;
type Resolution = Awaited<ReturnType<typeof resolveOfficeDestination>>;
type BrowserCommand = {
  id: string;
  expiresAt: number;
} & ({ action: "navigate"; target: OfficeConsoleTarget } | { action: "reload" } | { action: "inbox"; operation: InboxOperation })
  | ({ action: "open_mail" } & MailConsoleIntent)
  | { id: string; expiresAt: number; action: "widget"; operation: WidgetOperation };
type Pending = { command: BrowserCommand; pageId: string; delivered: boolean; receipt?: Receipt };
type LivePage = Page & { visible: boolean; focused: boolean; desktop: boolean; expiresAt: number };

export type OfficeConsoleDispatchResult =
  | { status: "applied" | "unavailable" | "queued"; commandId: string; message?: string; inbox?: InboxView; widget?: WidgetResult; console?: "desktop" | "browser" }
  | { status: "no_console" | "ambiguous_console" | "busy" | "broker_unavailable"; message: string }
  | Exclude<Resolution, { target: OfficeConsoleTarget }>
  | Exclude<MailResolution, { target: MailConsoleIntent["target"] }>;

const missing = (): OfficeConsoleDispatchResult => ({
  status: "no_console", message: "No visible local Machiya console is connected. Open the console and try again.",
});
const unavailable = (): OfficeConsoleDispatchResult => ({
  status: "broker_unavailable", message: "The private local Office console connection is unavailable.",
});
const pageKey = ({ tabId, pageId }: Page) => tabId + "/" + pageId;

type UnixOfficeEndpoint = { type: "unix"; path: string; stale: boolean };
type OfficeEndpoint = UnixOfficeEndpoint | WindowsOfficeEndpoint;

function stateScope() {
  const statePath = defaultStatePath();
  if (statePath === ":memory:") throw new Error("The Office console requires a shared state file.");
  const canonical = process.platform === "win32" ? realpathSync.native(statePath) : realpathSync(statePath);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 24);
}

function unixRegistry(create: boolean): { directory: string; uid: number } {
  const uid = process.geteuid?.();
  if (uid === undefined) throw new Error("The Office console requires private local IPC.");
  // A fixed, short path accommodates the Unix socket path limit on macOS and Linux.
  const directory = join("/tmp", "agent-control-office-" + uid);
  if (create) {
    try { mkdirSync(directory, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o777) !== 0o700) {
    throw new Error("The Office console registry must be private and owned by the current user.");
  }
  return { directory, uid };
}

async function parseBody(message: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of message) {
    size += chunk.length;
    if (size > 16_384) throw new Error("The Office console IPC message exceeds its size limit.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function rpc(endpoint: OfficeEndpoint, operation: string, signal: AbortSignal, body?: unknown): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const options = { socketPath: endpoint.path, path: operation, method: body ? "POST" : "GET", signal, agent: false };
    const receive = (incoming: IncomingMessage) => {
      if (incoming.statusCode !== 200) { incoming.resume(); reject(new Error("The Office console refused the local request.")); }
      else void parseBody(incoming).then(resolve, reject);
    };
    const outgoing = endpoint.type === "windows"
      ? secureRequest({ ...options, ...windowsOfficeClientOptions(endpoint.key) }, receive)
      : request(options, receive);
    outgoing.on("error", reject);
    outgoing.end(body && JSON.stringify(body));
  });
}

function discoverUnixOfficeConsoles(scope: string): UnixOfficeEndpoint[] {
  const { directory, uid } = unixRegistry(false);
  return readdirSync(directory).filter(name => new RegExp(`^${scope}-[0-9a-f]{24}\\.sock$`).test(name)).flatMap(name => {
    const path = join(directory, name);
    try {
      const stat = lstatSync(path);
      return stat.isSocket() && stat.uid === uid ? [{ type: "unix", path, stale: Date.now() - stat.mtimeMs > 60_000 }] : [];
    } catch { return []; }
  });
}

/** Contact existing console servers for this state file without launching a browser or a server. */
export async function dispatchOfficeConsoleCommand(command: Command, signal?: AbortSignal, target?: "desktop" | "browser"): Promise<OfficeConsoleDispatchResult> {
  signal?.throwIfAborted();
  const input = commandSchema.parse(command);
  const consoleTarget = input.action === "open_mail" || input.action === "widget" ? "desktop" : target;
  let entries: OfficeEndpoint[];
  try {
    const scope = stateScope();
    entries = process.platform === "win32"
      ? await discoverWindowsOfficeConsoles(scope, signal)
      : discoverUnixOfficeConsoles(scope);
  } catch (error) {
    signal?.throwIfAborted();
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? missing() : unavailable();
  }
  const boundedSignal = (ms: number) => signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  const responses = await Promise.allSettled(entries.map(async endpoint => {
    try {
      const pages = await rpc(endpoint, "/consoles", boundedSignal(1_000)) as (Page & { focused: boolean; desktop?: boolean })[];
      // Older local servers only advertise browser tabs. Never fall back to another
      // console type when the operator explicitly names the desktop or the browser.
      return pages.filter(page => !consoleTarget || (page.desktop ? "desktop" : "browser") === consoleTarget)
        .map(page => ({ endpoint, ...page }));
    } catch (error) {
      // A killed process may leave a registry entry. Random per-server names are never reused.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ECONNREFUSED") {
        if (endpoint.stale) {
          try { unlinkSync(endpoint.type === "windows" ? endpoint.registration : endpoint.path); }
          catch { /* The owning server already cleaned up. */ }
        }
        return [];
      }
      throw error;
    }
  }));
  signal?.throwIfAborted();
  if (responses.some(result => result.status === "rejected")) return unavailable();
  const visible = responses.flatMap(result => result.status === "fulfilled" ? result.value : []);
  const focused = visible.filter(page => page.focused);
  const eligible = focused.length ? focused : visible;
  if (!eligible.length) return missing();
  if (eligible.length > 1) return {
    status: "ambiguous_console", message: "Several local Machiya consoles could receive the command. Specify desktop or browser, or focus one console and try again.",
  };
  const { endpoint, tabId, pageId } = eligible[0]!;
  try {
    return await rpc(endpoint, "/command", boundedSignal(input.action === "open_mail" ? 30_000 : 14_000),
      { tabId, pageId, command: input }) as OfficeConsoleDispatchResult;
  } catch {
    signal?.throwIfAborted();
    return unavailable();
  }
}

async function listenUnixOfficeConsole(scope: string, handle: RequestListener) {
  const { directory } = unixRegistry(true);
  const path = join(directory, `${scope}-${randomUUID().replaceAll("-", "").slice(0, 24)}.sock`);
  const listener = createServer(handle);
  await new Promise<void>((ready, failed) => {
    listener.once("error", failed);
    listener.listen(path, () => { listener.off("error", failed); ready(); });
  });
  return listener;
}

export class OfficeConsoleBroker {
  private readonly pages = new Map<string, LivePage>();
  private readonly pending = new Map<string, Pending>();
  private readonly resolving = new Set<string>();
  private listener?: Server | SecureServer;

  constructor(private readonly resolveDestination: (input: OfficeDestination) => Promise<Resolution>,
    private readonly desktopServer = false,
    private readonly isPending?: (operation: Exclude<InboxOperation, { op: "view" }>) => boolean,
    private readonly resolveMail?: (input: MailDestination) => Promise<MailResolution>) {}

  async start() {
    try {
      const scope = stateScope();
      const handle: RequestListener = (incoming, outgoing) => {
        const abort = new AbortController();
        outgoing.once("close", () => abort.abort());
        void this.handle(incoming, abort.signal).then(result => {
          if (!abort.signal.aborted) outgoing.end(JSON.stringify(result));
        }).catch(() => { if (!abort.signal.aborted) outgoing.end(JSON.stringify(unavailable())); });
      };
      const listener = process.platform === "win32"
        ? await listenWindowsOfficeConsole(scope, handle)
        : await listenUnixOfficeConsole(scope, handle);
      listener.unref();
      this.listener = listener;
    } catch { /* The regular office and chat APIs remain available without private IPC. */ }
  }

  close() {
    this.listener?.close();
    this.listener?.closeAllConnections();
    this.pages.clear();
    this.pending.clear();
  }

  poll(input: Poll): { command?: BrowserCommand } {
    const now = Date.now();
    this.prune(now);
    const key = pageKey(input);
    if (!this.pages.has(key) && this.pages.size >= maxPages) return {};
    this.pages.set(key, {
      tabId: input.tabId, pageId: input.pageId, visible: input.visible, focused: input.focused, expiresAt: now + tabLifetime,
      desktop: this.desktopServer && input.desktop === true,
    });
    const pending = this.pending.get(input.tabId);
    if (!pending || !input.visible) return {};
    const previousPage = pending.pageId;
    const samePage = input.pageId === previousPage;
    const reload = pending.command.action === "reload";
    const validReceiptPage = reload ? !samePage || input.receipt?.status === "unavailable" : samePage;
    if (pending.delivered && input.receipt?.id === pending.command.id &&
        validReceiptPage) {
      pending.receipt = pending.command.action === "inbox" && input.receipt.status === "applied" &&
        (!input.receipt.inbox || input.inboxViewId !== input.receipt.inbox.view_id)
        ? { id: input.receipt.id, status: "unavailable", message: "The inbox changed before confirmation. Inspect inbox_view again." }
        : pending.command.action === "open_mail" && input.receipt.status === "applied" && input.mailReaderId !== pending.command.id
        ? { id: input.receipt.id, status: "unavailable", message: "The Mail reader changed before the desktop confirmed the message." }
        : input.receipt;
      if (pending.command.action === "widget" && input.receipt.status === "applied") {
        const operation = pending.command.operation, result = input.receipt.widget;
        if (result?.widget !== operation.widget || result.operation !== operation.operation
          || (operation.operation === "mark_seen" && (result.operation !== "mark_seen" || result.message_id !== operation.message_id))) {
          pending.receipt = { id: input.receipt.id, status: "unavailable", message: "The desktop did not confirm the requested widget action." };
        }
      }
      this.pending.delete(input.tabId);
      if (reload && !samePage) this.pages.delete(pageKey({ tabId: input.tabId, pageId: previousPage }));
      return {};
    }
    // A duplicated or newly opened document must not inherit another page's command.
    if (!samePage) return {};
    if (pending.command.action === "inbox") {
      const { operation } = pending.command;
      const stale = operation.op !== "view" && (input.inboxViewId !== operation.view_id || !this.isPending?.(operation));
      if (!input.inboxViewId || stale) {
        pending.receipt = { id: pending.command.id, status: "unavailable", message: stale
          ? "The visible request changed or is no longer pending. Inspect inbox_view again."
          : "Open a pending request in the building or office inbox first." };
        this.pending.delete(input.tabId);
        return {};
      }
    }
    pending.delivered = true;
    return { command: pending.command };
  }

  private prune(now: number) {
    for (const [key, page] of this.pages) if (page.expiresAt <= now) this.pages.delete(key);
    for (const [tabId, pending] of this.pending) if (pending.command.expiresAt <= now) this.pending.delete(tabId);
  }

  private async handle(incoming: IncomingMessage, signal: AbortSignal) {
    this.prune(Date.now());
    if (incoming.method === "GET" && incoming.url === "/consoles") {
      return Array.from(this.pages.values()).filter(page => page.visible)
        .map(({ tabId, pageId, focused, desktop }) => ({ tabId, pageId, focused, desktop }));
    }
    if (incoming.method !== "POST" || incoming.url !== "/command") throw new Error("Unknown Office console IPC operation.");
    const { tabId, pageId, command } = dispatchSchema.parse(await parseBody(incoming));
    const key = pageKey({ tabId, pageId });
    if (!this.pages.get(key)?.visible) return missing();
    if ((command.action === "open_mail" || command.action === "widget") && !this.pages.get(key)?.desktop) return missing();
    if (command.action === "open_mail" && !this.resolveMail) return missing();
    if (this.pending.has(tabId) || this.resolving.has(tabId)) return {
      status: "busy", message: "The selected console already has a command in progress.",
    } satisfies OfficeConsoleDispatchResult;
    this.resolving.add(tabId);
    try {
      const destination = command.action === "navigate" ? await this.resolveDestination(command.destination) : undefined;
      if (destination && !("target" in destination)) return destination;
      const mail = command.action === "open_mail" ? await this.resolveMail!(command.destination) : undefined;
      if (mail && !("target" in mail)) return mail;
      signal.throwIfAborted();
      this.prune(Date.now());
      if (!this.pages.get(key)?.visible) return missing();
      const id = randomUUID();
      // Do not play, select or display private Mail content after a suspended window wakes.
      const confirmationWait = mail ? mailReceiptWait : receiptWait;
      const needsConfirmation = command.action === "inbox" || command.action === "widget" || !!mail;
      const expiresAt = Date.now() + (needsConfirmation ? confirmationWait : commandLifetime);
      const browserCommand: BrowserCommand = destination
        ? { id, expiresAt, action: "navigate", target: destination.target }
        : mail ? { id, expiresAt, action: "open_mail", target: mail.target }
        : command.action === "inbox" || command.action === "widget" ? { id, expiresAt, ...command }
        : { id, expiresAt, action: "reload" };
      const pending: Pending = { command: browserCommand, delivered: false, pageId };
      this.pending.set(tabId, pending);
      const waitUntil = Date.now() + confirmationWait;
      try {
        while (!pending.receipt && Date.now() < waitUntil) await delay(50, undefined, { signal });
      } catch (error) {
        if (this.pending.get(tabId) === pending) this.pending.delete(tabId);
        throw error;
      }
      if (pending.receipt) return {
        status: pending.receipt.status, commandId: id, message: pending.receipt.message,
        ...((command.action === "inbox" || mail) && {
          inbox: pending.receipt.inbox, console: this.pages.get(key)?.desktop ? "desktop" as const : "browser" as const
        }),
        ...(command.action === "widget" && { widget: pending.receipt.widget, console: "desktop" as const }),
      } satisfies OfficeConsoleDispatchResult;
      if (needsConfirmation) {
        if (this.pending.get(tabId) === pending) this.pending.delete(tabId);
        return { status: "unavailable", commandId: id, message: mail
          ? "The desktop did not confirm that the Mail reader displayed the message."
          : command.action === "widget" ? "The desktop did not confirm the widget action. Inspect its pending items before retrying."
          : "No visible confirmation. Check inbox_view before retrying." };
      }
      return {
        status: "queued", commandId: id, message: "The command is queued. The console has not confirmed that it applied it.",
      } satisfies OfficeConsoleDispatchResult;
    } finally { this.resolving.delete(tabId); }
  }
}
