"use client";

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { Expand, X, Check, ChevronDown, ChevronLeft, ChevronRight, Copy, Download, FileText, Inbox, Link2, LoaderCircle, MessageCircleQuestion, Mic, Package, Send, Square } from "lucide-react";
import { answerUserQuestion, reviewMediaUrl } from "@/lib/api";
import { readDictation, send, transcribe as transcribeAudio } from "@/lib/chat";
import { useConsoleSelection } from "./console-selection";
import { useInboxCard, type InboxControl } from "./office-inbox-control";
import { useChatDictation, type DictationRequest } from "./use-chat-dictation";
import type { NativeQuestionGroup } from "@/lib/activity";
import type { UserQuestionAnswers, UserQuestionRequest } from "@/lib/types";

// Keep Select All inside the focused piece of content, away from other cards
// and application chrome. Editable and read-only fields use native selection.
const selectable = {
  className: "question-content",
  tabIndex: 0,
  onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      window.getSelection()?.selectAllChildren(event.currentTarget);
    }
  }
};

function useQuestionDictation({ form, disabled, insert }: {
  form: RefObject<Element | null>;
  disabled: boolean;
  insert: (itemId: string, text: string) => void;
}) {
  const target = useRef<string | null>(null);
  const [activeItem, setActiveItem] = useState<string | null>(null);
  const insertRef = useRef(insert);
  useLayoutEffect(() => { insertRef.current = insert; }, [insert]);
  const voice = useChatDictation({
    transcribe: (audio, signal) => transcribeAudio(audio, signal, readDictation()),
    insert: text => {
      if (target.current) insertRef.current(target.current, text);
    },
    disabled, form
  });
  useEffect(() => {
    if (voice.phase === "idle" && target.current) {
      target.current = null;
      setActiveItem(null);
    }
  }, [voice.phase]);
  async function start(itemId: string, request?: DictationRequest) {
    if (disabled || voice.phase !== "idle" || target.current) return false;
    target.current = itemId;
    setActiveItem(itemId);
    const started = await voice.start(request);
    if (!started) {
      target.current = null;
      setActiveItem(null);
    }
    return started;
  }
  return { ...voice, activeItem, start };
}

function DictationControls({ voice, itemId }: { voice: ReturnType<typeof useQuestionDictation>; itemId: string }) {
  const active = voice.activeItem === itemId;
  const busy = voice.phase !== "idle";
  if (!active) return <div className="question-dictation">
    <button type="button" aria-label="Dictate a written answer" title="Dictate into the draft" disabled={busy} onClick={() => void voice.start(itemId)}>
      <Mic size={14} aria-hidden="true" />Dictate
    </button>
  </div>;
  const started = voice.phase === "recording";
  return <div className="question-dictation" data-recording={started}>
    <span role="status">
      {started ? <><span>Recording</span><span aria-hidden="true">{Math.floor(voice.seconds / 60)}:{String(voice.seconds % 60).padStart(2, "0")}</span>
        <span ref={voice.waveform} className="question-waveform" aria-hidden="true"><i /><i /><i /><i /><i /></span></>
        : <><LoaderCircle size={14} aria-hidden="true" />{voice.phase === "starting" ? "Opening microphone…" : "Transcribing…"}</>}
    </span>
    {started && <button type="button" aria-label="Finish dictation" title="Finish dictation" onClick={voice.stop}><Square size={11} fill="currentColor" aria-hidden="true" /></button>}
    <button type="button" aria-label="Cancel dictation" title="Cancel dictation" onClick={voice.cancel}><X size={14} aria-hidden="true" /></button>
  </div>;
}

export function QuestionBadge({ count, avatar = false }: { count: number; avatar?: boolean }) {
  if (!count) return null;
  const label = `${count} pending ${count === 1 ? "question" : "questions"}`;
  return <span role="img" aria-label={label} title={label} className={`question-badge${avatar ? " question-avatar" : ""}`}>
    <MessageCircleQuestion aria-hidden="true" className={avatar ? "size-4" : "size-3.5"} />
    {!avatar && count > 1 ? <span>{count}</span> : null}
  </span>;
}

