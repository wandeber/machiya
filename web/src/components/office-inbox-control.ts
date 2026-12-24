import { useLayoutEffect, useRef, type RefObject } from "react";
import type { DictationRequest } from "./use-chat-dictation";
import { flushSync } from "react-dom";
import type { InboxOperation, InboxView } from "../../../mcp/agent-control/src/office-inbox-protocol";

type Card = {
  root: RefObject<HTMLElement | null>;
  question_id: string;
  items: InboxView["items"];
  select: (item: string, option: string) => boolean;
  dictate?: (item: string, request: DictationRequest) => Promise<boolean>;
  dictation_item_id?: string;
  audioIds?: string[];
  selected_attachment_id?: string;
  openFile?: (id: string) => void;
};
type ActiveCard = Card & { view_id: string };
export type InboxControl = RefObject<ActiveCard | undefined>;

// Register just the open card. Reopening the same request, changing files or
// replacing a native question in the same thread invalidates a prior command.
export function useInboxCard(control: InboxControl | undefined, card: Card) {
  const view = useRef("");
  const key = JSON.stringify([card.question_id, card.items.map(item => item.id), card.selected_attachment_id]);
  useLayoutEffect(() => {
    if (control) view.current = crypto.randomUUID();
  }, [control, key]);
  useLayoutEffect(() => {
    if (!control) return;
    control.current = { ...card, view_id: view.current };
    return () => { control.current = undefined; };
  });
}

function visibleCard(control: InboxControl) {
  const card = control.current;
  const root = card?.root.current;
  if (!root?.isConnected || !root.getClientRects().length || document.visibilityState !== "visible" ||
    root.closest("[inert], [hidden]") || document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
  return card;
}

function snapshot(card: ActiveCard): InboxView {
  const { question_id, view_id, items, selected_attachment_id, dictation_item_id } = card;
  const audio = card.root.current?.querySelector("audio");
  return { question_id, view_id, items, selected_attachment_id, dictation_item_id,
    audio: audio ? { playing: !audio.paused && !audio.ended, current_time: audio.currentTime } : undefined };
}

const stale = "The visible request changed. Inspect inbox_view again.";
export async function controlInbox(control: InboxControl, operation: InboxOperation, expiresAt: number): Promise<InboxView> {
  const card = visibleCard(control);
  if (!card || card.items.length > 24) throw new Error("Open a single supported request in the office inbox.");
  if (operation.op === "view") return snapshot(card);
  if (card.view_id !== operation.view_id || card.question_id !== operation.question_id || Date.now() >= expiresAt) throw new Error(stale);
  if (operation.op === "select") {
    const { item_id, option_id } = operation;
    const selected = flushSync(() => card.select(item_id, option_id));
    const current = visibleCard(control);
    if (!selected || current?.view_id !== card.view_id ||
        !current.items.some(item => item.id === item_id && item.selected_option_ids.includes(option_id))) {
      throw new Error("That option cannot be selected on this card. Inspect inbox_view again.");
    }
    const choice = Array.from(current.root.current!.querySelectorAll<HTMLElement>("[data-option-id]"))
      .find(el => el.dataset.itemId === item_id && el.dataset.optionId === option_id);
    choice?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return snapshot(current);
  }
  if (operation.op === "dictate") {
    if (!card.dictate) throw new Error("Microphone dictation is available only for managed questions.");
    const deadline = expiresAt - 250;
    const isCurrent = () => {
      const current = visibleCard(control);
      return Date.now() < deadline && current?.view_id === card.view_id &&
        current.question_id === operation.question_id && current.items.some(item => item.id === operation.item_id);
    };
    if (!isCurrent()) throw new Error(stale);
    const started = await card.dictate(operation.item_id, {
      signal: AbortSignal.timeout(Math.max(0, deadline - Date.now())), isCurrent
    });
    const current = visibleCard(control);
    if (!started || current?.view_id !== card.view_id ||
        !current.items.some(item => item.id === operation.item_id)) {
      throw new Error("Dictation did not start. Another dictation may already be active, the question may have changed, or microphone access failed.");
    }
    const { audio: _audio, ...view } = snapshot(current);
    return { ...view, dictation_item_id: operation.item_id };
  }

  const ids = card.audioIds ?? [];
  const id = operation.attachment_id ?? ids.find(id => id === card.selected_attachment_id) ?? (ids.length === 1 ? ids[0] : undefined);
  if (!id || !ids.includes(id)) throw new Error(ids.length > 1
    ? "Choose an audio attachment_id from inbox_view." : "No matching audio attachment on this request.");
  if (id !== card.selected_attachment_id) flushSync(() => card.openFile?.(id));
  const current = visibleCard(control);
  const audio = current?.root.current?.querySelector("audio");
  if (!audio || !current || current.question_id !== card.question_id || current.selected_attachment_id !== id) {
    throw new Error("Audio is not available in this preview.");
  }
  audio.scrollIntoView({ block: "nearest", inline: "nearest" });
  const start = audio.ended ? 0 : audio.currentTime;
  const wasPaused = audio.paused;
  let failed = false;
  void audio.play().catch(() => { failed = true; });
  // play() can resolve before the first sample, or be blocked by WebKit.
  // Never report playback on the strength of the command alone.
  try {
    while (Date.now() < expiresAt - 250 && !failed) {
      await new Promise(resolve => setTimeout(resolve, 50));
      if (visibleCard(control)?.view_id !== current.view_id || !audio.isConnected) throw new Error(stale);
      if (audio.currentTime > start && (!audio.paused || audio.ended)) return snapshot(current);
    }
    throw new Error("Playback did not advance. Check the player and the console's media permissions.");
  } catch (error) {
    if (wasPaused) audio.pause();
    throw error;
  }
}
