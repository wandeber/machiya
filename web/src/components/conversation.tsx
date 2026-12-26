"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AudioLines, Box, Check, ChevronDown, Folder, Headphones, LoaderCircle, LockKeyhole, Pi,
  RefreshCw, SquareTerminal, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { codexAccounts, dictationCapability, optionKey, options, projects, readDictation, saveDictation, send, transcribe,
  type ChatHarness, type ChatLocation, type ChatReceipt, type ChatTarget, type Dictation, type LocalDictationModel } from "@/lib/chat";
import { ChatComposer } from "./chat-composer";
import { projectDirectory, projectFolderExample, projectFolderName } from "@/lib/office";
import styles from "./conversation.module.css";

function Sheet({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const modal = ref.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  return <dialog className={styles.sheet} ref={ref} aria-label={title} onCancel={event => {
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>
    <header className={styles.top}><h2>{title}</h2>
      <button type="button" onClick={close} aria-label={"Close " + title}><X size={17}/></button>
    </header>
    {children}
  </dialog>;
}

const localModelNames: Record<LocalDictationModel, string> = {
  "qwen3-asr": "Qwen3-ASR · 0.6B",
  "whisper-base": "Whisper Base · CPU",
};

const localModelSetup: Record<LocalDictationModel, string> = {
  "qwen3-asr": "Runs on Apple silicon. The first use downloads the model once (1.88 GB) and may take a few minutes.",
  "whisper-base": "Runs on Windows x64 using the CPU. The first use downloads the multilingual model once (about 145 MB). Requires the Microsoft Visual C++ Redistributable (x64).",
};

function DictationSettings({ current, localModel, onSave, close }: {
  current: Dictation; localModel?: LocalDictationModel | null; onSave: (next: Dictation) => void; close: () => void;
}) {
  const [external, choose] = useState(current.mode === "external");
  const [endpoint, setEndpoint] = useState(current.mode === "external" ? current.endpoint : "http://localhost:43556/v1/audio/transcriptions");
  const [model, setModel] = useState(current.mode === "external" ? current.model : "qwen-0.6b");
  const [error, setError] = useState("");
  return <Sheet title="Dictation settings" close={close}>
    <form className={styles.fields} onSubmit={event => {
      event.preventDefault();
      const next: Dictation = external ? { mode: "external", endpoint: endpoint.trim(), model: model.trim() } : { mode: "local" };
      try { saveDictation(next); onSave(next); close(); }
      catch (error) { setError(error instanceof Error ? error.message : "Could not save your preference."); }
    }}>
      <div className={styles.choices}>
        <button type="button" aria-pressed={!external} disabled={localModel === null} onClick={() => choose(false)}><AudioLines size={17}/>Built in</button>
        <button type="button" aria-pressed={external} onClick={() => choose(true)}><Headphones size={17}/>Shared server</button>
      </div>
      {external ? <>
        <p>Send recordings to an OpenAI-compatible transcription server on this computer. Machiya will skip loading its own model.</p>
        <label>Endpoint<input type="url" required value={endpoint} onChange={event => setEndpoint(event.target.value)} /></label>
        <label>Transcription model<input required maxLength={200} value={model} onChange={event => setModel(event.target.value)} /></label>
      </> : localModel === null ? <p>Set up a shared server to use dictation on this host.</p> : <>
        <strong>{localModel ? localModelNames[localModel] : "Built-in dictation"}</strong>
        <p>{localModel ? localModelSetup[localModel] : "Transcribes on the Machiya host. The first use may download the model."} The model stays in memory for two minutes after use.</p>
        <p>Requires uv and FFmpeg 6.1 or later on the Machiya host. Each recording can last up to five minutes.</p>
      </>}
      {error && <span role="alert">{error}</span>}
      <button className={styles.save} type="submit" disabled={!external && localModel === null}><Check size={16}/>Save for all chats</button>
    </form>
  </Sheet>;
}

function Compose({ target, draftKey, onSent, autoFocus, onSending }: {
  target: ChatTarget; draftKey: string; onSent?: (result: ChatReceipt) => void; autoFocus?: boolean;
  onSending?: (sending: boolean) => void;
}) {
  const cache = useQueryClient();
  const key = optionKey(target);
  const isNew = "harness" in target;
  const [choice, setChoice] = useState<{key: string; model?: string; effort?: string}>();
  const [settings, configure] = useState(false);
  const [voice, setVoice] = useState(readDictation);
  const [status, setStatus] = useState("");
  const ready = !isNew || !!target.directory;
  const { data, isPending, error, refetch } = useQuery({
    queryKey: ["chat-options", key], queryFn: ({ signal }) => options(key, signal), enabled: ready,
    retry: false, networkMode: "always", staleTime: 10_000, gcTime: 60_000,
    refetchInterval: query => !isNew && query.state.data?.queued ? 4_000 : !isNew && query.state.data?.reason ? 12_000 : false
  });
  const { data: dictation } = useQuery({
    queryKey: ["chat-dictation-capability"], queryFn: ({ signal }) => dictationCapability(signal),
    retry: false, networkMode: "always", staleTime: 60_000,
  });
  const selected = choice?.key === key ? choice : data;
  const model = data?.models.find(m => m.id === selected?.model);
  const effort = model?.efforts?.includes(selected?.effort ?? "") ? selected?.effort : model?.defaultEffort;
  const reason = error?.message || data?.reason;
  const needsModel = !!data?.models.length && !model && (isNew || !("id" in target && target.id?.startsWith("codex:")));
  const localModel = dictation?.localModel;
  const dictationUnavailable = voice.mode === "local" && localModel === null;
  const voiceLabel = voice.mode === "external" ? voice.model + " · shared"
    : localModel ? localModelNames[localModel] : dictationUnavailable ? "Built-in unavailable" : "Built in";
  useEffect(() => {
    if (!status) return;
    const timeout = setTimeout(() => setStatus(""), 3800);
    return () => clearTimeout(timeout);
  }, [status]);
  const notice = reason ? <div className={styles.notice} role="status">
    <LockKeyhole size={13}/><span>{reason}</span>
    <button type="button" aria-label="Refresh chat availability" onClick={() => void refetch()}><RefreshCw size={14}/></button>
  </div> : null;
  if (!isNew && notice) return notice;
  if (!isNew && isPending) return <div className={styles.notice} role="status"><LoaderCircle size={14}/>Checking conversation…</div>;
  return <>
    <ChatComposer draftKey={draftKey} models={data?.models ?? []} model={model?.id} effort={effort}
      autoFocus={autoFocus} placeholder={isNew ? "What should this agent work on?" : "Message this agent"}
      context={notice ?? ((status || isPending || needsModel || data?.note) ? <span className={styles.note} role="status">
        {status || (!ready ? "Choose a project" : isPending ? "Loading available models…" : needsModel ? "Choose a model below" : data?.note)}
      </span> : undefined)}
      canSubmit={!!data && !reason && !needsModel}
      onModel={model => setChoice({ key, model })} onEffort={effort => setChoice({ key, model: model?.id, effort })}
      onDictationSettings={() => configure(true)} dictationLabel={voiceLabel} dictationUnavailable={dictationUnavailable}
      transcribe={(audio, signal) => transcribe(audio, signal, voice)}
      onSend={async text => {
        onSending?.(true);
        try {
          const receipt = await send(target, text, { model: model?.id, effort });
          setStatus(receipt.queued ? "Message queued" : "Message sent");
          onSent?.(receipt);
          void cache.invalidateQueries({ queryKey: ["activity"] });
          if (!isNew) {
            void cache.invalidateQueries({ queryKey: ["chat-options", key] });
            void cache.invalidateQueries({ queryKey: ["activity-messages", receipt.id] });
            if (receipt.agentId) void cache.invalidateQueries({ queryKey: ["messages", receipt.agentId] });
          }
        } finally { onSending?.(false); }
      }}/>
    {settings && <DictationSettings current={voice} localModel={localModel} onSave={setVoice} close={() => configure(false)}/>}
  </>;
}

export function ReplyBox({ id, agentId, onSent }: { id?: string; agentId?: string; onSent?: () => void }) {
  const draftKey = agentId ? "control:" + agentId : id!;
  return <div className={styles.reply}>
    <Compose key={draftKey} target={agentId ? { agentId, ...(id?.startsWith("codex:") ? { id } : {}) } : { id: id! }} draftKey={draftKey} onSent={onSent}/>
  </div>;
}

const harnesses = [
  { id: "codex-cli", name: "Codex CLI", Icon: SquareTerminal },
  { id: "pi", name: "Pi", Icon: Pi },
  { id: "openchamber", name: "OpenChamber", Icon: Box }
] as const;

export function NewChat({ initialProject, projectId, close, onStarted, room }: {
  initialProject?: string; projectId?: string; close: () => void;
  room?: ChatLocation & { name: string };
  onStarted: (receipt: ChatReceipt) => void;
}) {
  const { data, error } = useQuery({ queryKey: ["chat-projects"], queryFn: ({ signal }) => projects(signal),
    retry: false, networkMode: "always" });
  const [harness, choose] = useState<ChatHarness>("codex-cli");
  const [account, chooseAccount] = useState("");
  const accounts = useQuery({ queryKey: ["codex-accounts"], queryFn: ({ signal }) => codexAccounts(signal),
    enabled: harness === "codex-cli", retry: false, networkMode: "always" });
  const codexAccount = harness === "codex-cli" && account ? account : undefined;
  const [title, setTitle] = useState("");
  const [path, setPath] = useState<string>();
  const [custom, setCustom] = useState("");
  const [sandbox, setSandbox] = useState<"read_only" | "workspace">("read_only");
  const [sending, setSending] = useState(false);
  const preferred = initialProject || (projectId ? data?.find(p => p.id === projectId)?.directory : data?.[0]?.directory);
  const current = path ?? preferred ?? "";
  const manual = current === "other";
  const [submitted, lookup] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => lookup(custom.trim()), 450);
    return () => clearTimeout(timer);
  }, [custom]);
  const directory = manual ? (submitted === custom.trim() ? projectDirectory(submitted) : "") : current;
  const folders = [...new Set([...(preferred ? [preferred] : []), ...(data ?? []).map(p => p.directory)])];
  const location = room && { companyId: room.companyId, departmentId: room.departmentId };
  return <Sheet title={room ? "New chat · " + room.name : "New chat"} close={() => { if (!sending) close(); }}>
    <div className={styles.fields}>
      <fieldset disabled={sending}>
        <legend>Harness</legend>
        <div className={styles.choices}>{harnesses.map(({ id, name, Icon }) =>
          <button type="button" key={id} onClick={() => choose(id)} aria-pressed={harness === id}>
            <Icon size={17}/>{name}
          </button>)}</div>
        {harness === "codex-cli" && (account || accounts.data?.some(item => item.id !== "default")) && <label>Codex account
          <span className={styles.select}>
            <select aria-label="Codex account" value={account} onChange={event => chooseAccount(event.target.value)}>
              <option value="">Default</option>
              {accounts.data?.filter(item => item.id !== "default").map(item =>
                <option key={item.id} value={item.id}>{item.label}</option>)}
              {account && !accounts.data?.some(item => item.id === account) && <option value={account} disabled>Account unavailable</option>}
            </select><ChevronDown size={14}/>
          </span>
        </label>}
        <div className={styles.row}>
          <label>Project
            <span className={styles.select}>
              <Folder size={15}/>
              <select aria-label="Project" title={directory} disabled={!!room} value={current} onChange={event => setPath(event.target.value)}>
                {!current && <option value="">Select a project</option>}
                {folders.map(folder => <option key={folder} value={folder}>
                  {projectFolderName(folder) + "  ·  " + folder}
                </option>)}
                <option value="other">Other folder…</option>
              </select>
              {!room && <ChevronDown size={14}/>}
            </span>
          </label>
          {harness !== "openchamber" && <label>Access
            <span className={styles.select}>
              <select aria-label="Access" value={sandbox} onChange={e => setSandbox(e.target.value as typeof sandbox)}>
                <option value="read_only">Read only</option><option value="workspace">Workspace write</option>
              </select><ChevronDown size={14}/>
            </span>
          </label>}
        </div>
        {manual && <label>Full folder path<input value={custom} placeholder={projectFolderExample()}
          onChange={event => setCustom(event.target.value)}/></label>}
        {error && !directory && <span role="alert">{error.message}</span>}
        <label>Agent name <input maxLength={100} value={title} placeholder="Optional · pick a name for me" onChange={e => setTitle(e.target.value)}/></label>
      </fieldset>
      <Compose target={{ harness, directory, title, codexAccount, sandbox: harness === "openchamber" ? undefined : sandbox, location }}
        draftKey={"new:" + (room?.departmentId ?? projectId ?? "general")} onSent={onStarted} onSending={setSending} autoFocus/>
    </div>
  </Sheet>;
}
