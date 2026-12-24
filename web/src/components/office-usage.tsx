"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDownRight, ChartNoAxesColumn, Database, ChevronDown, ChevronLeft, ChevronRight, Clock3, Gauge, Layers3, Repeat2, X } from "lucide-react";
import { agentDefinitionHttp } from "@/lib/api";
import { isCurrent, type ActivityDelivery, type ActivityItem } from "@/lib/activity";
import { billboardLimits, formatBankedResetExpiration, isNativeCodexQuota, quotaForSession, quotaHarnesses, nextBillboardChange, prioritizePlan, type BillboardState, remainingPercent } from "@/lib/office-quota";
import type {
  BankedResets, QuotaHarness, QuotaMeter, QuotaWindow, UsageDashboard, UsageDays, UsageScope, UsageTokens, UsageTotals,
} from "../../../mcp/agent-control/src/usage/types";
import { useOfficePreferences } from "@/lib/office-preferences";
import { CachePerformance, harnessNames, LastTurn, turnCaption } from "./office-cache";
import { RecoverySummary } from "./office-quota-recovery";
import { OfficeDialog } from "./office-forms";
import { SectionTabs } from "./section-tabs";
import { useConsoleSelection } from "./console-selection";
import sign from "./office-usage-sign.module.css";
import styles from "./office-usage.module.css";

const lowQuotaPercent = 15;
const formatTokens = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const formatQuota = new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 });
const formatCompact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const formatUsd = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 3 });
const signAmount = new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 3 });
const formatPercent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const dateTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const badgeLabels: Record<QuotaHarness, string> = { codex: "Desktop", "codex-cli": "CLI", openchamber: "OpenChamber", opencode: "OpenCode" };
const providers: Record<string, string> = {
  openai: "ChatGPT / Codex", "github-copilot": "GitHub Copilot", "opencode-go": "OpenCode Go",
};
const fieldNames: Record<keyof UsageTokens, string> = {
  input: "Input", output: "Output", cacheRead: "Cache read", cacheWrite: "Cache write", reasoning: "Reasoning",
};

export type OfficeUsageSelection = UsageScope & { threadName?: string; projectName?: string; client?: "codex"; limitId?: string };

function useUsage(scope: OfficeUsageSelection, days: UsageDays = 7, page = 0) {
  const query = new URLSearchParams({ days: String(days), page: String(page) });
  for (const key of ["client", "companyId", "departmentId", "botId", "threadId", "projectId"] as const) {
    if (scope[key]) query.set(key, scope[key]);
  }
  const search = query.toString();
  return useQuery({
    queryKey: ["office", "usage", search],
    queryFn: ({ signal }) => agentDefinitionHttp<UsageDashboard>("/api/control/usage?" + search, { signal }),
    staleTime: 60_000, refetchInterval: 90_000, retry: false, placeholderData: keepPreviousData,
  });
}

function useLimits(client?: "codex") {
  const search = client ? "?client=" + client : "";
  return useQuery({
    queryKey: ["office", "usage", "limits", client ?? "all"],
    queryFn: ({ signal }) => agentDefinitionHttp<{ observedAt: number; meters: QuotaMeter[] }>("/api/control/usage/limits" + search, { signal }),
    staleTime: 60_000, refetchInterval: 90_000, retry: false,
  });
}

const emptyQuotaSessions: readonly ActivityItem[] = [];

