export type UsageHarness = "codex" | "codex-cli" | "codex-unknown" | "pi" | "openchamber" | "opencode" | "opencode-unknown";
export type UsageAvailability = "available" | "partial" | "unavailable";

export interface UsageTokens {
  /** Total input, including cached input, when all required counters are known. */
  input?: number;
  /** Total output, including reasoning, when all required counters are known. */
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
}

export interface UsageRecord extends UsageTokens {
  id: string;
  sessionId: string;
  timestamp: number;
  harness: UsageHarness;
  provider?: string;
  model?: string;
  projectId?: string;
  /** Native metering metadata. Never include request or response content. */
  accountKey?: string;
  turn?: UsageTurn;
  /** Set only when the token categories are comparable to API billing. */
  priceable?: boolean;
}

export interface UsageCoverage {
  source: string;
  status: UsageAvailability;
  note?: string;
}

export interface UsageSourceResult {
  entries: UsageRecord[];
  coverage: UsageCoverage[];
}

export interface QuotaWindow {
  label: string;
  unit: string;
  used?: number;
  limit?: number;
  remaining?: number;
  percent?: number;
  percentKind?: "used" | "remaining";
  resetsAt?: string;
  unlimited?: true;
}

export interface BankedResets {
  availableCount: number;
  /** Undefined when the provider omits reset details; null means no expiration. */
  expirations?: (string | null)[];
}

export type QuotaHarness = "codex" | "codex-cli" | "openchamber" | "opencode";

export interface QuotaSource {
  harness: QuotaHarness;
  accountLabel?: string;
  status: UsageCoverage["status"];
}

export interface QuotaMeter extends UsageCoverage {
  id: string;
  provider: string;
  providerLabel?: string;
  accountLabel?: string;
  harness?: QuotaHarness;
  sources?: QuotaSource[];
  /** Saved accounts that cannot be matched to the provider-level quota. */
  unattributedAccounts?: { id: string; label?: string; note?: string }[];
  activeAccount?: true;
  plan?: string;
  windows: QuotaWindow[];
  bankedResets?: BankedResets;
}

export type UsageDays = 1 | 7 | 30;

export interface UsageScope {
  companyId?: string;
  departmentId?: string;
  botId?: string;
  threadId?: string;
  projectId?: string;
}

export interface UsageTotals {
  tokens: UsageTokens;
  /** Categories with a known subtotal but missing values in some records. */
  partial: (keyof UsageTokens)[];
  estimatedUsd: number | null;
  partialEstimate: boolean;
}

export interface UsageModelRow extends UsageTotals {
  key: string;
  model?: string;
  provider?: string;
  harness: UsageHarness;
  threads: number;
  rate?: { source: string; basis: string; date?: string };
}

export interface UsageThreadRow extends UsageTotals, UsageScope {
  threadId: string;
  title?: string;
  harness: UsageHarness;
  latestAt: number;
  lastTurn?: TurnUsage;
}

export interface UsageTurn {
  key: string;
  startedAt: number;
  kind: "user" | "automatic" | "compaction" | "retry" | "unknown";
  config?: string;
  effort?: string;
  ambiguous?: boolean;
}

export interface TurnUsage {
  startedAt: number;
  provider?: string;
  model?: string;
  effort?: string;
  account: string;
  gapMs?: number;
  first: UsageTokens;
  calls: number;
  total: UsageTokens;
  following?: UsageTurn["kind"];
}

export interface CachePreferences {
  showLast: boolean;
  collect: boolean;
  retentionDays: number;
  excludedAccounts: string[];
  excludedHarnesses: UsageHarness[];
}

export interface CacheBin {
  throughMinutes: number | null;
  samples: number;
  hits: number;
  /** Share of measured input tokens reused in this bin. */
  reuse?: number;
}

export interface CacheGroup {
  account: string;
  harness: UsageHarness;
  provider?: string;
  model?: string;
  observations: number;
  longestMs?: number;
  bins: CacheBin[];
  estimate?: { fromMinutes: number; throughMinutes: number; confidence: "moderate" | "high" };
}

export interface CacheReport {
  settings: CachePreferences;
  accounts: string[];
  groups: CacheGroup[];
  stored: number;
}

export interface UsageDashboard {
  cacheAccounts?: string[];
  observedAt: number;
  since: number;
  totals: UsageTotals;
  models: UsageModelRow[];
  threads: UsageThreadRow[];
  threadCount: number;
  hasMoreThreads: boolean;
  coverage: UsageCoverage[];
  companies: { id: string; name: string }[];
  departments: { id: string; companyId: string; name: string }[];
  bots: { id: string; companyId: string; departmentId: string; name: string }[];
}