export function QuestionInbox({ requests, native = [], expanded, onExpandedChange, onSelectAgent, onAnswered, officePanel }: {
  requests: UserQuestionRequest[];
  native?: NativeQuestionGroup[];
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  onSelectAgent?: (request: UserQuestionRequest) => void;
  onAnswered?: (question: UserQuestionRequest) => void;
  officePanel?: { id: string; className: string; stale: boolean; loading?: boolean; control?: InboxControl };
}) {
  const pending = [
    ...requests.filter(request => request.state === "pending"),
    ...native.map(group => ({ question_id: group.activityId, agent_title: group.name, group }))
  ];
  const [cursor, setCursor] = useState({ id: pending[0]?.question_id, index: 0 });
  const selectedIndex = pending.findIndex(request => request.question_id === cursor.id);
  const page = selectedIndex >= 0 ? selectedIndex : Math.max(0, Math.min(cursor.index, pending.length - 1));
  const selectedId = pending[page]?.question_id;
  const body = useRef<HTMLDivElement>(null);
  const inOffice = Boolean(officePanel);
  useEffect(() => {
    setCursor(previous => previous.id === selectedId && previous.index === page ? previous : { id: selectedId, index: page });
  }, [selectedId, page]);
  useLayoutEffect(() => {
    if (inOffice && body.current) body.current.scrollTop = 0;
  }, [inOffice, selectedId]);
  const previousIds = useRef(new Set<string>());
  const pendingIds = JSON.stringify(pending.map(request => request.question_id));
  useEffect(() => {
    const next = new Set<string>(JSON.parse(pendingIds));
    const arriving = [...next].filter(id => !previousIds.current.has(id));
    if (arriving.length) {
      onExpandedChange(true);
      // A waiting native notice must not hide a new actionable request from
      // someone using voice. Keep a request being edited in the foreground.
      if (inOffice && native.some(group => group.activityId === selectedId)) {
        const first = requests.find(request => arriving.includes(request.question_id));
        if (first) setCursor({ id: first.question_id, index: 0 });
      }
    }
    previousIds.current = next;
  }, [pendingIds, onExpandedChange, inOffice, native, selectedId, requests]);
  if (!pending.length && !inOffice) return null;
  return <aside id={officePanel?.id} className={officePanel ? `question-inbox ${officePanel.className}` : "question-inbox"}
    hidden={!expanded} aria-label="Questions from your agents">
    <header className="question-inbox-heading">
      {inOffice ? <><Inbox size={17} aria-hidden="true" /><h2>Inbox</h2></>
        : <><MessageCircleQuestion className="size-4" aria-hidden="true" /><h2>Questions for you</h2></>}
      {(!inOffice || pending.length > 1) && <nav className="question-inbox-pagination" aria-label="Question navigation">
        <button type="button" aria-label="Previous question" title="Previous question" disabled={page === 0} onClick={() => setCursor({ id: pending[page - 1].question_id, index: page - 1 })}><ChevronLeft className="size-3.5" /></button>
        <span aria-label={`Question ${page + 1} of ${pending.length}`}>{page + 1} / {pending.length}</span>
        <button type="button" aria-label="Next question" title="Next question" disabled={page === pending.length - 1} onClick={() => setCursor({ id: pending[page + 1].question_id, index: page + 1 })}><ChevronRight className="size-3.5" /></button>
      </nav>}
      {!inOffice && <button type="button" aria-label="Collapse questions" title="Collapse questions" aria-expanded={expanded} onClick={() => onExpandedChange(false)}>
        <ChevronDown className="size-4" aria-hidden="true" />
      </button>}
    </header>
    {inOffice ? officePanel?.stale && pending.length > 0 && <p className="question-inbox-connection" role="status">Showing requests from the last successful refresh.</p>
      : <p className="sr-only" role="status">{pending.map(request => `${request.agent_title} has a question`).join(". ")}</p>}
    <div ref={body} className="question-inbox-body" hidden={!expanded}>
      {!pending.length && <p className="question-inbox-empty" role="status">
        <Inbox size={32} strokeWidth={1.5} aria-hidden="true" />
        {officePanel?.loading ? "Checking your inbox…" : officePanel?.stale ? "Could not refresh your inbox." : "No pending requests"}
      </p>}
      {/* Keep each form mounted so paging and live updates preserve unfinished answers. */}
      {pending.map((request, index) => <div key={request.question_id} hidden={index !== page}>
        {"group" in request ? <NativeCard group={request.group} active={expanded && index === page} control={index === page ? officePanel?.control : undefined} /> :
          <QuestionCard request={request} active={expanded && index === page} control={index === page ? officePanel?.control : undefined}
            onSelectAgent={onSelectAgent} onAnswered={onAnswered} showReference={inOffice} showFiles={expanded && index === page} />}
      </div>)}
    </div>
  </aside>;
}

