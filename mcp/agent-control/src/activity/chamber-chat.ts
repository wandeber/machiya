import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { isAbsolute, resolve } from "node:path";
import { json } from "node:stream/consumers";
import { label, record } from "./local.js";
import { sameNativePath } from "../core/paths.js";
import {
  observeOpenChamberNetworkFailure,
  openChamberFailure,
  type OpenChamberOperation
} from "../core/openchamber-diagnostics.js";

interface ChamberModel {
  id: string;
  label: string;
  provider: string;
  efforts?: string[];
  defaultEffort?: string;
}

interface ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

interface ChamberRequest {
  server?: string;
  directory?: string;
  expectedDirectory?: string;
  headers?: Record<string, string>;
  body?: object;
  retryOnDisconnect?: boolean;
  rawResponse?: boolean;
  failure: string;
  operation?: OpenChamberOperation;
}

const SESSION_ID = /^ses[a-zA-Z0-9_-]+$/;
const DEFAULT_VARIANT = "default";
const sending = new Set<string>();

function sameDirectory(left: string, right: string): boolean {
  if (!isAbsolute(left)) return false;
  const requested = resolve(left);
  const observed = resolve(right);
  if (sameNativePath(requested, observed)) return true;
  try {
    return realpathSync(requested) === realpathSync(observed);
  } catch {
    return false;
  }
}

function defaultServer() {
  const port = Number(process.env.AGENT_CONTROL_OPENCHAMBER_PORT ?? 57123);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("OpenChamber API disabled.");
  return `http://localhost:${port}/api`;
}

export async function chamberRequest(path: string, options: ChamberRequest): Promise<unknown> {
  let url: URL;
  try {
    url = new URL(path, `${(options.server ?? defaultServer()).replace(/\/+$/, "")}/`);
  } catch {
    if (options.operation) {
      throw openChamberFailure(options.failure, options.operation, "invalid_response");
    }
    throw new Error(options.failure);
  }
  if (options.directory) url.searchParams.set("directory", options.directory);
  const body = options.body && JSON.stringify(options.body);
  let failure: { cause: Parameters<typeof openChamberFailure>[2]; http_status?: number; network_code?: string } | undefined;

  for (let attempt = 0; attempt < (options.retryOnDisconnect ? 2 : 1); attempt++) {
    try {
      const response = await new Promise<IncomingMessage>((resolveResponse, reject) => {
        const outgoing = httpRequest(url, {
          // A direct connection ignores any proxy configured on the global HTTP agent.
          agent: false,
          method: body === undefined ? "GET" : "POST",
          headers: {
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...options.headers
          },
          signal: AbortSignal.timeout(5000)
        }, resolveResponse);
        outgoing.on("error", reject);
        outgoing.end(body);
      });
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        failure = { cause: "http_error", http_status: status };
        response.destroy();
        break;
      }
      if (status === 204) {
        response.resume();
        return;
      }
      let value: unknown;
      try {
        value = await json(response);
      } catch {
        failure = { cause: "invalid_response" };
        break;
      }
      const envelope = record(value);
      const location = record(envelope?.location);
      if (options.expectedDirectory && location && Object.hasOwn(location, "directory") &&
          (typeof location.directory !== "string" || !sameDirectory(location.directory, options.expectedDirectory))) {
        failure = { cause: "invalid_response" };
        break;
      }
      if (options.rawResponse && envelope) return envelope;
      if (envelope && Object.hasOwn(envelope, "data")) return envelope.data;
      failure = { cause: "invalid_response" };
      break;
    } catch (error) {
      // Only transport errors can retry a request with an idempotency ID.
      failure = observeOpenChamberNetworkFailure(error);
    }
  }
  if (options.operation) {
    throw openChamberFailure(options.failure, options.operation, failure?.cause ?? "network_failure", failure);
  }
  throw new Error(options.failure);
}

function modelKey(providerID: unknown, id: unknown): string | undefined {
  if (typeof providerID !== "string" || !providerID || providerID.includes("/") || typeof id !== "string" || !id) return;
  return `${providerID}/${id}`;
}

export async function chamberModels(
  directory?: string,
  server?: string,
  operation?: OpenChamberOperation
): Promise<ChamberModel[]> {
  const failure = "OpenChamber could not load its model catalog.";
  const rows = await chamberRequest("model", {
    directory, server, failure, operation, expectedDirectory: directory,
    // The server decodes the header, including paths outside the HTTP Latin-1 range.
    headers: directory ? { "x-opencode-directory": encodeURIComponent(directory) } : undefined
  });
  if (!Array.isArray(rows)) {
    throw operation
      ? openChamberFailure(failure, operation, "invalid_response")
      : new Error(failure);
  }

  const models = new Map<string, ChamberModel>();
  for (const row of rows) {
    const model = record(row);
    if (!model || model.enabled === false || (model.type !== undefined && model.type !== "chat")) continue;
    const provider = model.providerID;
    if (typeof provider !== "string") continue;
    const id = modelKey(provider, model.id);
    if (!id || models.has(id)) continue;
    const variants = Array.isArray(model.variants)
      ? model.variants.map(value => record(value)?.id).filter((value): value is string => typeof value === "string" && !!value)
      : [];
    models.set(id, {
      id,
      label: label(model.name) || String(model.id),
      provider,
      ...(variants.length ? { efforts: [...new Set([DEFAULT_VARIANT, ...variants])], defaultEffort: DEFAULT_VARIANT } : {})
    });
  }
  return [...models.values()];
}

