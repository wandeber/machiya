import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { codexChatOptions, sendCodexChat } from "../src/activity/codex-chat.js";
import type { Observation } from "../src/activity/local.js";
import { hasRolloutWriter } from "../src/adapters/cli-writer.js";
import { defaultCodexControlSocket, existingCodexControlUrl } from "../src/adapters/codex-socket.js";

const rpc = vi.hoisted(() => vi.fn<(method: string, params: Record<string, unknown>) => unknown>());
const connected = vi.hoisted(() => vi.fn());
vi.mock("../src/adapters/codex-thread-adapter.js", () => ({ CodexAppServerClient: class {
  constructor(url: string) { connected(url); }
  async initialize() {}
  async requestConnected(method: string, params: Record<string, unknown>) { return rpc(method, params); }
  close() {}
} }));
vi.mock("../src/adapters/cli-writer.js", async importOriginal => ({
  ...await importOriginal<typeof import("../src/adapters/cli-writer.js")>(), hasRolloutWriter: vi.fn()
}));

const id = "01a00000-0000-7000-8000-000000000001";
const desktop: Observation = { id: `codex:${id}`, source: "codex", directory: "/workspace", state: "completed", name: "Existing thread", updatedAt: 0 };
const cli = { ...desktop, source: "codex-cli" as const };
const directThread = { id, cwd: desktop.directory, source: "vscode", originator: "Codex Desktop", modelProvider: "openai",
  model: "current", reasoningEffort: "low", status: { type: "idle" }, canAcceptDirectInput: true };
const nextModel = { id: "picker-id", model: "next", displayName: "Next", defaultReasoningEffort: "high",
  supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "medium" }] };
const writes = () => rpc.mock.calls.filter(([method]) => ["thread/resume", "turn/start", "turn/steer", "thread/queue/add", "thread/queue/start"].includes(method));

function server({ thread = directThread, afterCatalog = thread, sandbox = { type: "readOnly", networkAccess: false }, turnStatus = "completed" } = {}) {
  let listed = false;
  rpc.mockImplementation((method, params) => {
    switch (method) {
      case "thread/read": return { thread: listed ? afterCatalog : thread };
      case "model/list":
        listed = true;
        return params.cursor === "next-page" ? { data: [nextModel] }
          : { data: [{ ...nextModel, model: "hidden", hidden: true }], nextCursor: "next-page" };
      case "thread/turns/list": return { data: [{ status: turnStatus }] };
      case "thread/resume": return { thread: { ...thread, status: { type: "idle" }, canAcceptDirectInput: true }, approvalPolicy: "never", sandbox };
      case "thread/unsubscribe": return {};
      case "turn/start": return { turn: { id: "accepted-turn" } };
      default: throw new Error(`Unexpected method ${method}`);
    }
  });
}

let home: string;
function terminalCli() {
  const path = join(home, "sessions", `rollout-${id}.jsonl`);
  mkdirSync(join(home, "sessions"));
  writeFileSync(path, [
    { type: "session_meta", payload: { id, cwd: desktop.directory, model_provider: "openai", source: "exec" } },
    { type: "turn_context", payload: { model: "current", effort: "low", approval_policy: "never", sandbox_policy: { type: "read-only" } } },
    { type: "event_msg", payload: { type: "task_complete" } }
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  return { ...directThread, source: "exec", originator: "codex_exec", path, canAcceptDirectInput: false, status: { type: "notLoaded" } };
}

function secondaryCli() {
  const profile = join(realpathSync(home), "softec");
  const socket = defaultCodexControlSocket(profile);
  const path = join(profile, "sessions", "rollout.jsonl");
  mkdirSync(join(profile, "sessions"), { recursive: true });
  mkdirSync(join(profile, "app-server-control"));
  writeFileSync(socket, "Mock transport");
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id } }) + "\n");
  const item: Observation = { ...cli, id: `codex:${"f".repeat(32)}:${id}`, codexProfile: "Softec",
    codexOwner: { home: profile, threadId: id, rolloutPath: path } };
  return { item, socket, thread: { ...directThread, source: "cli", originator: "codex_cli", path } };
}

function desktopRollout() {
  const path = join(home, "sessions", "desktop.jsonl");
  mkdirSync(join(home, "sessions"));
  writeFileSync(path, JSON.stringify({ type: "session_meta", payload: { id, source: "vscode", originator: "Codex Desktop" } }) + "\n");
  mkdirSync(join(home, "app-server-control"));
  writeFileSync(defaultCodexControlSocket(home), "Mock transport");
  return path;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "codex-chat-"));
  vi.stubEnv("CODEX_HOME", home);
  vi.stubEnv("AGENT_CONTROL_HOME", home);
  rpc.mockReset();
  connected.mockClear();
  vi.mocked(hasRolloutWriter).mockReset().mockReturnValue(false);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