export function useOfficeQuota(scope: OfficeUsageSelection, items: readonly ActivityItem[] = emptyQuotaSessions,
  deliveries?: readonly ActivityDelivery[]) {
  const limits = useLimits();
  const accounts = useMemo(() => limits.data?.meters.filter(meter => isNativeCodexQuota(meter)
    || meter.accountLabel || meter.windows.length) ?? [], [limits.data]);
  const scopeKey = JSON.stringify([scope.companyId, scope.projectId, scope.departmentId]);
  const observed = useRef<{ scope: string; running: Set<string>; deliveries: Set<string> } | undefined>(undefined);
  const settings = useOfficePreferences();
  const { signPriority, signMinimum } = settings;
  const [picked, setPicked] = useState<BillboardState>();
  const account = accounts.find(meter => meter.id === picked?.id);
  const nextAccount = account && accounts.length > 1 ? accounts[(accounts.indexOf(account) + 1) % accounts.length] : undefined;

  useEffect(() => {
    if (!accounts.length) return;
    const previous = observed.current?.scope === scopeKey ? observed.current : undefined;
    const current = new Map(items.filter(item => !item.parentId).map(item => [item.id, item]));
    const arrivals: { item: ActivityItem; time: number }[] = [];
    const running = new Set<string>();
    for (const item of current.values()) {
      if (!isCurrent(item.state)) continue;
      const key = JSON.stringify([item.id, item.source, item.provider, item.codexProfile]);
      running.add(key);
      if (!previous?.running.has(key)) arrivals.push({ item, time: item.updatedAt });
    }
    const received = new Set<string>();
    for (const delivery of deliveries ?? []) {
      const item = current.get(delivery.to);
      if (!item || delivery.from) continue;
      received.add(delivery.id);
      if (!previous?.deliveries.has(delivery.id)) arrivals.push({ item, time: delivery.observedAt });
    }
    observed.current = { scope: scopeKey, running, deliveries: received };
    const focus = arrivals.sort((a, b) => b.time - a.time)
      .map(arrival => quotaForSession(accounts, arrival.item)).find(Boolean);
    const now = performance.now();
    setPicked(previousAccount => {
      if (!previousAccount || !accounts.some(meter => meter.id === previousAccount.id)) {
        return { id: (signPriority && focus ? focus : accounts[0]).id };
      }
      if (signPriority && focus) return prioritizePlan(previousAccount, focus.id, now, signMinimum);
      if (previousAccount.pending && (!previous || !signPriority || !accounts.some(a => a.id === previousAccount.pending))) {
        return { ...previousAccount, pending: undefined };
      }
      return previousAccount;
    });
  }, [scopeKey, items, deliveries, accounts, signPriority, signMinimum]);

  const onDisplay = useCallback((id: string) => {
    const since = performance.now();
    setPicked(current => current?.id === id && current.since === undefined ? { ...current, since } : current);
  }, []);
  const change = picked && nextBillboardChange(picked, accounts.map(meter => meter.id), settings);
  const target = change?.id, deadline = change?.at;
  useEffect(() => {
    if (!target || deadline === undefined) return;
    const timer = setTimeout(() => {
      setPicked(current => current === picked ? { id: target } : current);
    }, Math.max(0, Math.ceil(deadline - performance.now())));
    return () => clearTimeout(timer);
  }, [target, deadline, picked]);

  function cycle() {
    if (nextAccount) setPicked({ id: nextAccount.id });
    return nextAccount;
  }
  return { account, pending: limits.isPending || (accounts.length > 0 && !account), canCycle: !!nextAccount, cycle, onDisplay };
}

function displayedTokens(total: UsageTotals, key: keyof UsageTokens) {
  const count = total.tokens[key];
  return count === undefined ? "—" : (total.partial.includes(key) ? "≥ " : "") + formatTokens.format(count);
}

function displayedCost(total: UsageTotals, formatter = formatUsd) {
  const amount = total.estimatedUsd;
  if (amount === null) return "—";
  if (amount > 0 && amount < .001) return "< " + formatter.format(.001);
  return formatter.format(amount);
}

function displayDate(value: string) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? dateTime.format(timestamp) : undefined;
}

