"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, CircleCheck, RefreshCw, ShieldCheck, SlidersHorizontal, UserRound } from "lucide-react";
import { agentDefinitionHttp } from "@/lib/api";
import { desktopWindow } from "@/lib/desktop-console";
import { SaveStatus, SettingToggle } from "./setting-controls";
import styles from "./office-settings.module.css";

type RecoveryAccount = { id: string; label: string; enabled: boolean; allowCredits: boolean; external?: boolean };
const recoveryPath = "/api/control/usage/codex-recovery";
const recoveryKey = ["office", "usage", "codex-recovery"];

function useAccounts() {
  return useQuery({
    queryKey: recoveryKey,
    queryFn: ({ signal }) => agentDefinitionHttp<RecoveryAccount[]>(recoveryPath, { signal }),
    staleTime: 15_000, refetchInterval: 60_000, retry: false
  });
}

function RecoveryCheck({ disabled }: { disabled: boolean }) {
  const client = useQueryClient();
  const check = useMutation({
    mutationFn: () => agentDefinitionHttp(recoveryPath + "/check", { method: "POST" }),
    onSuccess: () => client.invalidateQueries({ queryKey: ["office", "usage", "limits"] })
  });
  return <div className={styles.actions}>
    <button className={styles.button} type="button" disabled={check.isPending || disabled} onClick={() => check.mutate()}>
      <RefreshCw size={14} />{check.isPending ? "Checking…" : "Check now"}
    </button>
    {check.isSuccess && <span className={styles.status} role="status"><CircleCheck size={14}/>Check complete</span>}
    {check.isError && <span className={styles.error} role="alert">{check.error.message}</span>}
  </div>;
}

export function RecoverySummary() {
  const accounts = useAccounts();
  const active = accounts.data?.filter(account => account.enabled);
  if (!accounts.data?.length) return null;
  return <div className={styles.summary}>
    <ShieldCheck size={19} aria-hidden="true"/>
    <div><strong>Codex quota recovery</strong><small>{active?.length
      ? "Enabled for " + active.map(account => account.label).join(", ") : "Off for all accounts"}</small></div>
    {desktopWindow() !== "chat" && <a className={styles.button} href="#/quota-recovery"><SlidersHorizontal size={14}/>Manage</a>}
    {!!active?.length && <RecoveryCheck disabled={false}/>}
  </div>;
}

export function RecoverySettings() {
  const client = useQueryClient();
  const accounts = useAccounts();
  const save = useMutation({
    mutationFn: ({ id, enabled, allowCredits, external }: RecoveryAccount) =>
      agentDefinitionHttp(recoveryPath, { method: "POST", body: JSON.stringify({ accountId: id, enabled, allowCredits, external }) }),
    onSuccess: () => client.invalidateQueries({ queryKey: recoveryKey })
  });
  const active = accounts.data?.filter(account => account.enabled).length ?? 0;
  return <section aria-labelledby="recovery-title">
    <div className={styles.heading}>
      <h2 id="recovery-title">Codex quota recovery</h2>
      <a href="#/usage/limits">Account limits <ArrowUpRight size={14}/></a>
    </div>
    <p className={styles.intro}>Choose which accounts can resume interrupted work after Codex confirms capacity. The thread, account and model stay the same.</p>
    {accounts.isPending && <p role="status">Reading recovery preferences…</p>}
    {accounts.isError && <p className={styles.error} role="alert">Could not load recovery settings. <button onClick={() => void accounts.refetch()}>Retry</button></p>}
    {accounts.data?.length === 0 && <div className={styles.empty}>
      <ShieldCheck size={24}/><h3>{desktopWindow() && window.__AGENT_CONTROL_PLATFORM__ === "macos"
        ? "No local Codex accounts found" : "Recovery settings are available in Agent Control for macOS"}</h3>
      <p>Use a signed-in Codex profile in Desktop. You can also manage recovery with agentctl on macOS and Linux.</p>
    </div>}
    {!!accounts.data?.length && <>
      <div className={styles.summary}>
        <ShieldCheck size={20} aria-hidden="true" />
        <div><strong>{active} of {accounts.data.length} enabled</strong><small>Checking now may resume eligible work.</small></div>
        <RecoveryCheck disabled={save.isPending || !active}/>
      </div>
      {accounts.data.map(account => <fieldset disabled={save.isPending} key={account.id} className={styles.card} aria-label={account.label}>
        <div className={styles.cardHeader}>
          <UserRound size={16} aria-hidden="true"/><strong>{account.label}</strong>
          <span className={styles.badge} data-on={account.enabled}>{account.enabled ? "Enabled" : "Off"}</span>
        </div>
        <SettingToggle label="Resume when capacity returns" checked={account.enabled}
          detail="Managed Codex CLI threads. Turning this off pauses existing waits and clears the permissions below."
          onChange={enabled => save.mutate({ ...account, enabled })}/>
        <SettingToggle label="Include verified local threads" disabled={!account.enabled} checked={!!account.external}
          detail="Applies to future limits in Codex Desktop and external or attached CLI sessions with verified control."
          onChange={external => save.mutate({ ...account, external })}/>
        <SettingToggle label="Allow use of existing credits" disabled={!account.enabled} checked={account.allowCredits}
          detail="May spend credits already on this account. Agent Control never purchases credits."
          onChange={allowCredits => save.mutate({ ...account, allowCredits })}/>
        {save.variables?.id === account.id && <SaveStatus pending={save.isPending} saved={save.isSuccess} error={save.error?.message}/>}
      </fieldset>)}
      <p className={styles.note}>Flows, Pi and OpenChamber require manual recovery. A quota wait never asks you to answer a question.</p>
    </>}
  </section>;
}
