"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { agentDefinitionHttp } from "@/lib/api";
import type { CacheGroup, CachePreferences, CacheReport, TurnUsage, UsageDashboard, UsageDays, UsageHarness, UsageScope, UsageTokens } from "../../../mcp/agent-control/src/usage/types";
import styles from "./office-cache.module.css";

export const harnessNames: Record<UsageHarness, string> = {
  codex: "Codex Desktop",
  "codex-cli": "Codex CLI",
  "codex-unknown": "Codex · client unknown",
  openchamber: "OpenChamber",
  opencode: "OpenCode",
  "opencode-unknown": "OpenCode / OpenChamber",
  pi: "Pi",
};
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const format = (n?: number) => n === undefined ? "—" : number.format(n);
const accountLabel = (account: string) => account === "unknown" ? "Unknown account" : "Account " + account.slice(0, 8);
const duration = (ms: number) => ms < 60_000 ? Math.floor(ms / 1000) + " s"
  : ms < 3_600_000 ? Math.floor(ms / 60_000) + " min" : Math.floor(ms / 3_600_000) + " h " + Math.floor(ms / 60_000 % 60) + " min";
const edge = (minutes: number) => minutes >= 60 ? minutes / 60 + " h" : minutes + " min";
const hit = ({ input, cacheRead }: UsageTokens) => input && cacheRead !== undefined && cacheRead <= input
  ? percent.format(cacheRead / input) : "—";

export function turnCaption({ first }: TurnUsage) {
  return "Last input " + (first.input === undefined ? "—" : compact.format(first.input)) + " · Cache " + hit(first);
}

export function ConversationCache({ threadId, open }: { threadId: string; open: () => void }) {
  const search = new URLSearchParams({ days: "7", page: "0", threadId }).toString();
  const usage = useQuery({ queryKey: ["office", "usage", search],
    queryFn: ({ signal }) => agentDefinitionHttp<UsageDashboard>("/api/control/usage?" + search, { signal }),
    staleTime: 60_000, refetchInterval: 65_000, retry: false });
  const turn = usage.data?.threads[0]?.lastTurn;
  if (!turn) return null;
  return <button type="button" className={styles.caption} onClick={open} title="First request of the last observed user turn">
    {turnCaption(turn)}
  </button>;
}

function Counters({ tokens }: { tokens: UsageTokens }) {
  const { input, cacheRead } = tokens;
  const fresh = input !== undefined && cacheRead !== undefined && cacheRead <= input ? input - cacheRead : undefined;
  return <dl className={styles.counters}>
    <div><dt>Input tokens</dt><dd>{format(input)}</dd></div>
    <div><dt>Unreused</dt><dd>{format(fresh)}</dd></div>
    <div><dt>Reused</dt><dd>{format(cacheRead)}</dd></div>
    <div><dt>Cache hit</dt><dd>{hit(tokens)}</dd></div>
    <div><dt>Cache write</dt><dd>{format(tokens.cacheWrite)}</dd></div>
    <div><dt>Output</dt><dd>{format(tokens.output)}</dd></div>
    <div><dt>Reasoning</dt><dd>{format(tokens.reasoning)}</dd></div>
  </dl>;
}

export function LastTurn({ turn, harness }: { turn: TurnUsage; harness: UsageHarness }) {
  const following = { automatic: "automatic continuation", retry: "retry", compaction: "compaction",
    unknown: "unclassified request", user: "additional input" };
  return <section className={styles.turn} aria-label="Last user turn">
    <h4>Last user turn · First request</h4>
    <p>{[turn.model, turn.effort, turn.provider, harnessNames[harness], accountLabel(turn.account),
      new Date(turn.startedAt).toLocaleString()].filter(Boolean).join(" · ")}</p>
    <Counters tokens={turn.first} />
    <p>Approximate pause since the preceding call in this thread · {turn.gapMs === undefined ? "—" : duration(turn.gapMs)}</p>
    {turn.following && <p>Later activity · {following[turn.following]}</p>}
    <details><summary>Whole turn · {turn.calls} {turn.calls === 1 ? "call" : "calls"} · {format(turn.total.input)} input</summary>
      <Counters tokens={turn.total} />
    </details>
    <p>Input includes the context sent to the model. A dash means some or all counters are missing.</p>
  </section>;
}