function LimitWindow({ window }: { window: QuotaWindow }) {
  const remaining = remainingPercent(window);
  const reset = window.resetsAt ? displayDate(window.resetsAt) : undefined;
  const units = window.unit === "%" ? "" : " " + window.unit;
  return <div className={styles.window} data-low={remaining !== undefined && remaining <= lowQuotaPercent || undefined}>
    <div><strong>{window.label}</strong>{remaining !== undefined &&
      <span className={styles.remaining}>{formatPercent.format(remaining / 100)} left</span>}
      {window.unlimited && <span className={styles.remaining}>Unlimited</span>}</div>
    {remaining !== undefined && <div className={styles.meterTrack}
      role="meter" aria-label={window.label + " remaining"} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining}>
      <i style={{ width: remaining + "%" }} />
    </div>}
    {(window.remaining !== undefined || window.used !== undefined || window.limit !== undefined || reset) &&
      <div className={styles.windowMeta}>
        {window.remaining !== undefined && <span>{formatQuota.format(window.remaining) + units} left</span>}
        {window.used !== undefined && <span>{formatQuota.format(window.used) + units} used</span>}
        {window.limit !== undefined && <span>{formatQuota.format(window.limit) + units} limit</span>}
        {reset && <span><Clock3 size={12} /> Resets {reset}</span>}
      </div>}
  </div>;
}

function BankedResetSummary({ resets }: { resets?: BankedResets }) {
  const missingDetails = resets ? resets.availableCount - (resets.expirations?.length ?? 0) : 0;
  return <section className={styles.bankedResets} aria-label="Banked resets">
    <h5>Banked resets</h5>
    {resets ? <>
      <p className={styles.bankedResetCount}><strong>{formatQuota.format(resets.availableCount)}</strong> {resets.availableCount === 1 ? "reset" : "resets"} available</p>
      {!!resets.expirations?.length && <ul aria-label="Reset expirations">
        {resets.expirations.map((expiresAt, index) => {
          const label = expiresAt ? formatBankedResetExpiration(expiresAt) : undefined;
          return <li key={index}>
            {expiresAt === null ? <span>No expiration</span> : <>
              <Clock3 size={12} />
              {label ? <time dateTime={expiresAt}>Expires {label}</time> : <span>Expiration unavailable</span>}
            </>}
          </li>;
        })}
      </ul>}
      {resets.availableCount > 0 && missingDetails > 0 && <p className={styles.accountNote}>
        Expiration details unavailable for {missingDetails} {missingDetails === 1 ? "reset" : "resets"}.
      </p>}
    </> : <p className={styles.unavailable}>Unavailable</p>}
  </section>;
}

function connectionLabel(meter: QuotaMeter) {
  return quotaHarnesses(meter).map(harness => harnessNames[harness]).join(" · ");
}

function HarnessBadge({ harness }: { harness: QuotaHarness }) {
  return <span className={styles.harnessBadge} title={harnessNames[harness]}>{badgeLabels[harness]}</span>;
}

function providerLabel(meter: QuotaMeter) {
  return meter.providerLabel ?? providers[meter.provider] ?? meter.provider;
}

