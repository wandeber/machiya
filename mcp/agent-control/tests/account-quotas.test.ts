import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { collectNativeCodexQuotas, collectCodexQuota, collectConnectedProviderQuotas, collectQuotaMeters } from "../src/usage/quotas.js";
import { groupCodexQuotaReadings, type CodexQuotaReading } from "../src/usage/codex-quota-accounts.js";

const reset = "2026-12-17T00:00:00.000Z";
const resetMs = Date.parse(reset);

function isolateHome() {
  // Keep the full socket path within the Unix socket address length limit.
  const home = mkdtempSync("/tmp/acq-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("CODEX_HOME", undefined);
  vi.stubEnv("AGENT_CONTROL_HOME", join(home, "control"));
  vi.stubEnv("AGENT_CONTROL_CODEX_CLI_BIN", join(home, "no-cli-fixture"));
  return home;
}

async function serveQuotas(routes: Record<string, unknown>, observePath?: (path: string) => void, catalogFailure?: number) {
  const server = createServer((request, response) => {
    if (request.url) observePath?.(request.url);
    if (catalogFailure && request.url === "/api/quota/providers") {
      response.writeHead(catalogFailure).end();
      return;
    }
    if (request.method !== "GET" || !request.url || !Object.hasOwn(routes, request.url)) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(routes[request.url]));
  }).listen(0, "localhost");
  await once(server, "listening");
  vi.stubEnv("AGENT_CONTROL_OPENCHAMBER_PORT", String((server.address() as AddressInfo).port));
  return server;
}

function serveGoQuota(data: unknown) {
  return serveQuotas({ "/api/experimental/usage/limits": { data } });
}

afterEach(() => vi.unstubAllEnvs());

const chatgptAccount = { type: "chatgpt", planType: "pro", email: "private@example.test" };

