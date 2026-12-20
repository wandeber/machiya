"use client";

import { ArrowUp, Check, ChevronDown, CircleAlert, LoaderCircle, Mic, Search, SlidersHorizontal, Square, X } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent, KeyboardEvent, ReactNode, RefObject } from "react";
import styles from "./chat-composer.module.css";
import { useChatDictation } from "./use-chat-dictation";

type Model = { id: string; label: string; provider: string; efforts?: string[]; defaultEffort?: string };

type Props = {
  draftKey: string;
  models: Model[];
  model?: string;
  onModel?: (id: string) => void;
  effort?: string;
  onEffort?: (value: string) => void;
  onSend: (text: string) => Promise<void>;
  disabled?: boolean;
  canSubmit?: boolean;
  onDictationSettings?: () => void;
  dictationLabel?: string;
  dictationUnavailable?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  transcribe: (audio: Blob, signal: AbortSignal) => Promise<string>;
  context?: ReactNode;
};

type Draft = { text: string; sending: boolean };
const emptyDraft: Draft = { text: "", sending: false };
const drafts = new Map<string, Draft>();
const listeners = new Map<string, Set<() => void>>();

function getDraft(key: string) {
  return drafts.get(key) ?? emptyDraft;
}

export function updateDraft(key: string, draft: Draft) {
  if (draft.text || draft.sending) drafts.set(key, draft);
  else drafts.delete(key);
  listeners.get(key)?.forEach(listener => listener());
}

export function useDraft(key: string) {
  const subscribe = useCallback((listener: () => void) => {
    const group = listeners.get(key) ?? new Set();
    group.add(listener);
    listeners.set(key, group);
    return () => {
      group.delete(listener);
      if (!group.size) listeners.delete(key);
    };
  }, [key]);
  return useSyncExternalStore(subscribe, () => getDraft(key), () => emptyDraft);
}

function formatEffort(value: string) {
  return value === "xhigh" ? "Extra high" : value.slice(0, 1).toUpperCase() + value.slice(1);
}

type PickerKind = "model" | "effort";
type Choice = { id: string; label: string; detail?: string };

type PickerProps = {
  id: string;
  kind: PickerKind;
  trigger: RefObject<HTMLButtonElement | null>;
  choices: Choice[];
  value?: string;
  select: (id: string) => void;
  dismiss: (restoreFocus: boolean) => void;
};