function AccountLimits({ selected }: { selected?: string }) {
  const limits = useLimits();
  const meterList = useRef<HTMLDivElement>(null);
  const meters = limits.data?.meters.slice().sort((a, b) => Number(b.id === selected) - Number(a.id === selected));
  useLayoutEffect(() => {
    const list = meterList.current;
    if (!list || typeof ResizeObserver === "undefined") return;
    const cards = Array.from(list.children) as HTMLElement[];
    if (!cards.length) return;

    const pack = () => {
      const width = list.getBoundingClientRect().width;
      if (!width) return;
      const style = getComputedStyle(list);
      const gap = parseFloat(style.columnGap);
      const minWidth = parseFloat(style.getPropertyValue("--account-min-width"));
      const columns = Math.min(cards.length, Math.max(1, Math.floor((width + gap) / (minWidth + gap))));
      list.style.setProperty("--account-columns", String(columns));
      list.dataset.packed = "";

      // One grid row contains the stacks. Take heights at the new column width
      // before placing each card in the shortest column in reading order.
      const heights = cards.map(card => card.getBoundingClientRect().height);
      const offsets = Array<number>(columns).fill(0);
      cards.forEach((card, index) => {
        const top = Math.min(...offsets);
        const column = offsets.indexOf(top);
        card.style.setProperty("--account-column", String(column + 1));
        card.style.setProperty("--account-offset", `${top}px`);
        offsets[column] += heights[index] + gap;
      });
    };

    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(pack);
    });
    observer.observe(list);
    cards.forEach(card => observer.observe(card, { box: "border-box" }));
    pack();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [limits.data, selected]);
  return <section className={styles.limits} aria-labelledby="office-account-limits">
    <div className={styles.sectionTitle}><Gauge size={17} /> <h3 id="office-account-limits">Plans and accounts</h3></div>
    <p>Limits reported by Codex Desktop, Codex CLI profiles, and connected providers.</p>
    <RecoverySummary/>
    {limits.isPending && <p role="status">Reading account limits…</p>}
    {limits.isError && <p role="alert">Account limits are unavailable. <button onClick={() => void limits.refetch()}>Retry</button></p>}
    {limits.data && <div className={styles.meters} ref={meterList}>
      {meters?.map(meter => {
        const identity = meter.accountLabel ?? (!meter.plan ? "Account identity unavailable" : undefined);
        const sources = meter.sources?.length ? meter.sources
          : quotaHarnesses(meter).map(harness => ({ harness, accountLabel: undefined, status: undefined }));
        return <article key={meter.id} className={styles.account} data-selected={meter.id === selected || undefined}>
          <h4>{providerLabel(meter)}{meter.id === selected && <small className={styles.onSign}>On sign</small>}{meter.plan && <small>{meter.plan}</small>}</h4>
          {identity && <div className={styles.accountLabel}>{identity}</div>}
          <ul className={styles.connections} role="list" aria-label="Connected tools">
            {sources.map((source, index) => <li key={source.harness + index}>
              <HarnessBadge harness={source.harness} />
              {source.accountLabel && source.accountLabel !== meter.accountLabel && <span>{source.accountLabel}</span>}
              {source.status && source.status !== "available" && <span>{source.status === "partial" ? "Partial data" : "Limits unavailable"}</span>}
            </li>)}
          </ul>
          {meter.windows.map((window, index) => <LimitWindow key={window.label + index} window={window} />)}
          {isNativeCodexQuota(meter) && <BankedResetSummary resets={meter.bankedResets}/>}
          {meter.status !== "available" && <span className={styles.unavailable}>{meter.status === "partial" ? "Partial coverage" : "Unavailable"}</span>}
          {meter.note && <p className={styles.accountNote}>{meter.note}</p>}
          {!!meter.unattributedAccounts?.length && <div className={styles.savedAccounts}>
            <h5>Saved accounts without a quota reading</h5>
            <p className={styles.accountNote}>The active quota above has no account identifier.</p>
            <ul>{meter.unattributedAccounts.map(account => <li key={account.id}>
              <span>{account.label ?? "Account identity unavailable"}</span>
              {account.note && <p className={styles.accountNote}>{account.note}</p>}
            </li>)}</ul>
          </div>}
        </article>;
      })}
    </div>}
  </section>;
}

const signTitles: Record<string, string> = { openai: "コーデックス", "github-copilot": "コパイロット", "opencode-go": "オープンコード" };

function BillboardLimit({ limit }: { limit: ReturnType<typeof billboardLimits>[number] }) {
  const { label, resetsAt, figure } = limit;
  const reset = resetsAt && displayDate(resetsAt);
  let value: string;
  let detail: string | undefined;
  if (figure.kind === "unlimited") value = "Unlimited";
  else if (figure.kind === "percent") {
    value = formatPercent.format(figure.remaining / 100);
    detail = "left";
  } else {
    const format = (count: number) => formatQuota.format(count) + (figure.unit === "%" ? "%" : "");
    value = figure.total === undefined ? format(figure.amount) : `${format(figure.amount)} / ${format(figure.total)}`;
    const unit = figure.unit === "%" || figure.unit.toLowerCase() === label.toLowerCase() ? "" : figure.unit;
    detail = [unit, figure.status].filter(Boolean).join(" ");
  }
  return <span className={sign.limit} data-low={figure.kind === "percent" && figure.remaining <= lowQuotaPercent || undefined}
    data-wide={label.length > 16 || value.length > 10 || undefined}>
    <span className={sign.window}>{label}</span>
    <span className={sign.figure}>
      <strong className={sign.quota} data-unlimited={figure.kind === "unlimited" || undefined}>{value}</strong>
      {detail && <span>{detail}</span>}
    </span>
    {reset && <time dateTime={resetsAt}>Resets {reset}</time>}
  </span>;
}