export function QuestionCards({ requests, native, onSelectAgent, onAnswered }: {
  requests: UserQuestionRequest[];
  native?: NativeQuestionGroup[];
  onSelectAgent?: (request: UserQuestionRequest) => void;
  onAnswered?: (question: UserQuestionRequest) => void;
}) {
  return <div className="question-cards">
    {requests.map(request => <QuestionCard key={request.question_id} request={request} onSelectAgent={onSelectAgent} onAnswered={onAnswered} />)}
    {native?.map(group => <NativeCard key={group.activityId} group={group}/>)}
  </div>;
}

function NativeCard({ group, active = true, control }: { group: NativeQuestionGroup; active?: boolean; control?: InboxControl }) {
  const root = useRef<HTMLElement>(null);
  const [marked, setMarked] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [sending, setSending] = useState<string>();
  const [sent, setSent] = useState<Record<string, string>>({});
  const [failure, setFailure] = useState<{ id: string; message: string }>();
  const [copied, setCopied] = useState<string | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const draftFields = useRef<Record<string, HTMLTextAreaElement | null>>({});
  const cancelDictation = useRef<() => void>(() => undefined);
  const dictation = useQuestionDictation({
    form: root, disabled: !active || !!sending,
    insert: (itemId, text) => setDrafts(previous => {
      const draft = previous[itemId] ?? "";
      const separator = draft && !/\s$/u.test(draft) ? "\n" : "";
      return { ...previous, [itemId]: draft + separator + text };
    })
  });
  cancelDictation.current = dictation.cancel;
  // Some clients provide choices without an opaque reply ID. A local key
  // lets the user compose a draft without inventing a native delivery target.
  const draftKeys = group.questions.map(({ nativeId, prompt, options }, index) =>
    nativeId ?? (prompt || options?.length ? JSON.stringify([index, prompt, options]) : ""));
  const itemIds = JSON.stringify(draftKeys);
  useLayoutEffect(() => { cancelDictation.current(); }, [group.activityId, itemIds]);
  useInboxCard(control, {
    root, question_id: group.activityId,
    items: group.questions.map(({ nativeId }) => ({
      id: nativeId ?? null, selected_option_ids: nativeId && marked[nativeId] ? [marked[nativeId]] : []
    })),
    select(id, option) {
      if (!group.questions.find(question => question.nativeId === id)?.options?.some(entry => entry.id === option)) return false;
      setMarked(current => ({ ...current, [id]: option }));
      return true;
    }
  });
  const client = { "codex-cli": "Codex CLI", codex: "Codex Desktop", openchamber: "OpenChamber / OpenCode" }[group.source];
  const hasMessageReply = group.source === "codex" && group.questions.some(q => q.messageReply && q.nativeId && q.prompt);
  async function sendMessage(id: string) {
    if (sending || sent[id] || !active || dictation.phase !== "idle" || !drafts[id]?.trim()) return;
    setSending(id);
    setFailure(undefined);
    try {
      const receipt = await send({ id: group.activityId }, drafts[id], { replyTo: id });
      setSent(previous => ({ ...previous, [id]: receipt.queued ? "Queued for Codex Desktop" : "Sent as a message" }));
    } catch (error) {
      setFailure({ id, message: error instanceof Error ? error.message : "Check Codex Desktop before sending again." });
    } finally { setSending(undefined); }
  }
  async function copyDraft(itemId: string) {
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(drafts[itemId] ?? "");
      setCopied(itemId);
    } catch {
      draftFields.current[itemId]?.focus();
      draftFields.current[itemId]?.select();
      setCopied(null);
      setCopyError("Could not copy automatically. Select the draft and use the Copy shortcut.");
    }
  }
  return <article ref={root} className="question-card native-question" aria-label={`Pending question in ${client}`}>
    <div className="question-card-owner">
      <QuestionBadge count={1}/><strong>{group.name}</strong>
      <span title={group.project}>{group.project}</span>
    </div>
    {group.questions.map(({ prompt, options, nativeId, messageReply }, index) => {
      const draftKey = draftKeys[index];
      const canReply = hasMessageReply && !!nativeId && !!prompt && messageReply === "available";
      const locked = sending === draftKey || !!sent[draftKey] || messageReply === "uncertain";
      return <section key={draftKey || index}>
      <h3 dir="auto">{prompt ? <span {...selectable}>{prompt}</span> : "Question pending"}</h3>
      {options?.length ? <ol>{options.map((option, order) => <li key={order}
        data-item-id={nativeId} data-option-id={option.id} data-marked={nativeId && option.id && marked[nativeId] === option.id || undefined}>
        <span aria-hidden="true">{control && nativeId && order < 26 ? String.fromCharCode(65 + order) : order + 1}</span>
        <div {...selectable} dir="auto">{option.label}{option.description && <small>{option.description}</small>}</div>
        {canReply && <button type="button" className="native-use" disabled={locked || dictation.phase !== "idle"}
          aria-label={`Use “${option.label}” as draft`} onClick={() => {
            setCopied(null);
            setDrafts(previous => {
              const current = previous[draftKey] || "";
              const selected = options.find(choice => current === choice.label || current.startsWith(choice.label + "\n"));
              const detail = selected ? current.slice(selected.label.length) : current.trim() ? "\n" + current : "";
              return { ...previous, [draftKey]: option.label + detail };
            });
            draftFields.current[draftKey]?.focus();
          }}>Use</button>}
      </li>)}</ol> : null}
      {nativeId && marked[nativeId] && <small role="status">Selected locally · Not sent to Codex</small>}
      {draftKey ? <div className="native-draft">
        <textarea ref={node => { draftFields.current[draftKey] = node; }} rows={3} maxLength={8000} dir="auto" readOnly={locked} aria-label="Custom answer draft" placeholder="Write or dictate a custom answer…"
          value={drafts[draftKey] ?? ""} onChange={event => { setCopied(null); setDrafts(previous => ({ ...previous, [draftKey]: event.target.value })); }} />
        {active && !locked && <DictationControls voice={dictation} itemId={draftKey} />}
        <div>
          <button type="button" disabled={!drafts[draftKey] || !drafts[draftKey].trim()} onClick={() => void copyDraft(draftKey)}>
            {copied === draftKey ? <><Check size={14} aria-hidden="true"/>Copied</> : <><Copy size={14} aria-hidden="true"/>Copy draft</>}
          </button>
          {sent[draftKey] ? <small role="status">{sent[draftKey]}</small> : canReply ?
            <button type="button" className="native-send" onClick={() => void sendMessage(draftKey)}
              disabled={!active || !!sending || !drafts[draftKey]?.trim() || dictation.phase !== "idle"}>
              {sending === draftKey ? <><LoaderCircle size={14} aria-hidden="true"/>Sending…</> : <><Send size={14} aria-hidden="true"/>Send as message</>}
            </button> : messageReply !== "uncertain" && <small>Draft only · Not sent to {client}</small>}
        </div>
        {messageReply === "uncertain" && <small role="alert">Delivery unconfirmed. Check the original thread in Codex Desktop before sending again.</small>}
        {failure?.id === draftKey && messageReply !== "uncertain" && <small role="alert">{failure.message}</small>}
        {copyError && <small role="alert">{copyError}</small>}
      </div> : null}
    </section>;
    })}
    {dictation.error && <p role="alert" className="question-error">{dictation.error}</p>}
    {hasMessageReply ? <p>Your message quotes the question in the same thread. Queued replies wait for the current turn to finish.
      Only Codex Desktop can submit the form.</p> : <p>Answer in {client}. Machiya cannot submit this draft to {client}.
      If the original question allows a different answer, copy your draft there.</p>}
  </article>;
}

