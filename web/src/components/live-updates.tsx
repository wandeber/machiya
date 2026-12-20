import { ArrowRight, CalendarDays, Check, ChevronRight, Cloud, Copy, ExternalLink, Laptop, LoaderCircle, Mail,
  MessageCircle, Radio, Send, ShieldCheck, Terminal, Unplug, Zap } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { RelayState, RelayStatus, Service } from "@/lib/relay";
import s from "./live-updates.module.css";

const rooms = [
  { id: "teams", label: "Teams", hint: "Messages in your chats", Icon: MessageCircle },
  { id: "mail", label: "Outlook", hint: "Inbox changes", Icon: Mail },
  { id: "calendar", label: "Calendar", hint: "Changes in your mailbox calendar", Icon: CalendarDays }
] as const;
const states = { off: "Not configured", paused: "Disconnected", connecting: "Connecting", reconnecting: "Reconnecting", connected: "Connected" };
const time = (value: number) => new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

function Connection({ status }: { status: RelayStatus }) {
  const live = status.state === "connected";
  return <header className={s.intro} data-live={live}>
    <div>
      <span className={s.kicker}><Radio size={14}/> {states[status.state]}</span>
      <h1>Live updates</h1>
      <p>{status.url ? status.url : "Get Microsoft updates as they happen, with one optional service in your Cloudflare account."}</p>
    </div>
    <div className={s.signal} aria-hidden="true">
      <span><Cloud size={29}/></span><i/><span><Laptop size={28}/></span>
    </div>
  </header>;
}

function Manual({ status, relay }: { status: RelayStatus; relay: RelayState }) {
  const [copied, setCopied] = useState<"copied" | "select">();
  return <div className={s.steps}>
    <p>Use your own terminal with <a target="_blank" rel="noopener noreferrer" href="https://nodejs.org/en/download">Node.js 24 LTS <ExternalLink size={12}/></a> and npm. No global installation is needed.</p>
    {!status.command ? <>
      <p>Prepare a private local folder with the bundled Worker, its configuration and a pairing secret. Keep this folder private.</p>
      <button className={s.primary} type="button" onClick={() => relay.run("prepare")}>Prepare local files <ArrowRight size={16}/></button>
    </> : <>
      <p>Run this command to download the pinned Wrangler CLI, sign in to Cloudflare and deploy. Check the account in the browser before authorizing.</p>
      <div className={s.command}>
        <code>{status.command}</code>
        <button type="button" onClick={async () => {
          try { await navigator.clipboard.writeText(status.command!); setCopied("copied"); }
          catch { setCopied("select"); }
        }}>{copied === "copied" ? <Check size={14}/> : <Copy size={14}/>}{copied === "copied" ? "Copied" : "Copy"}</button>
        {copied === "select" && <small role="status">Select the command above and copy it manually.</small>}
      </div>
      <form className={s.form} onSubmit={event => {
        event.preventDefault();
        void relay.run("connect", { url: new FormData(event.currentTarget).get("url") });
      }}>
        <label>Published Worker URL<input name="url" required type="url" placeholder={"https://" + status.name + ".your-name.workers.dev"} autoComplete="off" spellCheck={false}/></label>
        <button className={s.primary}>Connect &amp; test <ArrowRight size={16}/></button>
      </form>
    </>}
  </div>;
}

function Setup({ status, relay }: { status: RelayStatus; relay: RelayState }) {
  const [manual, setManual] = useState(!!status.command);
  function deploy(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const token = data.get("token");
    (form.elements.namedItem("token") as HTMLInputElement).value = "";
    void relay.run("deploy", { accountId: data.get("accountId"), token });
  }
  return <div className={s.setup}>
    <h2>Set up your Cloudflare Worker</h2>
    <div className={s.tabs}>
      <button type="button" aria-pressed={!manual} onClick={() => setManual(false)}><Zap size={15}/>Deploy here</button>
      <button type="button" aria-pressed={manual} onClick={() => setManual(true)}><Terminal size={15}/>Use Terminal</button>
    </div>
    {manual ? <Manual status={status} relay={relay}/> :
      <form className={s.form} onSubmit={deploy} autoComplete="off">
        <p>Open <a href="https://dash.cloudflare.com/?to=/:account/workers-and-pages" target="_blank" rel="noopener noreferrer">Workers &amp; Pages <ExternalLink size={12}/></a> to find your account ID and enable your workers.dev subdomain.</p>
        <label>Account ID<input name="accountId" placeholder="32 hexadecimal characters" required pattern="[a-fA-F0-9]{32}" spellCheck={false} autoCapitalize="none"/></label>
        <p><a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener noreferrer">Create a custom token <ExternalLink size={12}/></a> with <strong>Account → Workers Scripts → Edit</strong>. Limit it to this account and set a short expiry.</p>
        <label>Temporary API token<input name="token" type="password" autoComplete="new-password" placeholder="Used only for this deployment" required minLength={20} maxLength={256}/></label>
        <div className={s.submit}>
          <button className={s.primary} type="submit"><Cloud size={17}/>Deploy &amp; test</button>
          <small>Creates a public Worker and a SQLite Durable Object. You can revoke the token afterwards.</small>
        </div>
      </form>}
  </div>;
}