export function OfficeUsageBillboard({ selection, label, account, pending: limitsPending, canCycle, cycle, onDisplay, onDetails }: {
  selection: OfficeUsageSelection; label: string; account?: QuotaMeter; pending: boolean;
  canCycle: boolean; cycle: () => QuotaMeter | undefined; onDisplay: (id: string) => void; onDetails: () => void;
}) {
  const usage = useUsage(selection);
  const { reduce } = useOfficePreferences();
  const [announcement, setAnnouncement] = useState("");
  const displayedId = account?.id;
  useLayoutEffect(() => {
    if (!displayedId) return;
    // Allow a paint after mounting before starting the visible interval.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => onDisplay(displayedId));
    });
    return () => cancelAnimationFrame(frame);
  }, [displayedId, onDisplay]);
  const native = !account || isNativeCodexQuota(account);
  const provider = account?.provider ?? "openai";
  const harnesses = account ? quotaHarnesses(account) : [];
  const name = account && provider !== "openai" ? providerLabel(account) : "Codex";
  const accountName = account?.activeAccount && !native ? "Active connection" : account?.accountLabel ?? account?.plan;
  const limits = billboardLimits(account?.windows ?? []);
  const bankedResets = account?.bankedResets;
  const total = usage.isPlaceholderData ? undefined : usage.data?.totals;
  const pending = usage.isPending || usage.isPlaceholderData;
  const limitedCoverage = usage.data?.coverage.some(source => source.status === "partial");
  function compact(key: "input" | "output") {
    const value = total?.tokens[key];
    return value === undefined ? pending ? "…" : "—" : (limitedCoverage || total?.partial.includes(key) ? "≥ " : "") + formatCompact.format(value);
  }
  return <aside className={sign.mount} aria-label="Account limits and usage">
    <div className={sign.billboard} data-cycling={canCycle || undefined}>
      <button className={sign.details} type="button" onClick={onDetails}
        aria-labelledby="codex-sign-brand codex-sign-action" aria-describedby="codex-sign-reading">
        <span className={sign.brand} id="codex-sign-brand" translate="no">
          {signTitles[provider] && <span lang="ja" aria-hidden="true">{signTitles[provider]}</span>}<strong>{name}</strong>
          {accountName && <small title={accountName}>{accountName}</small>}
          {!!harnesses.length && <span className={sign.connections}>
            {harnesses.map(harness => <HarnessBadge harness={harness} key={harness} />)}
          </span>}
        </span>
        <span key={account?.id} className={sign.display} id="codex-sign-reading" data-still={reduce || undefined}>
          {limits.length || bankedResets ? <span className={sign.account}>
            {limits.map((limit, index) => <BillboardLimit key={limit.label + index} limit={limit}/>)}
            {bankedResets && <span className={sign.bankedResets}>
              <strong>{formatQuota.format(bankedResets.availableCount)}</strong> {bankedResets.availableCount === 1 ? "banked reset" : "banked resets"}
            </span>}
          </span> : <span className={sign.window}>{limitsPending ? "Loading account limits…" : "Quota unavailable"}</span>}
          {native && <span className={sign.usage}>
            <span className={sign.usageTag}>Observed Codex usage</span>
            <span className={sign.caption}><strong title={label}>{label}</strong><span>7 days</span></span>
            <span className={sign.counts}>
              <span title={total ? displayedTokens(total, "input") : undefined}>Input <strong>{compact("input")}</strong></span>
              <span title={total ? displayedTokens(total, "output") : undefined}>Output <strong>{compact("output")}</strong></span>
              <span>API USD <strong>{total?.partialEstimate && total.estimatedUsd !== null ? "≈ " : ""}{total ? displayedCost(total, signAmount) : pending ? "…" : "—"}</strong></span>
            </span>
          </span>}
        </span>
        <span className={sign.action} id="codex-sign-action">
          <span>View details</span><ChevronRight size={14} aria-hidden="true"/>
        </span>
      </button>
      {canCycle && <button className={sign.cycle} type="button" aria-label="Next account" title="Next account" onClick={() => {
        const next = cycle();
        if (next) setAnnouncement([providerLabel(next), connectionLabel(next), next.accountLabel].filter(Boolean).join(" · "));
      }}><Repeat2 size={14} aria-hidden="true" /></button>}
      <span className="sr-only" aria-live="polite">{announcement}</span>
    </div>
  </aside>;
}

