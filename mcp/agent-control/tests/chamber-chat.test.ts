import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { realpathSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { chamberModels, chamberSession, sendChamberChat } from "../src/activity/chamber-chat.js";
import { openChamberModels } from "../src/tools/openchamber-models.js";

const directory = resolve("projects", "research & tools 日本");
const sessionId = "ses_current";
const model = { providerID: "ollama", id: "local/qwen3.5:9b", variant: "high" };
const input = { directory, text: "Next step\nSecond line", model: "ollama/local/qwen3.5:9b" };
const session = { id: sessionId, location: { directory }, model };
let server: Server | undefined;

async function serve(handler: (request: IncomingMessage, response: ServerResponse) => unknown) {
  server = createServer(async (request, response) => {
    try {
      await handler(request, response);
      if (!response.headersSent && !response.destroyed) response.writeHead(404).end();
    } catch (error) {
      response.destroy(error as Error);
    }
  });
  const listener = server;
  await new Promise<void>(resolve => listener.listen(0, "localhost", resolve));
  vi.stubEnv("AGENT_CONTROL_OPENCHAMBER_PORT", String((listener.address() as AddressInfo).port));
}

afterEach(async () => {
  vi.unstubAllEnvs();
  if (!server) return;
  const listener = server;
  server = undefined;
  await new Promise<void>(resolve => {
    listener.close(() => resolve());
    listener.closeAllConnections();
  });
});

function json(response: ServerResponse, data: unknown, location?: { directory: string }) {
  response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data, ...(location ? { location } : {}) }));
}

async function body(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

test("lists available chat models by provider and exposes only selectable metadata", async () => {
  let requested: URL | undefined;
  let projectHeader: string | string[] | undefined;
  await serve((request, response) => {
    requested = new URL(request.url!, "http://localhost");
    projectHeader = request.headers["x-opencode-directory"];
    json(response, [
      { id: model.id, providerID: "ollama", name: "Local Qwen", enabled: true, settings: { apiKey: "secret" },
        variants: [{ id: "high", settings: { header: "secret" } }, { id: "low" }, { id: "high" }] },
      { id: model.id, providerID: "other", name: "Remote Qwen", enabled: true, type: "chat" },
      { id: model.id, providerID: "other", name: "Duplicate" },
      { id: "disabled", providerID: "other", enabled: false },
      { id: "image-generator", providerID: "other", type: "image" }
    ]);
  });

  await expect(chamberModels(directory)).resolves.toEqual([
    { id: input.model, label: "Local Qwen", provider: "ollama", efforts: ["default", "high", "low"], defaultEffort: "default" },
    { id: `other/${model.id}`, label: "Remote Qwen", provider: "other" }
  ]);
  expect(requested?.pathname).toBe("/api/model");
  expect(requested?.searchParams.get("directory")).toBe(directory);
  expect(projectHeader).toBe(encodeURIComponent(directory));
});

test("refuses a model catalog reported for a different project", async () => {
  await serve((_request, response) => {
    json(response, [], { directory: "/projects/other" });
  });

  await expect(chamberModels(directory)).rejects.toThrow("OpenChamber could not load its model catalog.");
});

test("exposes only selectable model metadata through the MCP operation", async () => {
  const repo = realpathSync(process.cwd());
  await serve((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    expect(url.searchParams.get("directory")).toBe(repo);
    expect(request.headers["x-opencode-directory"]).toBe(encodeURIComponent(repo));
    json(response, [
      { id: model.id, providerID: "ollama", name: "Local Qwen", enabled: true, settings: { apiKey: "secret" },
        variants: [{ id: "high", settings: { header: "secret" } }] }
    ], { directory: repo });
  });

  await expect(openChamberModels({ repo_dir: repo })).resolves.toEqual({
    repo_dir: repo,
    models: [{ provider: "ollama", id: input.model, display_name: "Local Qwen", reasoning_variants: ["default", "high"], default_reasoning_variant: "default" }],
    provider_availability: "listed_in_catalog",
    catalog_availability: "configured",
    account_availability: "unverified"
  });
});

test("requires an existing absolute project directory", async () => {
  await expect(openChamberModels({ repo_dir: "relative/project" })).rejects.toThrow("repo_dir must be an existing absolute directory.");
  await expect(openChamberModels({ repo_dir: resolve("missing-project-for-catalog-test") })).rejects.toThrow("repo_dir must be an existing absolute directory.");
});

test("returns only current model, effort, directory and activity for the exact existing session", async () => {
  await serve((request, response) => {
    if (request.url === `/api/session/${sessionId}`) json(response, { ...session, metadata: { sensitive: "value" } });
    if (request.url === "/api/session/active") json(response, { [sessionId]: { type: "running" }, ses_other: { type: "running" } });
  });

  await expect(chamberSession(sessionId)).resolves.toEqual({ model: input.model, effort: "high", busy: true, directory });
});

test("creates a chat with the chosen project and model, and reuses the message ID after a lost response", async () => {
  let created: Record<string, unknown> | undefined;
  let chatId = "";
  const admitted = new Map<string, string>();
  let attempts = 0;
  let promptDirectory: string | null = null;
  await serve(async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    if (request.method !== "POST") return;
    if (url.pathname === "/api/session") {
      created = await body(request);
      chatId = String(created?.id);
      return json(response, { id: chatId, location: created?.location, model: created?.model });
    }
    if (chatId && url.pathname === `/api/session/${chatId}/prompt`) {
      const prompt = await body(request);
      promptDirectory = url.searchParams.get("directory");
      admitted.set(prompt.id, prompt.text);
      if (++attempts === 1) return response.destroy();
      json(response, { id: prompt.id, sessionID: chatId, type: "user" });
    }
  });

  const result = await sendChamberChat({ ...input, title: "Test conversation", effort: "high" });

  expect(result.sessionId).toMatch(/^ses_/);
  expect(created).toEqual({ id: result.sessionId, title: "Test conversation", model, location: { directory } });
  expect(promptDirectory).toBe(directory);
  expect(attempts).toBe(2);
  expect([...admitted]).toEqual([[expect.stringMatching(/^msg_/), input.text]]);
});

