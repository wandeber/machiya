import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { defaultCodexControlSocket, existingCodexControlUrl } from "../adapters/codex-socket.js";
import { record } from "../activity/local.js";
import { CodexAppServerClient } from "../adapters/codex-thread-adapter.js";
import { findCodexExecutable, findExecutable } from "../core/executables.js";
import { cliEnvironment, codexCliProfiles, readCodexQuotaConfiguration } from "./codex-cli-profiles.js";
import { groupCodexQuotaReadings, type CodexQuotaOwner, type CodexQuotaReading } from "./codex-quota-accounts.js";
import { collectConnectedProviderQuotas } from "./openchamber-quotas.js";
import type { BankedResets, QuotaMeter, QuotaWindow } from "./types.js";

export { collectConnectedProviderQuotas };

const CODEX = { id: "codex-account", provider: "openai", source: "Codex app-server account/rateLimits/read",
  harness: "codex", activeAccount: true } as const;
const CODEX_PLANS = new Map([
  ["free", "Free"], ["go", "Go"], ["plus", "Plus"], ["pro", "Pro"], ["prolite", "Pro Lite"],
  ["team", "Team"], ["business", "Business"], ["enterprise", "Enterprise"], ["edu", "Edu"]
]);
type CodexMeter = Pick<QuotaMeter, "id" | "provider" | "source" | "accountLabel" | "activeAccount" | "plan">
  & { harness: "codex" | "codex-cli" };
function unavailable(meter: CodexMeter, note: string): CodexQuotaReading {
  return { meter: { ...meter, status: "unavailable", windows: [], note } };
}

function percentUsed(label: string, value: unknown, reset: unknown, resetUnit: number): QuotaWindow | undefined {
  const percent = typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const date = typeof reset === "number" && reset > 0 ? new Date(reset * resetUnit) : undefined;
  const resetsAt = date && Number.isFinite(date.valueOf()) ? date.toISOString() : undefined;
  if (percent === undefined && !resetsAt) return;
  return { label, unit: "%", ...(percent === undefined ? {} : { percent, percentKind: "used" }), resetsAt };
}

function codexWindowName(minutes: unknown, fallback: string): string {
  if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes <= 0) return fallback;
  if (minutes === 7 * 24 * 60) return "Weekly";
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

function codexWindowReadings(payload: unknown): NonNullable<CodexQuotaReading["windows"]> {
  const result = record(payload);
  const byId = record(result?.rateLimitsByLimitId);
  // The legacy snapshot repeats one bucket from the keyed response.
  const buckets = byId && Object.keys(byId).length ? Object.entries(byId) : [["codex", result?.rateLimits]];
  return buckets.flatMap(([bucketId, value], index) => {
    const bucket = record(value);
    return (["primary", "secondary"] as const).flatMap(name => {
      const meter = record(bucket?.[name]);
      if (!meter) return [];
      const duration = codexWindowName(meter.windowDurationMins, name === "primary" ? "Primary" : "Secondary");
      const window = percentUsed(bucketId === "codex" ? duration : `Additional limit ${index + 1} · ${duration}`,
        meter.usedPercent, meter.resetsAt, 1000);
      if (!window) return [];
      const comparisonKey = window.resetsAt && typeof meter.windowDurationMins === "number"
        && Number.isSafeInteger(meter.windowDurationMins) && meter.windowDurationMins > 0
        ? JSON.stringify([bucketId, name, meter.windowDurationMins, window.resetsAt]) : undefined;
      return [{ window, comparisonKey }];
    });
  });
}

export async function readCodexAccount(client: CodexAppServerClient) {
  const result = record(await client.requestConnected("account/read", { refreshToken: false }));
  const account = record(result?.account);
  const routing = record(result?.workspaceRouting);
  const user = identityValue(result?.userId);
  const workspace = identityValue(routing?.chatgptAccountId);
  const plan = identityValue(account?.planType);
  const email = identityValue(account?.email);
  const origin = routingOrigin(routing?.backendOrigin);
  const owner: CodexQuotaOwner | undefined = origin && workspace && plan && account?.type === "chatgpt"
    ? { origin, workspace, plan, user, email } : undefined;
  return { account, owner, user, workspace, origin, plan, email };
}

function maskedEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  const address = /^([a-z0-9])[^@\s]*@([a-z0-9.-]{1,60})$/i.exec(value);
  return address ? `${address[1]}•••@${address[2]}` : undefined;
}

function identityValue(value: unknown): string | undefined {
  return typeof value === "string" && /^[^\s\u0000-\u001f\u007f]{1,512}$/u.test(value) ? value : undefined;
}

function codexBankedResets(payload: unknown, workspace: string | undefined): BankedResets | undefined {
  const result = record(payload);
  const suppliedAccountId = result?.accountId;
  if (suppliedAccountId != null) {
    const accountId = identityValue(suppliedAccountId);
    if (!accountId || !workspace || accountId !== workspace) return;
  }
  const resetCredits = record(result?.rateLimitResetCredits);
  if (!resetCredits) return;
  const availableCount = resetCredits.availableCount;
  if (typeof availableCount !== "number" || !Number.isSafeInteger(availableCount) || availableCount < 0) return;
  if (availableCount === 0) return { availableCount, expirations: [] };
  if (!Array.isArray(resetCredits.credits)) return { availableCount };

  // Details may be capped. Keep the provider's count and never serialize credit identifiers.
  const seen = new Set<string>();
  const expirations = resetCredits.credits.flatMap(value => {
    const credit = record(value);
    if (credit?.status !== "available") return [];
    const seconds = credit.expiresAt;
    if (seconds !== null && (typeof seconds !== "number" || !Number.isSafeInteger(seconds) ||
        seconds <= 0 || seconds > 253402300799)) return []; // Unix seconds through 9999-12-31.
    if (typeof credit.id === "string" && credit.id) {
      if (seen.has(credit.id)) return [];
      seen.add(credit.id);
    }
    return [seconds === null ? null : new Date(seconds * 1000).toISOString()];
  });
  return expirations.length > availableCount ? { availableCount } : { availableCount, expirations };
}

function routingOrigin(value: unknown) {
  if (typeof value !== "string") return;
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password ? url.origin : undefined;
}

function workspaceLabel(value: unknown) {
  if (typeof value !== "string") return;
  const label = value.trim();
  return /^[^@\u0000-\u001f\u007f]{1,70}$/u.test(label) ? label : undefined;
}

async function desktopCodexReading(desktopLabel?: string): Promise<CodexQuotaReading> {
  const meter = { ...CODEX, accountLabel: desktopLabel };
  // Use the explicit installed socket path, so the shared client never launches a fallback daemon.
  const endpoint = defaultCodexControlSocket();
  const endpointStat = await stat(endpoint).catch(() => undefined);
  if (!endpointStat || (process.platform !== "win32" && !endpointStat.isSocket())) return unavailable(meter, "The local Codex control socket is unavailable.");

  const client = new CodexAppServerClient(existingCodexControlUrl(endpoint), undefined, undefined, ":memory:");
  return readCodexQuota(client, meter);
}

async function cliCodexReadings(configured: Awaited<ReturnType<typeof readCodexQuotaConfiguration>>["profiles"]): Promise<CodexQuotaReading[]> {
  const executable = findCodexExecutable()
    ?? (!process.env.AGENT_CONTROL_CODEX_CLI_BIN && findExecutable(join(homedir(), ".local", "bin", "codex")));
  const profiles = await codexCliProfiles(configured);
  const meters: CodexQuotaReading[] = [];
  for (let offset = 0; offset < profiles.length; offset += 4) {
    const readings = profiles.slice(offset, offset + 4).map(async profile => {
      const meter: CodexMeter = { id: `codex-cli:${profile.id}`, provider: "openai", harness: "codex-cli",
        accountLabel: profile.label, source: "Codex CLI app-server account/rateLimits/read" };
      if (!executable) {
        return profile.configured ? unavailable(meter, "The Codex CLI executable is unavailable.") : undefined;
      }
      const client = new CodexAppServerClient("stdio://", undefined, {
        executable, args: ["app-server", "--listen", "stdio://"],
        env: cliEnvironment(profile.home)
      }, ":memory:");
      return readCodexQuota(client, meter, true);
    });
    for (const reading of await Promise.all(readings)) if (reading) meters.push(reading);
  }
  return meters;
}

