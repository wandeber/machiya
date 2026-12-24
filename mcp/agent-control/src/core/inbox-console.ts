import { ActivityMonitor } from "../activity/monitor.js";
import { dispatchOfficeConsoleCommand } from "../office-console-broker.js";
import type { InboxOperation } from "../office-inbox-protocol.js";
import type { SqliteStore } from "../storage/sqlite-store.js";
import type { UserQuestions } from "./user-questions.js";

export async function controlInbox(store: SqliteStore, requests: UserQuestions, operation: InboxOperation,
  target?: "desktop" | "browser", signal?: AbortSignal) {
  if (operation.op === "dictate" && !/^(inbox|question)_/.test(operation.question_id)) {
    return { status: "unavailable", message: "Microphone dictation is available only for managed questions. Native questions remain read-only." };
  }
  const result = await dispatchOfficeConsoleCommand({ action: "inbox", operation }, signal, target);
  if (result.status !== "applied") return result;
  const view = result.inbox;
  const stale = { status: "unavailable", message: "The visible request changed. Inspect inbox_view again." };
  if (!view || (operation.op !== "view" && operation.question_id !== view.question_id)) return stale;
  if (operation.op === "dictate" && view.dictation_item_id !== operation.item_id) return stale;

  const { question_id, items, ...state } = view;
  const safeState = operation.op === "dictate" ? (({ audio: _audio, ...rest }) => rest)(state) : state;
  const receipt = { status: "applied", console: result.console, question_id, ...safeState };
  const letter = (index: number) => index < 26 ? String.fromCharCode(65 + index) : undefined;
  if (/^(inbox|question)_/.test(question_id)) {
    const current = requests.pending().find(item => item.question_id === question_id);
    if (!current || items.length !== current.questions.length ||
        items.some((item, index) => item.id !== current.questions[index].id)) return stale;
    const { agent_title, title, attachments, notice, questions } = current;
    return { ...receipt, kind: notice ? "notice" : "request", agent_title, title, attachments,
      questions: questions.map((question, index) => ({
        ...question, selected_option_ids: items[index].selected_option_ids,
        options: question.options?.map((option, order) => ({ ...option, letter: notice ? undefined : letter(order) }))
      })) };
  }

  const [group] = await new ActivityMonitor(store).nativeQuestions(question_id);
  if (!group || items.length !== group.questions.length ||
      items.some((item, index) => item.id !== (group.questions[index].nativeId ?? null))) return stale;
  return { ...receipt, kind: "native", activity_id: group.activityId, source: group.source, agent_title: group.name,
    read_only: true, questions: group.questions.map(({ nativeId, prompt, options }, index) => ({
      id: nativeId, prompt, selected_option_ids: items[index].selected_option_ids,
      options: options?.map((option, order) => ({ ...option, letter: nativeId ? letter(order) : undefined }))
    })) };
}