function TokenBreakdown({ total }: { total: UsageTotals }) {
  return <dl className={styles.breakdown}>{(Object.keys(fieldNames) as (keyof UsageTokens)[]).map(field =>
    <div key={field}><dt>{fieldNames[field]}</dt><dd>{displayedTokens(total, field)}</dd></div>)}</dl>;
}

export type UsageView = "tokens" | "limits" | "cache";

export function OfficeUsage({ selection, sessions, onClose, navigation }: {
  navigation?: { report: UsageView; select: (report: UsageView) => void };
  selection: OfficeUsageSelection; sessions?: readonly ActivityItem[]; onClose?: () => void;
}) {
  const [scope, setScope] = useState<OfficeUsageSelection>(selection);
  const [days, setDays] = useState<UsageDays>(7);
  const [dialogReport, setDialogReport] = useState<UsageView>(selection.limitId || selection.client ? "limits" : "tokens");
  const report = navigation?.report ?? dialogReport;
  const setReport = navigation?.select ?? setDialogReport;
  const cache = report === "cache";
  const [view, setView] = useState<"models" | "threads">("models");
  const [page, setPage] = useState(0);
  const usage = useUsage({ ...scope, client: selection.client }, days, page);
  const { setConnection, registerRefresh } = useConsoleSelection();
  const queryClient = useQueryClient();
  // A contextual dialog leaves the host screen in charge of the toolbar.
  useEffect(() => {
    if (!onClose) setConnection(usage.isError ? "offline" : usage.isPending ? "connecting" : "live");
  }, [onClose, usage.isError, usage.isPending, setConnection]);
  useEffect(() => {
    if (!onClose) return registerRefresh(() => {
      void queryClient.refetchQueries({ queryKey: ["office", "usage"], type: "active" });
    });
  }, [onClose, queryClient, registerRefresh]);
  const directory = usage.data;
  const result = usage.isPlaceholderData ? undefined : directory;
  const departments = directory?.departments.filter(department => department.companyId === scope.companyId);
  const bots = directory?.bots.filter(bot => bot.companyId === scope.companyId && bot.departmentId === scope.departmentId);
  const sessionNames = new Map(sessions?.map(item => [item.id.replace(/^codex-cli:/, "codex:"), item.name]));
  function select(next: OfficeUsageSelection) {
    setScope(next);
    setPage(0);
  }
  const content = (
    <div className={styles.content}>
      <SectionTabs id="usage-report" className={styles.reports} label="Usage report" value={report} onChange={setReport}
        options={[
          { value: "tokens", label: <><ChartNoAxesColumn size={15}/>Token usage</> },
          { value: "cache", label: <><Database size={15}/>Cache performance</> },
          { value: "limits", label: <><Gauge size={15}/>Account limits</> }
        ]}/>
      <div id="usage-report-panel" role="tabpanel" aria-labelledby={"usage-report-" + report}>
      {report === "limits" ? <AccountLimits selected={selection.limitId} /> :
      <section className={styles.usage} aria-label={cache ? "Observed cache usage" : "Observed token usage"}>
        {!cache && selection.client && <p className={styles.explanation}>Usage combines the Codex sessions observed in this scope. The breakdown identifies clients and threads.</p>}
        <div className={styles.filters}>
          <div className={styles.period} aria-label="Usage period" role="group">
            {([1, 7, 30] as const).map(daysOption => <button key={daysOption} type="button" aria-pressed={days === daysOption}
              onClick={() => { setDays(daysOption); setPage(0); }}>{daysOption === 1 ? "24 hours" : daysOption + " days"}</button>)}
          </div>
          {!cache && directory && <div className={styles.selects}>
            <label>Company<select aria-label="Company" value={scope.companyId ?? ""} onChange={event => select({ companyId: event.target.value || undefined })}>
              <option value="">All sessions</option>
              {directory.companies.map(company => <option value={company.id} key={company.id}>{company.name}</option>)}
              <option value="unassigned">Outside companies</option>
            </select></label>
            {!!departments?.length && <label>Department<select aria-label="Department" value={scope.departmentId ?? ""}
              onChange={event => select({ companyId: scope.companyId, departmentId: event.target.value || undefined })}>
              <option value="">All departments</option>
              {departments.map(department => <option value={department.id} key={department.id}>{department.name}</option>)}
            </select></label>}
            {!!bots?.length && <label>Agent<select aria-label="Agent" value={scope.botId ?? ""} onChange={event =>
              select({ companyId: scope.companyId, departmentId: scope.departmentId, botId: event.target.value || undefined })}>
              <option value="">All agents</option>
              {bots.map(bot => <option value={bot.id} key={bot.id}>{bot.name}</option>)}
            </select></label>}
          </div>}
        </div>
        {scope.projectId && <div className={styles.threadScope}>
          <span>Project <strong>{scope.projectName ?? "Selected project"}</strong></span>
          <button type="button" aria-label="Clear project filter" onClick={() => select({ ...scope, projectId: undefined, projectName: undefined })}><X size={15}/></button>
        </div>}
        {scope.threadId && <div className={styles.threadScope}>
          <span>Thread <strong>{scope.threadName || result?.threads[0]?.title || scope.threadId}</strong></span>
          <button type="button" aria-label="Clear thread filter" onClick={() => select({ ...scope, threadId: undefined, threadName: undefined })}>
            <X size={15} />
          </button>
        </div>}
        {cache ? <CachePerformance days={days} scope={scope}/> : <>
        {(usage.isPending || usage.isPlaceholderData) && <p role="status" className={styles.message}>Reading token counts from local sessions…</p>}
        {usage.isError && <p role="alert" className={styles.message}>Local usage is unavailable. <button onClick={() => void usage.refetch()}>Retry</button></p>}
        {result && <>
          {scope.threadId && result.threads[0]?.lastTurn && <>
            <LastTurn turn={result.threads[0].lastTurn} harness={result.threads[0].harness} />
            <h4>Thread totals · Selected period</h4>
          </>}
          {scope.threadId && !result.threads[0]?.lastTurn && <p className={styles.explanation}>No user turn details to show for this period. Check native coverage and the last-turn setting in Usage &amp; privacy.</p>}
          <dl className={styles.summary}>
            <div><dt>Input tokens</dt><dd>{displayedTokens(result.totals, "input")}</dd></div>
            <div><dt>Output tokens</dt><dd>{displayedTokens(result.totals, "output")}</dd></div>
            <div><dt>API equivalent · USD</dt><dd>{displayedCost(result.totals)}
              {result.totals.estimatedUsd !== null && result.totals.partialEstimate && <small>Partial</small>}</dd></div>
          </dl>
          <p className={styles.explanation}>The API equivalent uses reference rates for measurable tokens. Cache counts are part of input, and reasoning is part of output.</p>
          <div className={styles.resultsTop}>
            <div className={styles.period} role="group" aria-label="Usage breakdown">
              <button type="button" aria-pressed={view === "models"} onClick={() => setView("models")}>Models</button>
              <button type="button" aria-pressed={view === "threads"} onClick={() => setView("threads")}>Threads</button>
            </div>
            <span>{formatTokens.format(result.threadCount)} {result.threadCount === 1 ? "thread" : "threads"}</span>
          </div>
          {!result.threadCount && <p className={styles.message}>No token counts available for this scope and period.</p>}
          {view === "models" && result.models.length > 0 && <div className={styles.rows}>
            <div className={styles.rowHeader}><span>Model & client</span><span>Input</span><span>Output</span><span>API USD</span></div>
            {result.models.map(row => <details className={styles.rowDetails} key={row.key}>
              <summary className={styles.row}>
                <span className={styles.identity}><ChevronDown size={14} /><span><strong>{row.model ?? "Unknown model"}</strong>
                  <small>{row.provider ? row.provider + " · " : ""}{harnessNames[row.harness]}</small></span></span>
                <span><small>Input</small>{displayedTokens(row, "input")}</span>
                <span><small>Output</small>{displayedTokens(row, "output")}</span>
                <span><small>API USD</small>{displayedCost(row)}</span>
              </summary>
              <div className={styles.expanded}>
                <TokenBreakdown total={row} />
                {row.rate && <p>{row.partialEstimate && "Partial estimate · "}{row.rate.basis}{row.rate.date && " · " + row.rate.date}
                  {row.rate.source.startsWith("https://")
                    ? <> · <a href={row.rate.source} target="_blank" rel="noreferrer">Rates</a></>
                    : " · " + row.rate.source}</p>}
              </div>
            </details>)}
          </div>}
          {view === "threads" && result.threads.length > 0 && <div className={styles.rows}>
            <div className={styles.rowHeader}><span>Thread & client</span><span>Input</span><span>Output</span><span>API USD</span></div>
            {result.threads.map(row => {
              const name = row.title || sessionNames.get(row.threadId) || (row.threadId.length > 28 ? row.threadId.slice(0, 27) + "…" : row.threadId);
              return <button type="button" className={styles.row} title={row.threadId} key={row.threadId}
                aria-label={"Filter to " + name} onClick={() => { select({ ...scope, threadId: row.threadId, threadName: name }); setView("models"); }}>
                <span className={styles.identity}><ArrowDownRight size={14} /><span><strong>{name}</strong><small>{harnessNames[row.harness]} · {dateTime.format(row.latestAt)}</small>
                  {row.lastTurn && <small>{turnCaption(row.lastTurn)}</small>}</span></span>
                <span><small>Input</small>{displayedTokens(row, "input")}</span>
                <span><small>Output</small>{displayedTokens(row, "output")}</span>
                <span><small>API USD</small>{displayedCost(row)}</span>
              </button>;
            })}
            {(page > 0 || result.hasMoreThreads) && <div className={styles.pagination}>
              <button type="button" aria-label="Previous thread page" disabled={page === 0} onClick={() => setPage(current => current - 1)}><ChevronLeft size={18}/></button>
              <span>Page {page + 1}</span>
              <button type="button" aria-label="Next thread page" disabled={!result.hasMoreThreads} onClick={() => setPage(current => current + 1)}><ChevronRight size={18}/></button>
            </div>}
          </div>}
          <details className={styles.coverage}>
            <summary><Layers3 size={15} /> {result.coverage.some(item => item.status !== "available") ? "Partial data coverage" : "Data coverage"} <ChevronDown size={14} /></summary>
            <ul>{result.coverage.map(item => <li key={item.source}><strong>{item.source}</strong>
              <span>{item.status === "available" ? "Available" : item.status === "partial" ? "Partial" : "Unavailable"}{item.note && " · " + item.note}</span>
            </li>)}</ul>
            <p>— means unavailable. ≥ marks a subtotal from the records that reported that field.</p>
            <p>Local snapshot · {dateTime.format(result.observedAt)}</p>
          </details>
        </>}
        </>}
      </section>}
      </div>
    </div>
  );
  if (onClose) return <OfficeDialog title="Limits & usage" onClose={onClose} className={styles.dialog}>
    {content}
  </OfficeDialog>;
  return <main className={styles.screen} aria-labelledby="usage-title">
    <h1 id="usage-title" data-tauri-drag-region={window.__AGENT_CONTROL_PLATFORM__ === "macos" ? "" : undefined}>Limits &amp; usage</h1>
    {content}
  </main>;
}