function Group({ group }: { group: CacheGroup }) {
  const { account, harness, model, provider, observations, estimate, bins, longestMs } = group;
  const samples = bins.reduce((total, bin) => total + bin.samples, 0);
  return <article className={styles.group}>
    <h4>{model ?? "Unknown model"} · {harnessNames[harness]}</h4>
    <p>{accountLabel(account)} · {provider ?? "Unknown provider"} · {samples} comparable of {observations} observed turns</p>
    <div className={styles.finding}>
      <strong>{longestMs !== undefined && longestMs > 86_400_000 ? "Reuse observed after 24 h · Upper bound unknown"
        : estimate ? "Estimated decline · " + edge(estimate.fromMinutes) + " – " + edge(estimate.throughMinutes) + " · " + estimate.confidence + " confidence"
        : "Insufficient evidence for a duration estimate"}</strong>
      <p>Longest pause with observed reuse · {longestMs === undefined ? "—" : duration(longestMs)}</p>
    </div>
    {samples > 0 && <table>
      <thead><tr><th>Pause</th><th>Hits / calls</th><th>Hit rate</th><th>Input reused</th></tr></thead>
      <tbody>{bins.map(({ throughMinutes, samples, hits, reuse }, i) => <tr key={i}>
        <td>{throughMinutes ? (i ? edge(bins[i - 1].throughMinutes!) + " – " : "≤ ") + edge(throughMinutes) : "> 24 h"}</td>
        <td>{samples ? hits + " / " + samples : "—"}</td>
        <td>{samples ? percent.format(hits / samples) : "—"}</td>
        <td>{reuse !== undefined ? percent.format(reuse) : "—"}</td>
      </tr>)}</tbody>
    </table>}
  </article>;
}

const cacheKey = ["office", "usage", "cache"];
const url = (days: UsageDays) => "/api/control/usage/cache?days=" + days;
function useReport(days: UsageDays, { threadId, projectId }: UsageScope = {}) {
  const params = new URLSearchParams();
  if (threadId) params.set("threadId", threadId);
  if (projectId) params.set("projectId", projectId);
  const scope = params.size ? "&" + params : "";
  return useQuery({ queryKey: [...cacheKey, days, scope], refetchInterval: 65_000, retry: false,
    queryFn: ({ signal }) => agentDefinitionHttp<CacheReport>(url(days) + scope, { signal }) });
}

export function CachePerformance({ days, scope }: { days: UsageDays; scope: UsageScope }) {
  const report = useReport(days, scope);
  const [account, setAccount] = useState("");
  const [harness, setHarness] = useState("");
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  if (!report.data) return <p role="status">{report.isError ? "Unable to load cache statistics." : "Reading local observations…"}</p>;
  const { settings, groups: all } = report.data;
  const groups = all.filter(group => (!account || group.account === account) && (!harness || group.harness === harness) &&
    (!model || model === group.model) && (!provider || provider === group.provider));
  function filter(label: string, value: string, select: (next: string) => void, field: keyof Pick<CacheGroup, "model" | "harness" | "provider" | "account">) {
    const choices = new Set([value, ...all.map(group => group[field])]);
    return <label>{label}<select value={value} onChange={event => select(event.target.value)}><option value="">All</option>
      {[...choices].map(id => id && <option key={id} value={id}>{field === "account" ? accountLabel(id)
        : field === "harness" ? harnessNames[id as UsageHarness] : id}</option>)}
    </select></label>;
  }
  return <section className={styles.performance} aria-label="Cache performance">
    <h3>Cache performance</h3>
    <p>{scope.threadId ? "Selected thread" : scope.projectId ? "Selected project" : "All projects on this host"} · {days} {days === 1 ? "day" : "days"} · History {settings.collect ? "on" : "off"} · <a href="#/usage-privacy">Usage &amp; privacy</a></p>
    {(all.length > 0 || account || harness || provider || model) && <div className={styles.filters}>
      {filter("Account", account, setAccount, "account")}{filter("Client", harness, setHarness, "harness")}
      {filter("Provider", provider, setProvider, "provider")}{filter("Model", model, setModel, "model")}
    </div>}
    {!groups.length && <div className={styles.finding}>{all.length ? "No samples match these filters." : settings.collect
      ? "No measured user turns in this period yet. New activity is checked every minute."
      : "History is off. Enable collection in Usage & privacy to measure future turns."}</div>}
    {groups.map(group => <Group key={JSON.stringify([group.account, group.harness, group.provider, group.model])} group={group}/>)}
    <details className={styles.method}><summary>How estimates work</summary>
      <p>A hit means the first request reported some reused input. The pause runs from the preceding metered response to the next user turn. Comparable turns share the same thread, account, client, model and observed configuration, with similar input sizes.</p>
      <p>Estimates require at least eight comparable turns per interval and a drop from at least 75% hits to two lower intervals with non-overlapping 95% Wilson bounds against the baseline. High confidence requires at least 30 per interval. Later rebounds can invalidate the estimate.</p>
      <p>These sources supply no verified expiry time. Routing or prefix changes can also cause misses. Reuse after a pause does not guarantee a cache lifetime.</p>
    </details>
  </section>;
}

