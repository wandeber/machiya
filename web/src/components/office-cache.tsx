"use client";

import { useState } from "react";
import { ArrowUpRight, Clock3, Database, History, ShieldCheck, SlidersHorizontal, Trash2 } from "lucide-react";
import { desktopWindow } from "@/lib/desktop-console";
import { SaveStatus, SettingToggle } from "./setting-controls";
import settingsStyles from "./office-settings.module.css";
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
  const ratio = input && fresh !== undefined ? (input - fresh) / input : undefined;
  return <div>
    <dl className={styles.counters}>
      <div><dt>Input tokens</dt><dd>{format(input)}</dd></div>
      <div><dt><i className={styles.read}/>Reused</dt><dd>{format(cacheRead)}</dd></div>
      <div><dt><i className={styles.fresh}/>Unreused</dt><dd>{format(fresh)}</dd></div>
      <div data-hit={ratio !== undefined && ratio > 0}><dt>Cache hit</dt><dd>{hit(tokens)}</dd></div>
    </dl>
    {ratio !== undefined && <div className={styles.mix} role="meter" aria-label="Share of reused input"
      aria-valuenow={ratio * 100} aria-valuemin={0} aria-valuemax={100} aria-valuetext={hit(tokens)}>
      <i style={{ width: ratio * 100 + "%" }}/>
    </div>}
    <dl className={styles.extra}>
      <div><dt>Cache write</dt><dd>{format(tokens.cacheWrite)}</dd></div>
      <div><dt>Output</dt><dd>{format(tokens.output)}</dd></div>
      <div><dt>Reasoning</dt><dd>{format(tokens.reasoning)}</dd></div>
    </dl>
  </div>;
}

export function LastTurn({ turn, harness }: { turn: TurnUsage; harness: UsageHarness }) {
  const following = { automatic: "automatic continuation", retry: "retry", compaction: "compaction",
    unknown: "unclassified request", user: "additional input" };
  return <section className={styles.turn} aria-label="Last user turn">
    <div className={styles.head}>
      <h4>Last user turn · First request</h4>
      <span className={styles.pause} title="Approximate time since the preceding metered response in this thread">
        <Clock3 size={13}/>Pause {turn.gapMs === undefined ? "—" : duration(turn.gapMs)}
      </span>
    </div>
    <p>{[turn.model, turn.effort, turn.provider, harnessNames[harness], accountLabel(turn.account),
      new Date(turn.startedAt).toLocaleString()].filter(Boolean).join(" · ")}</p>
    <Counters tokens={turn.first} />
    {turn.following && <p>Later activity · {following[turn.following]}</p>}
    <details><summary>Whole turn · {turn.calls} {turn.calls === 1 ? "call" : "calls"} · {format(turn.total.input)} input</summary>
      <Counters tokens={turn.total} />
    </details>
    <p>Input includes context. Pause is approximate. A dash means the counter is unavailable.</p>
  </section>;
}