function Sources({ status, relay, onOpen }: { status: RelayStatus; relay: RelayState; onOpen: (room: Service) => void }) {
  return <section className={s.sources}>
    <h2>Notification sources</h2>
    <p>{status.state !== "connected" ? "Connect your Worker to enable these switches." : "Choose the accounts you want to update live."} Regular sync stays on as a backup.</p>
    {rooms.map(({ id, label, Icon, hint }) => {
      const accounts = status.accounts.filter(item => item.service === id);
      return <div key={id} className={s.group}>
        <button className={s.source} type="button" onClick={() => onOpen(id)}>
          <Icon size={17}/>{label}<ChevronRight size={14}/>
        </button>
        {!accounts.length && <small>Connect a Microsoft account in {id === "mail" ? "Mail" : label}.</small>}
        {accounts.map(item => <div key={item.account} className={s.account}>
          <div><strong>{item.label}</strong>
            <small>{item.needsConsent ? "Sign in again in Calendar and select Allow live updates." :
              item.enabled && item.expires && !item.issue ? "Expires " + time(item.expires) : hint}</small>
            {item.issue && <small className={s.problem}>{item.issue}</small>}
          </div>
          <button role="switch" type="button" aria-checked={item.enabled} aria-label={label + " · " + item.label}
            disabled={status.state !== "connected" || item.needsConsent}
            onClick={() => relay.run("watch", { service: id, account: item.account, enabled: !item.enabled })}><span/></button>
        </div>)}
      </div>;
    })}
    {status.plugins.map(plugin => <div key={plugin.id} className={s.group}>
      <div className={s.account}>
        <div><strong>{plugin.label}</strong>
          <small>{plugin.delivery === "notification" ? "Change notices only" :
            "Stores " + (plugin.delivery === "json" ? "JSON" : "raw data") + " in your Cloudflare account until acknowledged or expired."}</small>
          {plugin.issue && <small className={s.problem}>{plugin.issue}</small>}
        </div>
        <button role="switch" type="button" aria-checked={plugin.enabled} aria-label={plugin.label}
          disabled={status.state !== "connected"} onClick={() => relay.run("plugin", { id: plugin.id, enabled: !plugin.enabled })}><span/></button>
      </div>
    </div>)}
    <div className={s.group}>
      <strong className={s.source}><Send size={16}/>Telegram</strong>
      <small>Uses TDLib directly when connected. Apple Mail and local Outlook use periodic sync.</small>
    </div>
  </section>;
}

export function LiveUpdates({ relay, onOpen }: { relay: RelayState; onOpen: (room: Service) => void }) {
  const { query, busy, error, run } = relay;
  const [confirm, setConfirm] = useState(false);
  const status = query.data;
  if (!status) return <div className={s.page}><p role="status">{query.isError ? "Unable to load live updates." : "Loading live updates…"}</p></div>;
  const paused = status.state === "paused";
  const active = status.pendingRemoval || status.accounts.some(account => account.enabled) || status.plugins.some(plugin => plugin.enabled);
  return <main className={s.page}>
    <div className={s.wrap}>
      <Connection status={status}/>
      <div className={s.privacy}>
        <ShieldCheck size={20}/><p><strong>Your computer, your Cloudflare account.</strong> No data goes to Machiya servers.
          Microsoft sends change notices to your Worker. This device fetches messages and events directly from Microsoft. Your Microsoft credentials stay here.</p>
      </div>
      {busy && <p className={s.busy} role="status"><LoaderCircle size={16}/>{busy === "deploy" ? "Deploying your Worker and testing delivery…" : "Updating connection…"}</p>}
      {(error || status.issue) && <p className={s.alert} role="alert">{error || status.issue}</p>}
      {!status.available ? <p>This build does not support private Microsoft account storage. Local sources still use regular sync.</p> :
      <fieldset disabled={!!busy} className={s.split}>
        <div>
          <section className={s.main}>
            {!status.url ? <Setup relay={relay} status={status}/> : <>
              <h2>Personal relay</h2>
              <dl className={s.metrics}>
                <dt>Secure socket</dt><dd>{states[status.state]}</dd>
                <dt>Last round trip</dt><dd>{status.lastTest ? time(status.lastTest) : "Not tested this session"}</dd>
                <dt>Last notification</dt><dd>{status.lastEvent ? time(status.lastEvent) : "None this session"}</dd>
              </dl>
              <div className={s.actions}>
                <button className={s.primary} type="button" onClick={() => run(paused ? "connect" : "test")}><Radio size={16}/>{paused ? "Connect & test" : "Test connection"}</button>
                {!paused && <button className={s.secondary} type="button" disabled={active} onClick={() => run("disconnect")}><Unplug size={15}/> Disconnect</button>}
              </div>
              {active && <small>{status.pendingRemoval ? "Removal pending. Test the connection to retry." : "Turn off all sources before disconnecting."}</small>}
              {paused && <p>If deployment just finished, allow a moment for workers.dev to become available.</p>}
            </>}
          </section>
          <p className={s.note}>Designed for <a href="https://developers.cloudflare.com/durable-objects/platform/pricing/" target="_blank" rel="noopener noreferrer">Workers Free <ExternalLink size={12}/></a>. Your account limits and any paid plan charges apply.</p>
          {status.name && (!status.url || paused) && <div className={s.reset}>
            {confirm && <p>Remove the local pairing key? The Worker will remain in Cloudflare. Delete it there if you no longer need it.</p>}
            <button type="button" onClick={() => { if (confirm) void run("reset"); setConfirm(!confirm); }}>{confirm ? "Forget pairing key" : "Reset setup"}</button>
            {confirm && <button type="button" onClick={() => setConfirm(false)}>Cancel</button>}
          </div>}
        </div>
        <Sources status={status} relay={relay} onOpen={onOpen}/>
      </fieldset>}
    </div>
  </main>;
}