function sessionInfo(value: unknown, sessionId: string) {
  const session = record(value);
  if (session?.id !== sessionId || typeof record(session.time)?.archived === "number") {
    throw new Error("OpenChamber returned an unavailable conversation.");
  }
  const model = record(session.model);
  const directory = record(session.location)?.directory;
  return {
    model: modelKey(model?.providerID, model?.id),
    variant: typeof model?.variant === "string" ? model.variant : DEFAULT_VARIANT,
    directory: typeof directory === "string" && isAbsolute(directory) ? directory : undefined
  };
}

export async function readChamberSession(sessionId: string, server?: string) {
  if (!SESSION_ID.test(sessionId)) throw new Error("Invalid OpenChamber conversation ID.");
  const session = await chamberRequest(`session/${sessionId}`, { server, failure: "OpenChamber could not load this conversation." });
  return { ...sessionInfo(session, sessionId), outcome: record(session)?.outcome, time: record(record(session)?.time) };
}

export async function chamberActive(server?: string, operation?: OpenChamberOperation) {
  const failure = "OpenChamber could not check whether the conversation is busy.";
  const active = record(await chamberRequest("session/active", { server, failure, operation }));
  if (!active) {
    throw operation
      ? openChamberFailure(failure, operation, "invalid_response")
      : new Error(failure);
  }
  return active;
}

async function isActive(sessionId: string, server?: string): Promise<boolean> {
  return Object.hasOwn(await chamberActive(server), sessionId);
}

export async function chamberSession(sessionId: string, server?: string): Promise<{
  model?: string;
  busy: boolean;
  directory?: string;
  effort?: string;
}> {
  if (!SESSION_ID.test(sessionId)) throw new Error("Invalid OpenChamber conversation ID.");
  const [session, active] = await Promise.all([readChamberSession(sessionId, server), isActive(sessionId, server)]);
  return { model: session.model, busy: active || sending.has(sessionId), directory: session.directory,
    effort: session.model ? session.variant : undefined };
}

export async function sendChamberChat(input: {
  sessionId?: string;
  directory: string;
  text: string;
  model: string;
  effort?: string;
  title?: string;
  server?: string;
  metadata?: Record<string, unknown>;
  files?: { uri: string; name: string }[];
  queueWhileBusy?: boolean;
  keepSettings?: boolean;
  requestId?: string;
}): Promise<{ sessionId: string }> {
  if (!input.text.trim()) throw new Error("An OpenChamber message cannot be empty.");
  if (!isAbsolute(input.directory)) throw new Error("Invalid OpenChamber project directory.");
  const separator = input.model.indexOf("/");
  if (separator <= 0 || separator === input.model.length - 1) throw new Error("Invalid OpenChamber model.");

  const directory = resolve(input.directory);
  const model: ModelRef = { providerID: input.model.slice(0, separator), id: input.model.slice(separator + 1), variant: input.effort };
  const sessionId = input.sessionId ?? `ses_${randomUUID()}`;
  if (!SESSION_ID.test(sessionId)) throw new Error("Invalid OpenChamber conversation ID.");
  if (sending.has(sessionId)) throw new Error("OpenChamber is already sending a message to this conversation.");

  sending.add(sessionId);
  try {
    let session;
    if (input.sessionId === undefined) {
      // V2 creation and prompt retries are idempotent when they reuse the same native ID.
      const created = await chamberRequest("session", {
        server: input.server,
        directory,
        body: { id: sessionId, title: input.title, model, location: { directory }, metadata: input.metadata },
        retryOnDisconnect: true,
        failure: "OpenChamber could not confirm that it created the conversation.",
        operation: "create_session"
      });
      try {
        session = sessionInfo(created, sessionId);
      } catch {
        throw openChamberFailure(
          "OpenChamber could not confirm that it created the conversation.",
          "create_session",
          "invalid_response"
        );
      }
      if (session.model !== input.model || session.variant !== (input.effort ?? DEFAULT_VARIANT)) {
        throw openChamberFailure(
          "OpenChamber could not confirm the new conversation model.",
          "create_session",
          "invalid_response"
        );
      }
    } else {
      session = await readChamberSession(sessionId, input.server);
    }
    if (!session.directory || !sameNativePath(resolve(session.directory), directory)) {
      throw openChamberFailure(
        "OpenChamber returned a conversation in a different project.",
        input.sessionId === undefined ? "create_session" : "send_prompt",
        "invalid_response"
      );
    }
    if (input.sessionId !== undefined) {
      const active = await isActive(sessionId, input.server);
      if (active && !input.queueWhileBusy) throw new Error("The OpenChamber conversation is busy.");
      // OpenCode sets model and effort at the session level. Omission retains
      // the current variant when the user's model selection has not changed.
      if (input.keepSettings && !session.model) throw new Error("OpenChamber could not verify the conversation model.");
      if (!input.keepSettings && (session.model !== input.model || (input.effort !== undefined && session.variant !== input.effort))) {
        if (active) throw new Error("The OpenChamber conversation is busy; cannot change its model.");
        await chamberRequest(`session/${sessionId}/model`, {
          server: input.server,
          directory,
          body: { model },
          failure: "OpenChamber could not select the conversation model."
        });
      }
    }

    const id = `msg_${input.requestId ?? randomUUID()}`;
    const failure = "OpenChamber could not confirm the message. Check the conversation before sending it again.";
    const receipt = record(await chamberRequest(`session/${sessionId}/prompt`, {
      server: input.server,
      directory,
      body: { id, text: input.text, delivery: "queue", files: input.files },
      // Coordinated follow-ups reconcile their receipt against the original
      // conversation. A closed socket may already have accepted the prompt.
      retryOnDisconnect: !input.keepSettings,
      failure,
      operation: "send_prompt"
    }));
    if (receipt?.id !== id || receipt.sessionID !== sessionId || receipt.type !== "user") {
      throw openChamberFailure(failure, "send_prompt", "invalid_response");
    }
    return { sessionId };
  } finally {
    sending.delete(sessionId);
  }
}