function toggle<T extends string>(values: T[], id: T) {
  return values.includes(id) ? values.filter(value => value !== id) : [...values, id];
}

export function UsagePrivacy() {
  const client = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const native = useQuery({ queryKey: ["office", "usage", "days=7&page=0"], staleTime: 60_000, retry: false,
    queryFn: ({ signal }) => agentDefinitionHttp<UsageDashboard>("/api/control/usage?days=7&page=0", { signal }) });
  const report = useReport(7);
  const update = useMutation({
    mutationFn: (change: Partial<CachePreferences> | { clear: true }) =>
      agentDefinitionHttp<CacheReport>(url(7), { method: "POST", body: JSON.stringify(change) }),
    onSuccess: data => {
      client.setQueryData([...cacheKey, 7, ""], data);
      void client.invalidateQueries({ queryKey: ["office", "usage"], predicate: query => query.queryKey[2] !== "limits" });
      setConfirm(false);
    }
  });
  const settings = report.data?.settings;
  const accounts = [...new Set([...(native.data?.cacheAccounts ?? []), ...(report.data?.accounts ?? []), "unknown"])];
  return <section className="settings-catalog agent-scroll"><div className="settings-catalog-inner">
    <header className="settings-catalog-heading"><div><h1>Usage &amp; privacy</h1>
      <p>Cache statistics use local request counters. Agent Control never sends test prompts to measure reuse.</p>
    </div></header>
    {report.isError && <p role="alert">Could not read settings. <button onClick={() => void report.refetch()}>Retry</button></p>}
    {update.isError && <p role="alert">The change could not be saved.</p>}
    {report.isPending && <p role="status">Reading settings…</p>}
    {settings && <fieldset className={styles.preferences} disabled={update.isPending}>
      <legend>Cache statistics</legend>
      <label><input type="checkbox" checked={settings.showLast} onChange={event => update.mutate({ showLast: event.target.checked })} />
        Show last user turn from native records</label>
      <label><input type="checkbox" checked={settings.collect} onChange={event => update.mutate({ collect: event.target.checked })} />
        Collect history for duration estimates</label>
      <p>Collection starts with new activity. The history stores token counts, times, client and model details and pseudonymous references locally. Turning it off stops new samples immediately.</p>
      <h3>Included accounts</h3>
      <p>Match the local identifier on a thread. Newly observed accounts are included by default.</p>
      <div>{accounts.map(id => <label key={id}><input type="checkbox" checked={!settings.excludedAccounts.includes(id)}
        onChange={() => update.mutate({ excludedAccounts: toggle(settings.excludedAccounts, id) })} />{accountLabel(id)}</label>)}</div>
      <h3>Included clients</h3>
      <div>{(Object.keys(harnessNames) as UsageHarness[]).map(id => <label key={id}>
        <input type="checkbox" checked={!settings.excludedHarnesses.includes(id)}
          onChange={() => update.mutate({ excludedHarnesses: toggle(settings.excludedHarnesses, id) })} />{harnessNames[id]}</label>)}</div>
      <label>Keep history for <select value={settings.retentionDays} onChange={event => update.mutate({ retentionDays: Number(event.target.value) })}>
        {[...new Set([1, 7, 14, 30, 60, 90, 180, 365, settings.retentionDays])].map(days =>
          <option value={days} key={days}>{days} {days === 1 ? "day" : "days"}</option>)}
      </select></label>
      <p>Shortening retention immediately removes older samples. Deletion leaves native session logs untouched.</p>
      <footer>
        {confirm ? <><button type="button" onClick={() => update.mutate({ clear: true })}>Confirm deletion</button>
          <button type="button" onClick={() => setConfirm(false)}>Cancel</button></>
          : <button type="button" disabled={!report.data?.stored} onClick={() => setConfirm(true)}>Delete history ({report.data?.stored ?? 0})</button>}
        <a href="#/usage">Open usage</a>
      </footer>
    </fieldset>}
  </div></section>;
}