function DeliveryText({ text }: { text: string }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [status, setStatus] = useState<"ready" | "copied" | "manual">("ready");
  const link = /^https?:\/\/\S+$/i.test(text);
  useEffect(() => {
    if (status !== "copied") return;
    const timer = setTimeout(() => setStatus("ready"), 2000);
    return () => clearTimeout(timer);
  }, [status]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("copied");
    } catch {
      field.current?.focus();
      field.current?.select();
      setStatus("manual");
    }
  }
  return <div className="delivery-text">
    <div>
      {link ? <Link2 size={15} aria-hidden="true"/> : <FileText size={15} aria-hidden="true"/>}
      <span>{link ? "Link" : "Text"}</span>
      <button type="button" className="delivery-action" onClick={copy} aria-live="polite">
        {status === "copied" ? <><Check size={14} aria-hidden="true"/>Copied</> : <><Copy size={14} aria-hidden="true"/>Copy</>}
      </button>
    </div>
    <textarea ref={field} readOnly rows={3} dir={link ? "ltr" : "auto"} aria-label={link ? "Delivered link" : "Delivered text"} value={text}/>
    {status === "manual" && <p role="status">Use the Copy shortcut on the selected text.</p>}
  </div>;
}

function DeliveryDownload({ src, name, size }: { src: string; name: string; size: number }) {
  const [status, setStatus] = useState<"ready" | "loading" | "failed">("ready");
  async function download() {
    setStatus("loading");
    try {
      // Fetch through the console's origin guard. Never navigate to an attachment.
      const response = await fetch(src, { cache: "no-store" });
      if (!response.ok) throw new Error();
      const blob = await response.blob();
      if (blob.size !== size) throw new Error();
      const anchor = document.createElement("a");
      anchor.href = URL.createObjectURL(blob);
      anchor.download = name;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(anchor.href), 30_000);
      setStatus("ready");
    } catch { setStatus("failed"); }
  }
  return <div className="delivery-download">
    <button className="delivery-action" type="button" disabled={status === "loading"} onClick={download} aria-label={`Download ${name}`}>
      <Download size={15} aria-hidden="true"/>{status === "loading" ? "Downloading…" : "Download"}
    </button>
    <span>{size < 1024 ? `${size} B` : size < 1048576 ? `${Math.ceil(size / 1024)} KiB` : `${(size / 1048576).toFixed(1)} MiB`}</span>
    {status === "failed" && <p className="question-error" role="alert">Could not download this file. Try again.</p>}
  </div>;
}