function SettingsPicker({ id, kind, trigger, choices, value, select, dismiss }: PickerProps) {
  const panel = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const searchable = kind === "model" && choices.length > 6;
  const needle = query.trim().toLowerCase();
  const shown = choices.filter(choice => `${choice.label} ${choice.detail ?? ""}`.toLowerCase().includes(needle));
  const getOptions = () => Array.from(panel.current?.querySelectorAll<HTMLButtonElement>("[data-choice]") ?? []);

  useLayoutEffect(() => {
    const popup = panel.current;
    const anchor = trigger.current;
    if (!popup || !anchor) return;
    const viewport = window.visualViewport;
    const width = kind === "model" ? 310 : 184;
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      const viewportLeft = viewport?.offsetLeft ?? 0;
      const viewportTop = viewport?.offsetTop ?? 0;
      const viewportWidth = viewport?.width ?? window.innerWidth;
      const viewportHeight = viewport?.height ?? window.innerHeight;
      const margin = 12;
      const gap = 8;
      const menuWidth = Math.min(width, viewportWidth - margin * 2);
      const above = rect.top - viewportTop - margin - gap;
      const below = viewportTop + viewportHeight - rect.bottom - margin - gap;
      const openAbove = above >= 250 || above >= below;
      popup.style.width = `${menuWidth}px`;
      popup.style.maxHeight = `${Math.max(0, Math.min(324, openAbove ? above : below))}px`;
      popup.style.left = `${Math.max(viewportLeft + margin, Math.min(rect.left, viewportLeft + viewportWidth - margin - menuWidth))}px`;
      popup.style.top = openAbove ? "auto" : `${rect.bottom + gap}px`;
      popup.style.bottom = openAbove ? `${window.innerHeight - rect.top + gap}px` : "auto";
    };
    position();
    popup.showPopover?.();
    const options = getOptions();
    const first = search.current ?? options.find(option => option.value === value) ?? options[0];
    first?.focus();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    viewport?.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      viewport?.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
    };
  }, [kind, trigger, value]);

  useEffect(() => {
    const dismissOutside = (event: Event) => {
      const target = event.target;
      const popup = panel.current;
      if (!popup || !(target instanceof Element) || popup.contains(target)) return;
      if (target.closest("[data-composer-trigger]")?.closest("form") === popup.closest("form")) return;
      dismiss(false);
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, [dismiss]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const inSearch = event.target === search.current;
    if (inSearch && event.key === "Enter") {
      event.preventDefault();
      if (shown.length === 1) select(shown[0].id);
      return;
    }
    const options = getOptions();
    if (!options.length || (inSearch && (event.key === "Home" || event.key === "End"))) return;
    const index = options.findIndex(option => option === document.activeElement);
    let next: number;
    switch (event.key) {
      case "ArrowUp": next = index <= 0 ? options.length - 1 : index - 1; break;
      case "ArrowDown": next = (index + 1) % options.length; break;
      case "Home": next = 0; break;
      case "End": next = options.length - 1; break;
      default: return;
    }
    event.preventDefault();
    options[next]?.focus();
  }

  return <div ref={panel} id={id} role="dialog" aria-label={kind === "model" ? "Choose model" : "Choose reasoning effort"}
    popover="manual" className={styles.picker} onKeyDown={navigate}>
    {searchable ? <label className={styles.search}>
      <Search size={15} aria-hidden="true" />
      <input ref={search} type="search" aria-label="Search models" placeholder="Search models" value={query} onChange={event => setQuery(event.target.value)} />
    </label> : <div className={styles.pickerHeading}>{kind === "model" ? "Model" : "Reasoning effort"}</div>}
    <div className={styles.choices}>
      {shown.map(choice => <button key={choice.id} data-choice type="button" className={styles.choice} value={choice.id}
        aria-pressed={choice.id === value} onClick={() => select(choice.id)}>
        <span className={styles.choiceLabel}>
          <span>{choice.label}</span>
          {kind === "model" && choice.detail && <small>{choice.detail}</small>}
        </span>
        {choice.id === value && <Check size={16} aria-hidden="true" />}
      </button>)}
      {!shown.length && <div className={styles.noMatches} role="status">No models match your search.</div>}
    </div>
  </div>;
}

export function ChatComposer(props: Props) {
  return <DraftComposer key={props.draftKey} {...props} />;
}

function DraftComposer({ draftKey, models, model, onModel, effort, onEffort, onSend, disabled = false, canSubmit = true, dictationLabel, dictationUnavailable, onDictationSettings, autoFocus, placeholder = "Write a message", transcribe, context }: Props) {
  const { text, sending } = useDraft(draftKey);
  const [sendError, setSendError] = useState("");
  const [picker, setPicker] = useState<PickerKind | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const modelButton = useRef<HTMLButtonElement>(null);
  const effortButton = useRef<HTMLButtonElement>(null);
  const cancelDictation = useRef<HTMLButtonElement>(null);
  const pickerId = useId();
  const errorId = useId();
  const activeModel = models.find(choice => choice.id === model);
  const efforts = activeModel?.efforts ?? [];
  const activeEffort = effort || activeModel?.defaultEffort;
  const pickerKind = disabled || sending || (picker === "model" && !models.length) || (picker === "effort" && !efforts.length) ? null : picker;
  const dismissPicker = useCallback((restoreFocus: boolean) => {
    setPicker(null);
    if (restoreFocus) (pickerKind === "model" ? modelButton : effortButton).current?.focus();
  }, [pickerKind]);

  function insertDictation(transcript: string) {
    const node = editor.current;
    const draft = getDraft(draftKey);
    const matchesDraft = node?.value === draft.text;
    const start = matchesDraft ? node.selectionStart : draft.text.length;
    const end = matchesDraft ? node.selectionEnd : start;
    const before = draft.text.slice(0, start);
    const after = draft.text.slice(end);
    const prefix = before && !/[\s([{]$/u.test(before) && !/^[,.;:!?)}\]]/u.test(transcript) ? " " : "";
    const suffix = after && !/^[\s,.;:!?)}\]]/u.test(after) && !/[([{]$/u.test(transcript) ? " " : "";
    const insertion = `${prefix}${transcript}${suffix}`;
    setSendError("");
    updateDraft(draftKey, { ...draft, text: before + insertion + after });
    if (node) {
      node.value = before + insertion + after;
      node.focus({ preventScroll: true });
      const caret = start + insertion.length;
      node.setSelectionRange(caret, caret);
    }
  }

  const voice = useChatDictation({ transcribe, insert: insertDictation, disabled, form });
  const draftError = sendError || voice.error;
  const busy = voice.phase !== "idle";
  const canSend = canSubmit && !disabled && !sending && !busy && Boolean(text.trim());

  useLayoutEffect(() => {
    const node = editor.current;
    if (!node) return;
    const resize = () => {
      const scrollTop = node.scrollTop;
      node.style.height = "auto";
      node.style.height = `${node.scrollHeight}px`;
      node.scrollTop = scrollTop;
    };
    resize();
    if (typeof ResizeObserver === "undefined") return;
    let width: number | undefined;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === width) return;
      width = entry.contentRect.width;
      resize();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [text]);

  useEffect(() => {
    if (disabled) setPicker(null);
    else if (autoFocus) editor.current?.focus({ preventScroll: true });
  }, [autoFocus, disabled]);

  useLayoutEffect(() => {
    if (busy) cancelDictation.current?.focus({ preventScroll: true });
  }, [busy]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const draft = getDraft(draftKey);
    if (!canSubmit || disabled || busy || draft.sending || !draft.text.trim()) return;
    setSendError("");
    voice.clearError();
    dismissPicker(false);
    updateDraft(draftKey, { ...draft, sending: true });
    let sent = false;
    try {
      await onSend(draft.text);
      sent = true;
    } catch (error) {
      setSendError(error instanceof Error && error.message ? error.message : "Could not send your message. Try again.");
    } finally {
      const current = getDraft(draftKey);
      updateDraft(draftKey, { text: sent && draft.text === current.text ? "" : current.text, sending: false });
    }
  }

  function handleEditorKey(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    if (canSend && !event.repeat) form.current?.requestSubmit();
  }

  function handleEscape(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (pickerKind) dismissPicker(true);
    else if (busy) {
      voice.cancel();
      editor.current?.focus({ preventScroll: true });
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  const started = voice.phase === "recording";
  const clock = `${Math.floor(voice.seconds / 60)}:${String(voice.seconds % 60).padStart(2, "0")}`;
  const toggle = (kind: PickerKind) => setPicker(current => current === kind ? null : kind);

  return <form ref={form} className={styles.composer} aria-label="Compose message" onSubmit={submit} onKeyDown={handleEscape}>
    {context != null && <div className={styles.context}>{context}</div>}
    <textarea ref={editor} className={styles.editor} aria-label="Message" rows={1} placeholder={placeholder} value={text}
      aria-describedby={draftError ? errorId : undefined} disabled={disabled} onKeyDown={handleEditorKey} onChange={event => {
        setSendError("");
        voice.clearError();
        updateDraft(draftKey, { ...getDraft(draftKey), text: event.target.value });
      }} />
    {draftError && <p id={errorId} className={styles.error} role="alert"><CircleAlert size={14} aria-hidden="true" />{draftError}</p>}
    <div className={styles.toolbar}>
      <div className={styles.settings}>
        {models.length > 0 && <button type="button" ref={modelButton} data-composer-trigger className={styles.setting}
          aria-label={activeModel ? `Model: ${activeModel.label}` : "Choose model"} aria-haspopup="dialog" aria-expanded={pickerKind === "model"}
          aria-controls={pickerKind === "model" ? pickerId : undefined} disabled={disabled || sending || !onModel} onClick={() => toggle("model")}>
          <span>{activeModel?.label ?? "Model"}</span><ChevronDown size={13} aria-hidden="true" />
        </button>}
        {efforts.length > 0 && <button type="button" ref={effortButton} data-composer-trigger className={styles.setting}
          aria-label={activeEffort ? `Reasoning effort: ${formatEffort(activeEffort)}` : "Choose reasoning effort"}
          aria-haspopup="dialog" aria-expanded={pickerKind === "effort"} aria-controls={pickerKind === "effort" ? pickerId : undefined}
          disabled={disabled || sending || !onEffort} onClick={() => toggle("effort")}>
          <span>{activeEffort ? formatEffort(activeEffort) : "Effort"}</span><ChevronDown size={13} aria-hidden="true" />
        </button>}
      </div>
      <div className={styles.actions}>
        {busy && <div className={styles.dictation} data-recording={started}>
          <span className={styles.voiceStatus} role="status">
            {started ? <>
              <span className={styles.recordingText}>Recording</span>
              <span aria-hidden="true" className={styles.clock}>{clock}</span>
              <span ref={voice.waveform} className={styles.waveform} aria-hidden="true"><i /><i /><i /><i /><i /></span>
            </> : <><LoaderCircle size={14} className={styles.spinner} aria-hidden="true" />
              <span className={styles.progressText}>{voice.phase === "starting" ? "Opening microphone…" : "Transcribing…"}</span></>}
          </span>
          {started && <button type="button" className={styles.voiceButton} title="Finish dictation" aria-label="Finish dictation" onClick={voice.stop}>
            <Square size={12} fill="currentColor" aria-hidden="true" />
          </button>}
          <button ref={cancelDictation} type="button" className={styles.voiceButton} title="Cancel dictation" aria-label="Cancel dictation" onClick={() => {
            voice.cancel();
            editor.current?.focus({ preventScroll: true });
          }}><X size={15} aria-hidden="true" /></button>
        </div>}
        {!busy && onDictationSettings && <button type="button" className={styles.mic}
          aria-label="Dictation settings" title={"Dictation settings · " + dictationLabel} onClick={onDictationSettings}>
          <SlidersHorizontal size={16} aria-hidden="true"/>
        </button>}
        {!busy && <button type="button" className={styles.mic} title={dictationLabel ? "Dictate · " + dictationLabel : "Dictate message"} aria-label="Dictate message"
          disabled={disabled || sending || dictationUnavailable} onClick={() => void voice.start()}><Mic size={18} aria-hidden="true" /></button>}
        <button type="submit" className={styles.send} title={sending ? "Sending message" : "Send message"} aria-label={sending ? "Sending message" : "Send message"} disabled={!canSend}>
          {sending ? <LoaderCircle size={17} className={styles.spinner} aria-hidden="true" /> : <ArrowUp size={19} strokeWidth={2.25} aria-hidden="true" />}
        </button>
      </div>
    </div>
    {pickerKind && <SettingsPicker key={pickerKind} id={pickerId} kind={pickerKind} trigger={pickerKind === "model" ? modelButton : effortButton}
      choices={pickerKind === "model" ? models.map(choice => ({ id: choice.id, label: choice.label, detail: choice.provider }))
        : efforts.map(value => ({ id: value, label: formatEffort(value) }))}
      value={pickerKind === "model" ? model : activeEffort} dismiss={dismissPicker} select={id => {
        dismissPicker(true);
        if (pickerKind === "model") onModel?.(id);
        else onEffort?.(id);
      }} />}
  </form>;
}