async function serveCodexAccountUpdate(nextAccount: typeof chatgptAccount,
  update: { authMode: string | null; planType: string | null } = { authMode: "chatgpt", planType: "pro" },
  rateLimits: Record<string, unknown> = {
    accountId: "private-workspace",
    rateLimits: { primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: resetMs / 1000 } },
    rateLimitsByLimitId: { codex: {
      primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: resetMs / 1000 },
      secondary: { usedPercent: 45, windowDurationMins: 10_080, resetsAt: resetMs / 1000 }
    } },
    rateLimitResetCredits: {
      availableCount: 3,
      credits: [
        { id: "private-reset-one", resetType: "codexRateLimits", status: "available", expiresAt: resetMs / 1000 + 3600,
          grantedAt: resetMs / 1000, title: "private title", description: "private description" },
        { id: "private-reset-two", resetType: "unknown", status: "available", expiresAt: null,
          grantedAt: resetMs / 1000, title: null, description: null },
        { id: "private-reset-three", resetType: "codexRateLimits", status: "redeeming", expiresAt: resetMs / 1000 + 7200,
          grantedAt: resetMs / 1000, title: "private title", description: "private description" }
      ]
    }
  }) {
  const home = isolateHome();
  const directory = join(home, ".codex/app-server-control");
  mkdirSync(directory, { recursive: true });
  const socketServer = createServer().listen(join(directory, "app-server-control.sock"));
  const websocket = new WebSocketServer({ server: socketServer });
  websocket.on("connection", client => {
    let account = chatgptAccount;
    client.on("message", raw => {
      const { id, method, params } = JSON.parse(String(raw));
      if (id === undefined) return;
      const results: Record<string, unknown> = {
        initialize: {},
        "account/read": params?.refreshToken === false ? { account,
          workspaceRouting: { chatgptAccountId: "private-workspace", backendOrigin: "https://example.test" },
          userId: "private-user" } : {},
        "account/rateLimits/read": rateLimits
      };
      if (method === "account/rateLimits/read") {
        account = nextAccount;
        client.send(JSON.stringify({ method: "account/updated", params: update }));
      }
      client.send(JSON.stringify({ id, result: results[method] }));
    });
  });
  await once(socketServer, "listening");
  return async () => {
    for (const client of websocket.clients) client.terminate();
    await new Promise<void>(resolve => socketServer.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  };
}

it.runIf(process.platform !== "win32")("accepts a late update for the same Codex account and keeps account identifiers private", async () => {
  const closeSocket = await serveCodexAccountUpdate(chatgptAccount);
  const goServer = await serveGoQuota({ workspace: { id: "private-workspace" },
    go: { rolling: { percent: 35.5, resetsAt: resetMs }, weekly: { resetsAt: resetMs } }, budgets: [] });
  try {
    const quotas = await collectQuotaMeters();
    expect(quotas).toMatchObject([
      { provider: "openai", status: "available", plan: "Pro", windows: [
        { label: "5-hour", unit: "%", percent: 0, percentKind: "used", resetsAt: reset },
        { label: "Weekly", unit: "%", percent: 45, percentKind: "used", resetsAt: reset }
      ], bankedResets: { availableCount: 3, expirations: [new Date(resetMs + 3_600_000).toISOString(), null] } },
      { provider: "opencode-go", status: "partial", windows: [
        { label: "5-hour rolling", unit: "%", percent: 35.5, percentKind: "used", resetsAt: reset },
        { label: "Weekly", unit: "%", resetsAt: reset }
      ] },
      { provider: "github-copilot", status: "unavailable", windows: [] }
    ]);
    expect(quotas[1].windows[1]).not.toHaveProperty("percent");
    const result = JSON.stringify(quotas);
    expect(result).not.toContain("private");
    expect(result).not.toContain("description");
  } finally {
    await closeSocket();
    await new Promise<void>(resolve => goServer.close(() => resolve()));
  }
});

it.skipIf(process.platform === "win32").each([
  { change: "the active owner changes on the same plan", account: { ...chatgptAccount, email: "other-private@example.test" },
    update: { authMode: "chatgpt", planType: "pro" } },
  { change: "the active plan changes", account: { ...chatgptAccount, planType: "plus" },
    update: { authMode: "chatgpt", planType: "plus" } },
  { change: "a signout occurs before the same owner is restored", account: chatgptAccount,
    update: { authMode: null, planType: null } }
])("discards quota results when $change", async ({ account, update }) => {
  const closeSocket = await serveCodexAccountUpdate(account, update);
  try {
    expect(await collectCodexQuota()).toMatchObject({
      provider: "openai", status: "unavailable", windows: [], note: expect.stringContaining("account changed")
    });
  } finally {
    await closeSocket();
  }
});

it.runIf(process.platform !== "win32")("reads the default, environment, and arbitrary configured profiles without returning their homes or emails", async () => {
  const home = isolateHome();
  const personal = join(home, ".codex");
  const configured = join(home, "profile-site-42");
  const environment = join(home, "environment-profile");
  const duplicate = join(home, "profile-alias");
  const command = join(home, "codex-fixture");
  for (const dir of [personal, configured, environment, join(home, "control")]) mkdirSync(dir);
  symlinkSync(configured, duplicate);
  writeFileSync(join(home, "control", "codex-cli-profiles.json"), JSON.stringify({ version: 1, profiles: [
    { id: "site-42", label: "Site 42", home: configured }, { id: "alias", label: "Duplicate", home: duplicate }
  ] }));
  writeFileSync(command, `#!${process.execPath}
const readline = require("node:readline");
const profile = require("node:path").basename(process.env.CODEX_HOME);
const configured = profile === "profile-site-42";
const percent = profile === "environment-profile" ? 81 : configured ? 23 : 0;
if (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY) process.exit(1);
readline.createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id == null) return;
  const results = {
    initialize: {},
    "account/read": params?.refreshToken === false ? { account: { type: "chatgpt", planType: configured ? "team" : "pro", email: "private@example.test" } } : {},
    "account/rateLimits/read": { rateLimits: { primary: { usedPercent: percent, windowDurationMins: 300, resetsAt: ${resetMs / 1000} } } }
  };
  if (!Object.hasOwn(results, method)) process.exit(1);
  console.log(JSON.stringify({ id, result: results[method] }));
});
`, { mode: 0o700 });
  vi.stubEnv("AGENT_CONTROL_CODEX_CLI_BIN", command);
  vi.stubEnv("CODEX_HOME", environment);
  vi.stubEnv("OPENAI_API_KEY", "inherited-test-credential");
  try {
    const meters = (await collectNativeCodexQuotas()).filter(meter => meter.harness === "codex-cli");
    expect(meters).toMatchObject([
      { id: "codex-cli:site-42", harness: "codex-cli", accountLabel: "Site 42", plan: "Team", status: "available", windows: [{ percent: 23 }] },
      { id: "codex-cli:environment", harness: "codex-cli", accountLabel: "p•••@example.test", plan: "Pro", status: "available", windows: [{ percent: 81 }] },
      { id: "codex-cli:default", harness: "codex-cli", accountLabel: "p•••@example.test", plan: "Pro", status: "available", windows: [{ percent: 0 }] }
    ]);
    const result = JSON.stringify(meters);
    for (const value of [home, "private@example.test", "inherited-test-credential"]) expect(result).not.toContain(value);
    vi.stubEnv("AGENT_CONTROL_DESKTOP_CLI_HOME", environment);
    vi.stubEnv("CODEX_HOME", personal);
    const desktopCliMeters = (await collectNativeCodexQuotas()).filter(meter => meter.harness === "codex-cli");
    expect(desktopCliMeters).toEqual(meters);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

it("keeps the most restrictive comparable quota, includes other available windows, and preserves distinct owners or resets", () => {
  const owner = { origin: "https://example.test", workspace: "workspace-id", plan: "pro", email: "private@example.test" };
  const desktopWindow = { label: "Weekly", unit: "%", percent: 60, percentKind: "remaining", resetsAt: reset } as const;
  const reading = (id: string, harness: "codex" | "codex-cli", windows: NonNullable<CodexQuotaReading["windows"]>): CodexQuotaReading => ({
    owner, windows, meter: { id, harness, source: harness, provider: "openai", status: windows.length ? "available" : "unavailable",
      windows: windows.map(item => item.window) }
  });
  const desktop = reading("desktop", "codex", [{ window: desktopWindow, comparisonKey: "weekly-a" }]);
  const cli = reading("cli", "codex-cli", [
    { window: { ...desktopWindow, percent: 75, percentKind: "used" }, comparisonKey: "weekly-a" },
    { window: { ...desktopWindow, percent: 1, resetsAt: "2026-12-24T00:00:00.000Z" }, comparisonKey: "weekly-b" },
    { window: { ...desktopWindow, label: "5-hour" }, comparisonKey: "five-hour" }
  ]);
  const empty = { ...reading("offline", "codex-cli", []), configuredLabel: "My allowance" };
  const other = { ...cli, owner: { ...owner, workspace: "other-workspace" }, meter: { ...cli.meter, id: "other" } };
  const [grouped, separate] = groupCodexQuotaReadings([desktop, cli, empty, other]);
  expect(grouped).toMatchObject({ accountLabel: "My allowance", status: "available", sources: [
    { harness: "codex", status: "available" }, { harness: "codex-cli", status: "available" }, { harness: "codex-cli", status: "unavailable" }
  ], windows: [
    { percent: 75, percentKind: "used", resetsAt: reset }, { percent: 1, resetsAt: "2026-12-24T00:00:00.000Z" }, { label: "5-hour" }
  ] });
  expect(separate.id).toBe("other");
  expect(JSON.stringify(grouped)).not.toMatch(/private@example\.test|workspace-id/);
  const sharedWorkspace = { ...owner, plan: "team" };
  expect(groupCodexQuotaReadings([{ ...desktop, owner: sharedWorkspace }, { ...cli, owner: sharedWorkspace }])).toHaveLength(2);
  expect(groupCodexQuotaReadings([{ ...desktop, owner: { ...owner, user: "user-a" } },
    { ...cli, owner: { ...owner, user: "user-b" } }])).toHaveLength(2);
});

it("keeps one coherent banked reset reading per shared account", () => {
  const owner = { origin: "https://example.test", workspace: "workspace-id", plan: "pro", email: "private@example.test" };
  const reading = (id: string, harness: "codex" | "codex-cli", bankedResets?: CodexQuotaReading["meter"]["bankedResets"]): CodexQuotaReading => ({
    owner, meter: { id, harness, source: harness, provider: "openai", status: "available", windows: [],
      ...(bankedResets ? { bankedResets } : {}) }
  });
  const detailed: NonNullable<CodexQuotaReading["meter"]["bankedResets"]> = {
    availableCount: 2, expirations: [reset, null]
  };
  expect(groupCodexQuotaReadings([reading("desktop", "codex", { availableCount: 2 }), reading("cli", "codex-cli", detailed)])[0].bankedResets)
    .toEqual(detailed);
  expect(groupCodexQuotaReadings([reading("desktop", "codex"), reading("cli", "codex-cli", { availableCount: 0, expirations: [] })])[0].bankedResets)
    .toEqual({ availableCount: 0, expirations: [] });
  expect(groupCodexQuotaReadings([reading("desktop", "codex", { availableCount: 1 }), reading("cli", "codex-cli", detailed)])[0])
    .not.toHaveProperty("bankedResets");
  const conflicting = { availableCount: 2, expirations: [reset, reset] };
  expect(groupCodexQuotaReadings([reading("desktop", "codex", conflicting), reading("cli", "codex-cli", detailed)])[0].bankedResets)
    .toEqual({ availableCount: 2 });
});

it.runIf(process.platform !== "win32")("keeps an explicit zero without usage windows and rejects reset data for another workspace", async () => {
  const closeSocket = await serveCodexAccountUpdate(chatgptAccount, { authMode: "chatgpt", planType: "pro" }, {
    accountId: "private-workspace", rateLimitResetCredits: { availableCount: 0, credits: [] }
  });
  try {
    expect(await collectCodexQuota()).toMatchObject({
      status: "partial", windows: [], bankedResets: { availableCount: 0, expirations: [] }
    });
  } finally {
    await closeSocket();
  }
  const closeMismatch = await serveCodexAccountUpdate(chatgptAccount, { authMode: "chatgpt", planType: "pro" }, {
    accountId: "other-workspace", rateLimitResetCredits: { availableCount: 1 },
    rateLimits: { primary: { windowDurationMins: 300, usedPercent: 12, resetsAt: resetMs / 1000 } }
  });
  try {
    const mismatched = await collectCodexQuota();
    expect(mismatched).not.toHaveProperty("bankedResets");
    expect(mismatched.windows).toEqual([]);
  } finally {
    await closeMismatch();
  }
});

it.runIf(process.platform !== "win32")("reports a disconnected socket and a signed-out workspace without counters", async () => {
  const home = isolateHome();
  const goServer = await serveGoQuota(null);
  try {
    const [codex, go] = await collectQuotaMeters();
    expect(codex).toMatchObject({ status: "unavailable", windows: [], note: expect.stringContaining("socket") });
    expect(go).toMatchObject({ status: "unavailable", windows: [], note: expect.stringContaining("no signed-in Console workspace") });
  } finally {
    await new Promise<void>(resolve => goServer.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});

it("reads the active OpenChamber providers, preserving partial fields without mixing Go workspaces", async () => {
  const copilot = "github-copilot";
  const go = "opencode-go";
  const server = await serveQuotas({
    "/api/quota/providers": { providers: [copilot, go, "github-copilot-addon", copilot, "codex", "claude"] },
    "/api/quota/accounts/usage?providers=codex,github-copilot,opencode-go,claude": { accounts: [
      { providerId: copilot, integrationId: copilot, id: "private-copilot-id", label: "Example login", status: "unsupported", reading: null }
    ] },
    "/api/quota/github-copilot": {
      providerId: copilot, ok: true, configured: true, planLabel: "Copilot Business",
      usage: { windows: { premium_interactions: { usedPercent: null, remainingPercent: null, creditsUsed: 39.5, resetAt: resetMs } } }
    },
    "/api/quota/opencode-go": {
      providerId: go, ok: true, configured: true, accountLabel: "private OpenCode account",
      usage: { windows: {
        weekly: { usedPercent: 0, remainingPercent: 100, resetAt: resetMs },
        monthly: { remainingPercent: 0, resetAt: reset },
        credits_balance: { valueLabel: "$50" }
      } }
    },
    "/api/quota/claude": {
      providerId: "claude", ok: true, configured: true,
      usage: { windows: { "5h": { usedPercent: 12, resetAt: reset } } }
    },
    "/api/quota/codex": {
      providerId: "codex", ok: true, configured: true, usage: { windows: { "5h": { usedPercent: 10, resetAt: resetMs } } }
    },
    "/api/quota/github-copilot-addon": {
      providerId: "github-copilot-addon", ok: true, configured: true,
      usage: { windows: { premium_interactions: { usedPercent: 20, resetAt: resetMs } } }
    },
    "/api/experimental/usage/limits": { data: { workspace: {}, go: { rolling: { percent: 45, resetsAt: resetMs } } } }
  });
  try {
    const meters = await collectConnectedProviderQuotas();
    expect(meters).toMatchObject([
      { provider: go, source: "OpenChamber GET /api/quota/opencode-go", accountLabel: "Active OpenChamber connection",
        note: expect.stringContaining("5-hour"), status: "partial", windows: [
          { label: "Weekly", percent: 100, percentKind: "remaining", resetsAt: reset },
          { label: "Monthly", percent: 0, percentKind: "remaining", resetsAt: reset }
        ] },
      { provider: copilot, source: "OpenChamber GET /api/quota/github-copilot", accountLabel: "Active OpenChamber connection",
        plan: "Business", status: "partial", windows: [{ label: "AI Credits", unit: "AI credits", used: 39.5, resetsAt: reset }],
        unattributedAccounts: [{ label: "Example login", note: expect.stringContaining("does not have a current quota reading") }] },
      { provider: "claude", providerLabel: "Claude", status: "available", windows: [
        { label: "5-hour", unit: "%", percent: 12, percentKind: "used", resetsAt: reset }
      ] }
    ]);
    const visible = JSON.parse(JSON.stringify(meters));
    expect(visible[1].windows[0]).not.toHaveProperty("percent");
    expect(visible[1].windows[0]).not.toHaveProperty("limit");
    expect(JSON.stringify(visible)).not.toContain("private");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("keeps separately metered Copilot logins as distinct account readings", async () => {
  const provider = "github-copilot";
  const account = (label: string, creditsUsed: number) => ({
    providerId: provider, integrationId: provider, id: label, label, status: "fresh",
    reading: { usage: { windows: { premium_interactions: { creditsUsed, resetAt: reset } } } }
  });
  const server = await serveQuotas({
    "/api/quota/providers": { providers: [provider] },
    "/api/quota/accounts/usage?providers=codex,github-copilot,opencode-go": { accounts: [account("Studio A", 12), account("Studio B", 27)] },
    "/api/quota/github-copilot": { providerId: provider, configured: true, ok: true,
      usage: { windows: { premium_interactions: { creditsUsed: 12, resetAt: reset } } } }
  });
  try {
    const meters = (await collectConnectedProviderQuotas()).filter(meter => meter.provider === provider);
    expect(meters).toMatchObject([
      { accountLabel: "Studio A", windows: [{ used: 12 }] },
      { accountLabel: "Studio B", windows: [{ used: 27 }] },
    ]);
    expect(meters.map(meter => meter.unattributedAccounts)).toEqual([undefined, undefined]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it.each([true, false])("does not read the Console fallback when OpenChamber lists Go and reports ok=%s without windows", async ok => {
  const go = "opencode-go";
  const paths: string[] = [];
  const server = await serveQuotas({
    "/api/quota/providers": { providers: [go] },
    "/api/quota/opencode-go": { providerId: go, ok, configured: true, usage: { windows: {} } },
    "/api/experimental/usage/limits": { data: { workspace: {}, go: { rolling: { percent: 45, resetsAt: resetMs } } } }
  }, path => paths.push(path));
  try {
    const [quota] = await collectConnectedProviderQuotas();
    expect(quota).toMatchObject({ provider: go, source: "OpenChamber GET /api/quota/opencode-go", status: "unavailable", windows: [] });
    expect(paths).not.toContain("/api/experimental/usage/limits");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("keeps a catalog outage unavailable instead of using a different Console workspace", async () => {
  const paths: string[] = [];
  const server = await serveQuotas({
    "/api/experimental/usage/limits": { data: { workspace: {}, go: { rolling: { percent: 45, resetsAt: resetMs } } } }
  }, path => paths.push(path), 503);
  try {
    const [go] = await collectConnectedProviderQuotas();
    expect(go).toMatchObject({ provider: "opencode-go", source: "OpenChamber GET /api/quota/opencode-go", status: "unavailable", windows: [] });
    expect(paths).toContain("/api/quota/providers");
    expect(paths).not.toContain("/api/experimental/usage/limits");
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it("keeps the saved OpenChamber Codex accounts distinct from the local Codex quota", async () => {
  const paths: string[] = [];
  const server = await serveQuotas({
    "/api/quota/providers": { providers: ["codex", "github-copilot", "claude"] },
    "/api/quota/accounts/usage?providers=codex,github-copilot,opencode-go,claude": { accounts: [
      { providerId: "codex", integrationId: "openai", id: "private-a", label: "Studio", status: "fresh",
        reading: { usage: { windows: { weekly: { remainingPercent: 75, resetAt: reset } } } } },
      { providerId: "codex", integrationId: "openai", id: "private-b", label: "private@example.test", status: "unsupported", reading: null },
      { providerId: "claude", integrationId: "anthropic", id: "private-c", label: "Workshop", status: "fresh",
        reading: { usage: { windows: { weekly: { remainingPercent: 37, resetAt: reset } } } } }
    ] },
    "/api/quota/github-copilot": { providerId: "github-copilot", configured: true, ok: true,
      usage: { windows: { premium_interactions: { valueLabel: "Unlimited" } } } },
    "/api/quota/codex": { providerId: "codex", configured: true, ok: true, usage: { windows: {} } }
  }, path => paths.push(path));
  try {
    const meters = await collectConnectedProviderQuotas();
    const codex = meters.filter(meter => meter.provider === "openai");
    expect(codex).toMatchObject([
      { harness: "openchamber", accountLabel: "Studio", status: "available", windows: [{ label: "Weekly", percent: 75 }] },
      { harness: "openchamber", accountLabel: "Account 2", status: "unavailable", windows: [] }
    ]);
    expect(codex[0].id).not.toEqual(codex[1].id);
    expect(JSON.stringify(codex)).not.toContain("private");
    expect(paths).not.toContain("/api/quota/codex");
    expect(meters.find(meter => meter.provider === "github-copilot")?.windows).toMatchObject([{ unlimited: true }]);
    expect(meters.find(meter => meter.provider === "claude")).toMatchObject({ accountLabel: "Workshop", windows: [{ percent: 37 }] });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});


it.skipIf(process.platform === "win32").each([
  { summary: null, expected: undefined },
  { summary: { availableCount: -1 }, expected: undefined },
  { summary: { availableCount: 2, credits: null }, expected: { availableCount: 2 } },
  { summary: { availableCount: 4, credits: [
    { id: "one", status: "available", expiresAt: resetMs / 1000 },
    { id: "one", status: "available", expiresAt: resetMs / 1000 },
    { id: "used", status: "redeemed", expiresAt: null },
    { id: "invalid", status: "available", expiresAt: resetMs }
  ] }, expected: { availableCount: 4, expirations: [reset] } }
])("preserves the provider count with missing or malformed credit details ($#)", async ({ summary, expected }) => {
  const closeSocket = await serveCodexAccountUpdate(chatgptAccount, undefined, {
    accountId: "private-workspace", rateLimitResetCredits: summary
  });
  try {
    expect((await collectCodexQuota()).bankedResets).toEqual(expected);
  } finally { await closeSocket(); }
});