function ReviewMedia({ request, selected, select }: { request: UserQuestionRequest; selected: number; select: (index: number) => void }) {
  const files = request.attachments!;
  const [failedFile, setFailedFile] = useState<string>();
  const preview = useRef<HTMLDialogElement>(null);
  const file = files[selected];
  const src = reviewMediaUrl(request.question_id, file.id);
  const player = { crossOrigin: "anonymous" as const, controls: true, preload: "metadata", "aria-label": file.name, onError: () => setFailedFile(file.id) };
  return <section className="question-review" aria-label={request.notice ? "Delivered files" : "Files for review"}>
    <div className="review-files">{files.map((entry, index) => files.length > 1 ?
      <button key={entry.id} type="button" aria-pressed={selected === index} onClick={() => {
        if (selected !== index) { setFailedFile(undefined); select(index); }
      }}>{entry.name}</button> : <strong key={entry.id}>{entry.name}</strong>)}</div>
    {!src ? <p>Open the local Machiya console to preview this file.</p>
      : failedFile === file.id ? <p role="alert">This file could not be played or displayed. Check the format and connection.</p>
      : file.mime.startsWith("image/") ? <>
        <button type="button" className="review-zoom" aria-label={`Enlarge ${file.name}`} onClick={() => preview.current?.showModal()}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img crossOrigin="anonymous" src={src} alt={file.name} onError={() => setFailedFile(file.id)} /><Expand size={16}/>
        </button>
        <dialog ref={preview} aria-label={file.name} onClick={() => preview.current?.close()} onCancel={event => event.stopPropagation()}>
          <button type="button" aria-label="Close preview"><X size={20}/></button>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img crossOrigin="anonymous" src={src} loading="lazy" alt={file.name}/>
        </dialog>
      </> : file.mime.startsWith("audio/") ? <audio key={file.id} {...player} src={src}/>
        : file.mime.startsWith("video/") ? <video key={file.id} {...player} playsInline src={src}/> : null}
    {request.notice && src && <DeliveryDownload key={file.id} src={src} name={file.name} size={file.size}/>}
  </section>;
}