async function readCodexQuota(client: CodexAppServerClient, meter: CodexMeter, owned = false): Promise<CodexQuotaReading> {
  const signal = AbortSignal.timeout(6000);
  const close = () => client.close();
  signal.addEventListener("abort", close, { once: true });
  try {
    await client.initialize();
    signal.throwIfAborted();
    const authModes = new Set<unknown>();
    const planTypes = new Set<unknown>();
    client.onNotification(notification => {
      if (notification.method !== "account/updated") return;
      const update = record(notification.params);
      authModes.add(update?.authMode);
      if (update?.planType != null) planTypes.add(update.planType);
    });

    const snapshot = await readCodexAccount(client);
    if (snapshot.account?.type !== "chatgpt") return unavailable(meter, "This Codex client reports no active ChatGPT account.");
    const plan = snapshot.plan ? CODEX_PLANS.get(snapshot.plan.toLowerCase()) ?? snapshot.plan : undefined;
    const accountReading = { ...meter, accountLabel: meter.accountLabel ?? workspaceLabel(snapshot.account.workspaceName) ?? maskedEmail(snapshot.email), plan };
    const quota = await client.requestConnected("account/rateLimits/read", null).catch(() => undefined);
    const reportedWorkspace = record(quota)?.accountId;
    if (snapshot.workspace && reportedWorkspace != null && reportedWorkspace !== snapshot.workspace) {
      return unavailable(meter, "Codex returned limits for a different workspace.");
    }
    const windows = codexWindowReadings(quota);
    const bankedResets = codexBankedResets(quota, snapshot.workspace);
    const resetReading = bankedResets ? { ...accountReading, bankedResets } : accountReading;
    if (authModes.size || owned || snapshot.owner || bankedResets) {
      // A late account notification can be the initial snapshot. Compare the owner in memory only.
      const current = await readCodexAccount(client);
      const compatible = [...authModes].every(mode => mode === "chatgpt" || mode === "chatgptAuthTokens")
        && [...planTypes].every(observed => observed === snapshot.plan);
      const sameAccount = current.account?.type === "chatgpt" && current.email === snapshot.email && current.plan === snapshot.plan
        && current.user === snapshot.user && current.workspace === snapshot.workspace && current.origin === snapshot.origin;
      if (!compatible || !sameAccount || (authModes.size && !snapshot.email && !snapshot.user)) {
        return unavailable(meter, "The local Codex account changed or could not be verified while reading its limits.");
      }
    }
    const evidence = { owner: snapshot.owner, configuredLabel: meter.accountLabel };
    if (!windows.length) {
      const reading = unavailable(resetReading, "Codex returned no usage windows for this account.");
      return { ...evidence, meter: bankedResets ? { ...reading.meter, status: "partial" } : reading.meter };
    }
    const status = windows.every(({ window }) => window.percent !== undefined && window.resetsAt) ? "available" : "partial";
    return { ...evidence, windows, meter: { ...resetReading, status, windows: windows.map(reading => reading.window) } };
  } catch {
    return unavailable(meter, "Codex could not read the ChatGPT account limits.");
  } finally {
    signal.removeEventListener("abort", close);
    if (owned) await client.closeAndWait().catch(() => client.close(true));
    else close();
  }
}

export async function collectCodexQuota(): Promise<QuotaMeter> {
  const { desktopLabel } = await readCodexQuotaConfiguration();
  return (await desktopCodexReading(desktopLabel)).meter;
}

export async function collectNativeCodexQuotas(): Promise<QuotaMeter[]> {
  const { desktopLabel, profiles } = await readCodexQuotaConfiguration();
  const [desktop, cli] = await Promise.all([desktopCodexReading(desktopLabel), cliCodexReadings(profiles)]);
  return groupCodexQuotaReadings([desktop, ...cli]);
}

export async function collectQuotaMeters(): Promise<QuotaMeter[]> {
  const [codex, connected] = await Promise.all([collectNativeCodexQuotas(), collectConnectedProviderQuotas()]);
  return [...codex, ...connected];
}