test("sends a follow-up to the existing session using the selected model and effort", async () => {
  let selected = model;
  let delivered: { text: string; selected: typeof model } | undefined;
  await serve(async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    if (request.method === "GET" && url.pathname === `/api/session/${sessionId}`) return json(response, session);
    if (request.method === "GET" && url.pathname === "/api/session/active") return json(response, {});
    if (request.method !== "POST" || url.searchParams.get("directory") !== directory) return;
    if (url.pathname === `/api/session/${sessionId}/model`) {
      selected = (await body(request)).model;
      return response.writeHead(204).end();
    }
    if (url.pathname === `/api/session/${sessionId}/prompt`) {
      const prompt = await body(request);
      delivered = { text: prompt.text, selected };
      json(response, { id: prompt.id, sessionID: sessionId, type: "user" });
    }
  });

  await expect(sendChamberChat({ ...input, sessionId, model: `other/${model.id}`, effort: "low" })).resolves.toEqual({ sessionId });

  expect(delivered).toEqual({ text: input.text, selected: { providerID: "other", id: model.id, variant: "low" } });
});

test("rejects a prompt receipt for a different session and keeps the configured variant when effort is omitted", async () => {
  let delivered = false;
  await serve(async (request, response) => {
    const url = new URL(request.url!, "http://localhost");
    if (request.method === "GET" && url.pathname === `/api/session/${sessionId}`) return json(response, session);
    if (request.method === "GET" && url.pathname === "/api/session/active") return json(response, {});
    if (request.method === "POST" && url.pathname === `/api/session/${sessionId}/prompt`) {
      delivered = true;
      const prompt = await body(request);
      json(response, { id: prompt.id, sessionID: "ses_other", type: "user" });
    }
  });

  await expect(sendChamberChat({ ...input, sessionId })).rejects.toThrow("could not confirm the message");
  expect(delivered).toBe(true);
});

test.each([
  { name: "another session ID", details: { ...session, id: "ses_other" }, active: {}, error: "unavailable conversation" },
  { name: "another project", details: { ...session, location: { directory: "/projects/other" } }, active: {}, error: "different project" },
  { name: "a busy session", details: session, active: { [sessionId]: { type: "running" } }, error: "conversation is busy" }
])("refuses to write when OpenChamber reports $name", async ({ details, active, error }) => {
  const writes: string[] = [];
  await serve((request, response) => {
    if (request.method === "POST") writes.push(request.url!);
    if (request.url === `/api/session/${sessionId}`) json(response, details);
    if (request.url === "/api/session/active") json(response, active);
  });

  await expect(sendChamberChat({ ...input, sessionId, effort: "low" })).rejects.toThrow(error);
  expect(writes).toEqual([]);
});

test("rejects redirects without following them or exposing the response body", async () => {
  const paths: string[] = [];
  await serve((request, response) => {
    paths.push(request.url!);
    if (request.url === "/api/model") response.writeHead(307, { location: "/forwarded" }).end("provider secret");
  });

  await expect(chamberModels()).rejects.toThrow("OpenChamber could not load its model catalog.");
  expect(paths).toEqual(["/api/model"]);
});