function QuestionCard({ request, onSelectAgent, onAnswered, showReference = false, showFiles = true, active = true, control }: {
  request: UserQuestionRequest;
  onSelectAgent?: (request: UserQuestionRequest) => void;
  onAnswered?: (question: UserQuestionRequest) => void;
  showReference?: boolean;
  showFiles?: boolean;
  active?: boolean;
  control?: InboxControl;
}) {
  const root = useRef<HTMLFormElement>(null);
  const [fileIndex, setFileIndex] = useState(0);
  const { refreshCurrentScreen } = useConsoleSelection();
  const [answers, setAnswers] = useState<UserQuestionAnswers>({});
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState<UserQuestionRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const current = submitted ?? request;
  const pending = current.state === "pending";
  const displayed = pending ? answers : current.answers ?? {};
  const first = request.questions[0];
  const acknowledgment = request.notice && request.questions.length === 1 && first.id === "reply" &&
    first.options?.length === 1 && first.options[0].id === "seen" ? first.options[0] : null;
  const complete = Boolean(acknowledgment) || request.questions.every(item => (answers[item.id]?.option_ids.length ?? 0) > 0 || Boolean(answers[item.id]?.text.trim()));
  const update = (id: string, patch: Partial<UserQuestionAnswers[string]>) => setAnswers(previous => ({ ...previous, [id]: { ...(previous[id] ?? { option_ids: [], text: "" }), ...patch } }));
  const cancelDictation = useRef<() => void>(() => undefined);
  const dictation = useQuestionDictation({
    form: root, disabled: !pending || submitting || !active || !!request.notice,
    insert: (id, text) => setAnswers(previous => {
      const answer = previous[id] ?? { option_ids: [], text: "" };
      const separator = answer.text && !/\s$/u.test(answer.text) ? "\n" : "";
      return { ...previous, [id]: { ...answer, text: answer.text + separator + text } };
    })
  });
  cancelDictation.current = dictation.cancel;
  const cardIdentity = JSON.stringify([request.question_id, request.questions.map(item => item.id), request.attachments?.[fileIndex]?.id]);
  useLayoutEffect(() => { cancelDictation.current(); }, [cardIdentity]);

  useInboxCard(pending && !submitting ? control : undefined, {
    root, question_id: request.question_id,
    items: request.questions.map(({ id }) => ({ id, selected_option_ids: answers[id]?.option_ids ?? [] })),
    dictate: request.notice ? undefined : dictation.start,
    dictation_item_id: dictation.activeItem ?? undefined,
    selected_attachment_id: request.attachments?.[fileIndex]?.id,
    audioIds: request.attachments?.filter(entry => entry.mime.startsWith("audio/")).map(entry => entry.id),
    openFile: id => setFileIndex(request.attachments!.findIndex(entry => entry.id === id)),
    select(id, option) {
      const item = request.questions.find(entry => entry.id === id);
      if (acknowledgment || !item?.options?.some(entry => entry.id === option)) return false;
      const current = answers[id]?.option_ids ?? [];
      if (!current.includes(option)) update(id, { option_ids: item.multiple ? [...current, option] : [option] });
      return true;
    }
  });

  return <form ref={root} className="question-card" data-question-id={request.question_id} onSubmit={async event => {
    event.preventDefault();
    if (!pending || !complete || submitting || dictation.phase !== "idle") return;
    setSubmitting(true); setError(null);
    try {
      const question = await answerUserQuestion(request, acknowledgment
        ? { [first.id]: { option_ids: [acknowledgment.id], text: "" } } : answers);
      setSubmitted(question);
      onAnswered?.(question);
      refreshCurrentScreen();
    }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setSubmitting(false); }
  }}>
    <div className="question-card-owner">
      {acknowledgment ? <Package size={16} aria-label="Delivery"/> : <QuestionBadge count={pending ? 1 : 0} />}
      {onSelectAgent ? <button type="button" onClick={() => onSelectAgent(request)} title="Show this agent">{request.agent_title}</button> : <strong>{request.agent_title}</strong>}
      <span title={request.run_title}>{request.run_title}</span>
    </div>
    <h3>{request.title}{showReference && <code className="question-reference" title="Reference for a voice reply">
      #{request.question_id.replace(/^(question|inbox)_/, "").slice(0, 6).toUpperCase()}
    </code>}</h3>
    {showFiles && request.attachments?.length ? <ReviewMedia request={request} selected={fileIndex} select={setFileIndex}/> : null}
    {acknowledgment ? <>
      {first.prompt && <DeliveryText text={first.prompt}/>}
      {current.answers?.reply?.text && <p {...selectable} dir="auto">{current.answers.reply.text}</p>}
    </> : request.questions.map(item => <fieldset key={item.id}>
      <legend><span {...selectable}>{item.prompt}</span></legend>
      {item.options?.length ? <div className="question-options">{item.options.map((option, order) => <label key={option.id}
        data-item-id={item.id} data-option-id={option.id}>
        <input type={item.multiple ? "checkbox" : "radio"} name={`${request.question_id}:${item.id}`} value={option.id}
          disabled={!pending || submitting} checked={displayed[item.id]?.option_ids.includes(option.id) ?? false}
          onChange={event => update(item.id, { option_ids: item.multiple
            ? event.target.checked ? [...(answers[item.id]?.option_ids ?? []), option.id] : (answers[item.id]?.option_ids ?? []).filter(id => id !== option.id)
            : [option.id] })} />
        <span>{showReference && <b aria-hidden="true">{String.fromCharCode(65 + order)}</b>}<span {...selectable} onClick={event => {
          // WebKit can forward a drag on the label to the radio or checkbox.
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) event.preventDefault();
        }}>{option.label}{option.description ? <small>{option.description}</small> : null}</span></span>
      </label>)}</div> : null}
      {pending && displayed[item.id]?.option_ids.length ? <button type="button" className="question-custom"
        onClick={() => update(item.id, { option_ids: [] })}>Clear choices and use only a custom answer</button> : null}
      {pending ? <textarea rows={2} disabled={submitting} maxLength={8000} aria-label={`Written answer: ${item.prompt}`} placeholder={item.options ? "Or write your own answer…" : "Your answer…"}
        value={displayed[item.id]?.text ?? ""} onChange={event => update(item.id, { text: event.target.value })} />
        : displayed[item.id]?.text && <p {...selectable} dir="auto">{displayed[item.id].text}</p>}
      {pending && active && <DictationControls voice={dictation} itemId={item.id}/>}
    </fieldset>)}
    {error || dictation.error ? <p role="alert" className="question-error">{error || dictation.error}</p> : null}
    <footer>{pending ? <button className="question-submit" type="submit" disabled={!complete || submitting || dictation.phase !== "idle"}>{submitting ? "Sending…" : acknowledgment ? "Accept" : "Send answer"}</button>
      : <span className="question-answered"><Check className="size-3.5" />{current.state === "answered" ? acknowledgment ? "Accepted" : "Answer saved" : "Cancelled"}</span>}</footer>
  </form>;
}
