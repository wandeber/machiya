import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { OpenCodeServerAdapter } from "../src/adapters/opencode-server-adapter.js";
import { ManualAdapter } from "../src/adapters/manual-adapter.js";
import { AdapterRegistry } from "../src/adapters/registry.js";
import { AgentController } from "../src/core/controller.js";
import { ControllerError } from "../src/core/errors.js";
import { SqliteStore } from "../src/storage/sqlite-store.js";
import { launchWorkerTool } from "../src/tools/launch.js";

const chamberActiveMock = vi.hoisted(() => vi.fn());
vi.mock("../src/activity/chamber-chat.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/activity/chamber-chat.js")>();
  return { ...actual, chamberActive: chamberActiveMock };
});

let directory: string;
let store: SqliteStore;
let controller: AgentController;

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}

async function launchFailure(serverUrl: string): Promise<ControllerError> {
  try {
    await launchWorkerTool(controller, {
      backend: "opencode-server",
      title: "Diagnostic worker",
      prompt: "Run the focused task.",
      repo_dir: directory,
      model: "provider/model",
      server: serverUrl,
      watch: false
    });
  } catch (error) {
    if (error instanceof ControllerError) return error;
    throw error;
  }
  throw new Error("Expected worker launch to fail.");
}

function expectRetrievableFailure(failure: ControllerError, agentId: string) {
  const agent = controller.getAgent(agentId);
  expect(agent).toMatchObject({ status: "failed", failure_reason: failure.reason });
  const event = controller.listEvents({ agentId, type: "agent.failed", limit: 1 })[0];
  expect(event).toBeDefined();
  expect(event?.payload).toMatchObject({
    error: failure.message,
    reason: failure.reason,
    details: { diagnostic: failure.details.diagnostic }
  });
  return event!;
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "agent-control-launch-diagnostics-"));
  mkdirSync(join(directory, "repo"));
  vi.stubEnv("AGENT_CONTROL_ADMIN_KEY", "test-admin-key");
  vi.stubEnv("AGENT_CONTROL_HOME", join(directory, "home"));
  store = new SqliteStore(join(directory, "state.sqlite"));
  const registry = new AdapterRegistry();
  registry.register(new OpenCodeServerAdapter());
  registry.register(new ManualAdapter());
  controller = new AgentController(store, registry);
});

afterEach(async () => {
  await controller.dispose();
  store.close();
  chamberActiveMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

test("worker_launch preserves the agent and reports an OpenChamber server network code", async () => {
  const serverUrl = "http://openchamber.test";
  const networkError = Object.assign(new Error("private socket detail"), {
    code: "ECONNREFUSED",
    cause: { code: "ECONNREFUSED", message: "another private detail" }
  });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(networkError));
  chamberActiveMock.mockRejectedValue(networkError);
  const failure = await launchFailure(serverUrl);
  const diagnostic = failure.details.diagnostic as Record<string, unknown>;

  expect(failure).toMatchObject({ reason: "backend_unavailable" });
  expect(diagnostic).toMatchObject({
    stage: "backend_start",
    backend: "opencode-server",
    operation: "check_server",
    cause: "connection_refused",
    network_code: "ECONNREFUSED"
  });
  expect(String(diagnostic.advice)).toContain("Start the OpenChamber server");
  expect(typeof failure.details.agent_id).toBe("string");
  expect(JSON.stringify({ message: failure.message, details: failure.details })).not.toMatch(
    /openchamber\.test|private socket detail|another private detail/
  );
  const event = expectRetrievableFailure(failure, String(failure.details.agent_id));
  expect(JSON.stringify(event)).not.toMatch(/openchamber\.test|private socket detail|another private detail/);
});

test("worker_launch identifies session creation and retains only the HTTP status and fixed advice", async () => {
  const serverUrl = "http://openchamber.test";
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(jsonResponse({}))
    .mockResolvedValueOnce(new Response("provider credential response-secret", { status: 503 })));
  const failure = await launchFailure(serverUrl);
  const diagnostic = failure.details.diagnostic as Record<string, unknown>;

  expect(failure).toMatchObject({ reason: "tool_error" });
  expect(diagnostic).toMatchObject({
    operation: "create_session",
    cause: "http_error",
    http_status: 503
  });
  expect(String(diagnostic.advice)).toContain("OpenChamber server logs");
  expect(JSON.stringify({ message: failure.message, details: failure.details })).not.toContain("response-secret");
  const event = expectRetrievableFailure(failure, String(failure.details.agent_id));
  expect(JSON.stringify(event)).not.toContain("response-secret");
});

test("worker_launch identifies prompt dispatch without copying response text into errors or events", async () => {
  const sessionId = "ses_diagnostic";
  const serverUrl = "http://openchamber.test";
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(jsonResponse({}))
    .mockResolvedValueOnce(jsonResponse({ id: sessionId }))
    .mockResolvedValueOnce(new Response("prompt response-secret", { status: 429 })));
  const failure = await launchFailure(serverUrl);
  const diagnostic = failure.details.diagnostic as Record<string, unknown>;

  expect(diagnostic).toMatchObject({
    operation: "send_prompt",
    cause: "http_error",
    http_status: 429
  });
  expect(String(diagnostic.advice)).toContain("before retrying");
  expect(JSON.stringify({ message: failure.message, details: failure.details })).not.toContain("response-secret");
  const event = expectRetrievableFailure(failure, String(failure.details.agent_id));
  expect(JSON.stringify(event)).not.toContain("response-secret");
});

test("a failed discovery fallback does not hide authentication failure on the requested endpoint", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("private", { status: 401 })));
  chamberActiveMock.mockRejectedValue(new Error("fallback unavailable"));
  const failure = await launchFailure("http://openchamber.test");
  expect(failure).toMatchObject({ reason: "auth_required", details: {
    diagnostic: { operation: "check_server", http_status: 401 }
  } });
  expectRetrievableFailure(failure, String(failure.details.agent_id));
});