describe("standalone Codex chat", () => {
  it("offers the owning provider's options and sends to a directly addressable Desktop thread", async () => {
    server();
    await expect(codexChatOptions(desktop)).resolves.toEqual({ model: "current", effort: "low", models: [
      { id: "next", label: "Next", provider: "openai", efforts: ["high", "medium"], defaultEffort: "high" }
    ] });
    await sendCodexChat(desktop, { text: "Follow up", model: "next", effort: "medium" });
    expect(writes()).toEqual([["turn/start", { threadId: id, clientUserMessageId: expect.any(String),
      input: [{ type: "text", text: "Follow up", text_elements: [] }], model: "next", effort: "medium" }]]);
  });

  it("keeps an unloaded Desktop thread read-only without local Desktop evidence", async () => {
    server({ thread: { ...directThread, status: { type: "notLoaded" }, canAcceptDirectInput: false } });
    await expect(codexChatOptions(desktop)).resolves.toMatchObject({ models: [], reason: expect.stringContaining("Codex Desktop") });
    await expect(sendCodexChat(desktop, { text: "Follow up" })).rejects.toThrow("Codex Desktop");
    expect(writes()).toEqual([]);
  });

  it("sends to the active Desktop turn with an exact turn precondition and keeps approvals separate", async () => {
    const path = desktopRollout();
    const item = { ...desktop, desktopThreadId: id, state: "working" as const, workRevision: "live:inProgress" };
    const activeFlags: string[] = [];
    const thread = { ...directThread, path, status: { type: "active", activeFlags } };
    rpc.mockImplementation((method, params) => {
      if (method === "thread/read") return { thread };
      if (method === "thread/turns/list") return { data: [{ id: "live", status: "inProgress" }] };
      if (method === "turn/steer") return { turnId: params.expectedTurnId };
      throw new Error(method);
    });
    const send = (target: Observation) => sendCodexChat(target, { text: "One detail" }, { desktopChat: true });
    await expect(send({ ...item, workRevision: "other:inProgress" })).rejects.toThrow("busy");
    await expect(send(item)).resolves.toMatchObject({ id: item.id, turnId: "live" });
    activeFlags.push("waitingOnApproval");
    await expect(send(item)).rejects.toThrow("busy");
    expect(writes()).toEqual([["turn/steer", { threadId: id, expectedTurnId: "live", clientUserMessageId: expect.any(String),
      input: [{ type: "text", text: "One detail", text_elements: [] }] }]]);
  });

  it("does not replay a queued message if the queue returns an unrelated receipt", async () => {
    const thread = { ...directThread, path: desktopRollout(), status: { type: "notLoaded" }, canAcceptDirectInput: null };
    rpc.mockImplementation((method, params) => {
      if (method === "thread/read") return { thread };
      if (method === "thread/queue/list") return { data: [] };
      if (method === "thread/queue/add") return { queuedSubmission: { id: "previous", input: params.input, clientUserMessageId: "other" } };
      throw new Error(method);
    });
    await expect(sendCodexChat({ ...desktop, desktopThreadId: id }, { text: "Once" }, { desktopChat: true }))
      .rejects.toThrow("did not confirm");
    expect(writes().map(([method]) => method)).toEqual(["thread/queue/add"]);
  });

  it("keeps a follow-up behind pending Desktop input even if an office-linked thread becomes idle", async () => {
    const item = { ...desktop, parentId: "control:office", desktopThreadId: id };
    const thread = { ...directThread, path: desktopRollout() };
    rpc.mockImplementation((method, params) => {
      if (method === "thread/read") return { thread };
      if (method === "thread/queue/list") return { data: [{ id: "first" }] };
      if (method === "thread/queue/add") return { queuedSubmission: { ...params, id: "second" } };
      throw new Error(method);
    });
    const route = { desktopChat: true };
    await expect(codexChatOptions(item, route)).resolves.toMatchObject({ queued: true, models: [] });
    await expect(sendCodexChat(item, { text: "Next" }, route)).resolves.toMatchObject({ queued: true });
    expect(writes().map(([method]) => method)).toEqual(["thread/queue/add"]);
  });

  it("rejects a server thread with another working directory", async () => {
    server({ thread: { ...directThread, cwd: "/different-workspace" } });
    await expect(sendCodexChat(desktop, { text: "Follow up" })).rejects.toThrow("identity and working directory");
    expect(writes()).toEqual([]);
  });

  it("rechecks an unloaded daemon's stale working directory using a queue-only client before dispatch", async () => {
    vi.stubEnv("AGENT_CONTROL_CODEX_CLI_BIN", process.execPath);
    const item = { ...desktop, desktopThreadId: id };
    const thread = { ...directThread, path: desktopRollout(), status: { type: "notLoaded" }, canAcceptDirectInput: null };
    rpc.mockImplementation((method, params) => {
      if (method === "thread/read") return { thread: connected.mock.calls.at(-1)?.[0] === "stdio://" ? thread : { ...thread, cwd: "/old" } };
      if (method === "thread/queue/list") return { data: [] };
      if (method === "thread/queue/add") return { queuedSubmission: { ...params, id: "queued" } };
      throw new Error(method);
    });
    await expect(sendCodexChat(item, { text: "Hello" }, { desktopChat: true })).resolves.toMatchObject({ queued: true });
    await expect(sendCodexChat({ ...item, directory: "/unrelated" }, { text: "Rejected" }, { desktopChat: true }))
      .rejects.toThrow("identity and working directory");
    expect(writes().map(([method]) => method)).toEqual(["thread/queue/add"]);
  });

  it.each([{ model: "unknown" }, { model: "next", effort: "unsupported" }])("rejects unlisted overrides %o at send time", async overrides => {
    server();
    await expect(sendCodexChat(desktop, { text: "Follow up", ...overrides })).rejects.toMatchObject({ reason: "validation" });
    expect(writes()).toEqual([]);
  });

  it("blocks a thread which became busy after options were read", async () => {
    server({ afterCatalog: { ...directThread, status: { type: "active" } } });
    await expect(sendCodexChat(desktop, { text: "Follow up", model: "next" })).rejects.toThrow("busy");
    expect(writes()).toEqual([]);
  });

  it("continues a verified terminal CLI session with its current settings", async () => {
    server({ thread: terminalCli() });
    await sendCodexChat(cli, { text: "Follow up" });
    expect(writes()).toEqual([
      ["thread/resume", { threadId: id, cwd: cli.directory, modelProvider: "openai", model: "current", excludeTurns: true, config: { model_reasoning_effort: "low" } }],
      ["turn/start", { threadId: id, clientUserMessageId: expect.any(String), input: [{ type: "text", text: "Follow up", text_elements: [] }] }]
    ]);
  });

  it("does not resume a terminal CLI session whose rollout still has a writer", async () => {
    server({ thread: terminalCli() });
    vi.mocked(hasRolloutWriter).mockReturnValue(true);
    await expect(codexChatOptions(cli)).resolves.toMatchObject({ reason: expect.stringContaining("busy") });
    await expect(sendCodexChat(cli, { text: "Follow up" })).rejects.toThrow("busy");
    expect(writes()).toEqual([]);
  });

  it("withholds the prompt if the resumed CLI would have different access", async () => {
    server({ thread: terminalCli(), sandbox: { type: "readOnly", networkAccess: true } });
    await expect(sendCodexChat(cli, { text: "Follow up" })).rejects.toThrow("original permissions");
    expect(writes().map(([method]) => method)).toEqual(["thread/resume"]);
  });

  it("uses only the secondary home's existing app server and sends to its verified rollout", async () => {
    const { item, socket, thread } = secondaryCli();
    server({ thread });
    const options = await codexChatOptions(item);
    expect(options.model).toBe("current");
    expect(options.reason).toBeUndefined();
    await sendCodexChat(item, { text: "Follow up" });
    expect(connected.mock.calls).toEqual([[existingCodexControlUrl(socket)], [existingCodexControlUrl(socket)]]);
    expect(writes()).toEqual([["turn/start", { threadId: id, clientUserMessageId: expect.any(String),
      input: [{ type: "text", text: "Follow up", text_elements: [] }] }]]);
  });

  it("rejects a matching UUID and working directory from another home's rollout", async () => {
    const { item, thread } = secondaryCli();
    server({ thread: { ...thread, path: terminalCli().path } });
    await expect(codexChatOptions(item)).resolves.toMatchObject({ models: [], reason: expect.stringContaining("reply route") });
    await expect(sendCodexChat(item, { text: "Follow up" })).rejects.toThrow("reply route");
    expect(writes()).toEqual([]);
  });

  it("does not offer CLI input for a Desktop-tagged exec in a secondary home", async () => {
    const { item } = secondaryCli();
    const desktopExec: Observation = { ...item, source: "codex" };
    await expect(codexChatOptions(desktopExec)).resolves.toMatchObject({ reason: expect.stringContaining("original Codex client") });
    await expect(sendCodexChat(desktopExec, { text: "Follow up" })).rejects.toThrow("original Codex client");
    expect(connected).not.toHaveBeenCalled();
  });

  it("does not fall back to the service socket or resume an unloaded secondary CLI", async () => {
    const { item, socket, thread } = secondaryCli();
    server({ thread: { ...thread, status: { type: "notLoaded" }, canAcceptDirectInput: false } });
    await expect(codexChatOptions(item)).resolves.toMatchObject({ models: [], reason: expect.stringContaining("CLI profile") });
    await expect(sendCodexChat(item, { text: "Follow up" })).rejects.toThrow("reply route");
    expect(rpc.mock.calls.every(([method]) => method === "thread/read")).toBe(true);
    expect(writes()).toEqual([]);
    rmSync(socket);
    connected.mockClear();
    await expect(codexChatOptions(item)).resolves.toMatchObject({ reason: expect.stringContaining("reply route") });
    await expect(sendCodexChat(item, { text: "Follow up" })).rejects.toThrow("reply route");
    expect(connected).not.toHaveBeenCalled();
  });
});