function Group({ group }: { group: CacheGroup }) {
  const { account, harness, model, provider, observations, estimate, bins, longestMs } = group;
  const samples = bins.reduce((total, bin) => total + bin.samples, 0);
  return <article className={styles.group}>
    <div className={styles.head}>
      <h4>{model ?? "Unknown model"} · {harnessNames[harness]}</h4>
      <span className={styles.pause}>{samples} comparable / {observations} turns</span>
    </div>
    <p>{accountLabel(account)} · {provider ?? "Unknown provider"}</p>
    <div className={styles.finding}>
      <strong>{longestMs !== undefined && longestMs > 86_400_000 ? "Reuse observed after 24 h · Upper bound unknown"
        : estimate ? "Estimated decline · " + edge(estimate.fromMinutes) + " – " + edge(estimate.throughMinutes) + " · " + estimate.confidence + " confidence"
        : "Insufficient evidence for a duration estimate"}</strong>
      <p>Longest pause with observed reuse · {longestMs === undefined ? "—" : duration(longestMs)}</p>
    </div>
    {samples > 0 && <table aria-label="Reuse by pause length">
      <thead><tr><th>Pause</th><th>Hits / calls</th><th>Hit rate</th><th>Input reused</th></tr></thead>
      <tbody>{bins.map(({ throughMinutes, samples, hits, reuse }, i) => <tr key={i}>
        <td>{throughMinutes ? (i ? edge(bins[i - 1].throughMinutes!) + " – " : "≤ ") + edge(throughMinutes) : "> 24 h"}</td>
        <td>{samples ? hits + " / " + samples : "—"}</td>
        <td><span className={styles.rate}>{samples > 0 && <span aria-hidden="true"><i style={{ width: hits / samples * 100 + "%" }}/></span>}
          <span>{samples ? percent.format(hits / samples) : "—"}</span></span></td>
        <td>{samples && reuse !== undefined ? percent.format(reuse) : "—"}</td>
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
  if (report.isError) return <p role="alert">Unable to load cache statistics. <button onClick={() => void report.refetch()}>Retry</button></p>;
  if (!report.data) return <p role="status">Reading local observations…</p>;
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
    <div className={styles.head}>
      <div><h3>Cache performance</h3>
        <p>{scope.threadId ? "Selected thread" : scope.projectId ? "Selected project" : "All projects on this host"} · {days} {days === 1 ? "day" : "days"}</p>
      </div>
      <div className={styles.tools}>
        <span className={settingsStyles.badge} data-on={settings.collect}>History {settings.collect ? "on" : "off"}</span>
        {desktopWindow() !== "chat" && <a href="#/usage-privacy"><SlidersHorizontal size={14}/> Usage &amp; privacy</a>}
      </div>
    </div>
    {(all.length > 0 || account || harness || provider || model) && <div className={styles.filters}>
      {filter("Account", account, setAccount, "account")}{filter("Client", harness, setHarness, "harness")}
      {filter("Provider", provider, setProvider, "provider")}{filter("Model", model, setModel, "model")}
    </div>}
    {!groups.length && <div className={styles.empty}>
      <History size={23} aria-hidden="true"/>
      <strong>{all.length ? "No matching samples" : settings.collect ? "Waiting for measured turns" : "Cache history is off"}</strong>
      {all.length ? <button type="button" onClick={() => { setAccount(""); setHarness(""); setProvider(""); setModel(""); }}>Clear filters</button>
        : <p>{settings.collect ? "New activity is checked every minute. Try a longer period or a different thread."
          : "Enable collection in Usage & privacy to compare future turns. You can still view available counters in each thread."}</p>}
    </div>}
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
  const [confirm, setConfirm] = useState<"delete" | number>();
  const native = useQuery({ queryKey: ["office", "usage", "days=7&page=0"], staleTime: 60_000, retry: false,
    queryFn: ({ signal }) => agentDefinitionHttp<UsageDashboard>("/api/control/usage?days=7&page=0", { signal }) });
  const report = useReport(7);
  const update = useMutation({
    mutationFn: (change: Partial<CachePreferences> | { clear: true }) =>
      agentDefinitionHttp<CacheReport>(url(7), { method: "POST", body: JSON.stringify(change) }),
    onSuccess: data => {
      client.setQueryData([...cacheKey, 7, ""], data);
      void client.invalidateQueries({ queryKey: ["office", "usage"], predicate: query => query.queryKey[2] !== "limits" });
      setConfirm(undefined);
    }
  });
  const settings = report.data?.settings;
  const accounts = [...new Set([...(native.data?.cacheAccounts ?? []), ...(report.data?.accounts ?? []), "unknown"])];
  const stored = report.data?.stored ?? 0;
  const ui = settingsStyles;
  const clients = Object.keys(harnessNames) as UsageHarness[];
  return <section aria-labelledby="privacy-title">
    <div className={ui.heading}>
      <h2 id="privacy-title">Cache statistics</h2>
      <a href="#/usage/cache">Cache performance <ArrowUpRight size={14}/></a>
    </div>
    <p className={ui.intro}>Measure reuse from local activity. Agent Control never sends test prompts to check the cache.</p>
    {report.isError && <p className={ui.error} role="alert">Could not read settings. <button onClick={() => void report.refetch()}>Retry</button></p>}
    {report.isPending && <p role="status">Reading settings…</p>}
    {settings && <fieldset className={styles.privacy} disabled={update.isPending || report.isError}>
      <div className={ui.card}>
        <SettingToggle label="Show last user turn from native records" checked={settings.showLast}
          detail="See the first request separately from the whole turn in conversations and usage reports."
          onChange={showLast => update.mutate({ showLast })}/>
        <SettingToggle label="Collect history for duration estimates" checked={settings.collect}
          detail="Starts with new activity. Turning it off immediately stops new samples and preserves existing history."
          onChange={collect => update.mutate({ collect })}/>
      </div>
      <div className={ui.heading}>
        <h2>Included activity</h2>
        <SaveStatus pending={update.isPending} saved={update.isSuccess} error={update.error?.message}/>
      </div>
      <div className={ui.card}>
        <details open>
          <summary>Accounts <small>{accounts.filter(id => !settings.excludedAccounts.includes(id)).length} of {accounts.length}</small></summary>
          <p>Match the local ID shown in a thread. New accounts are included by default.</p>
          {native.isError && <p role="alert">Recent account identifiers could not be loaded.</p>}
          <div className={ui.choices}>{accounts.map(id => <label key={id}><input type="checkbox" checked={!settings.excludedAccounts.includes(id)}
            onChange={() => update.mutate({ excludedAccounts: toggle(settings.excludedAccounts, id) })} />{accountLabel(id)}</label>)}</div>
        </details>
        <details open>
          <summary>Clients <small>{clients.length - settings.excludedHarnesses.length} of {clients.length}</small></summary>
          <div className={ui.choices}>{clients.map(id => <label key={id}>
            <input type="checkbox" checked={!settings.excludedHarnesses.includes(id)}
              onChange={() => update.mutate({ excludedHarnesses: toggle(settings.excludedHarnesses, id) })} />{harnessNames[id]}</label>)}</div>
        </details>
      </div>
      <div className={ui.heading}><h2>Local history</h2><span className={ui.badge} data-on={settings.collect}>{settings.collect ? "Collecting" : "Collection off"}</span></div>
      <div className={ui.card}>
        <label className={ui.row}>
          <span><strong>Keep history for</strong><small>Older samples are removed automatically.</small></span>
          <select aria-label="Keep history for" value={typeof confirm === "number" ? confirm : settings.retentionDays} onChange={event => {
            const retentionDays = Number(event.target.value);
            if (stored && retentionDays < settings.retentionDays) setConfirm(retentionDays);
            else { setConfirm(undefined); update.mutate({ retentionDays }); }
          }}>
            {[...new Set([1, 7, 14, 30, 60, 90, 180, 365, settings.retentionDays])].sort((a,b) => a-b).map(days =>
              <option value={days} key={days}>{days} {days === 1 ? "day" : "days"}</option>)}
          </select>
        </label>
        <div className={ui.actions}>
          {confirm !== undefined ? <>
            <strong>{confirm === "delete" ? "Delete all collected samples?" : "Remove samples older than " + confirm + (confirm === 1 ? " day?" : " days?")}</strong>
            <button type="button" className={ui.danger} onClick={() => update.mutate(confirm === "delete" ? { clear: true } : { retentionDays: confirm })}>
              {confirm === "delete" ? "Confirm deletion" : "Apply retention"}
            </button>
            <button type="button" onClick={() => setConfirm(undefined)}>Cancel</button></>
            : <><Database size={15}/><span>{number.format(stored)} {stored === 1 ? "sample" : "samples"}</span>
              <button type="button" className={ui.danger} disabled={!stored} onClick={() => setConfirm("delete")}><Trash2 size={14}/>Delete history</button></>}
        </div>
      </div>
      <p className={ui.note}><ShieldCheck size={14} className={styles.inlineIcon}/> History stores counters, times, client and model details and pseudonymous references on this host. Deletion leaves native session logs untouched.</p>
    </fieldset>}
  </section>;
}
