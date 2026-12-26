import { codexHasNativeReply, codexPendingQuestion, type CodexQuestionRef } from "../activity/codex.js";
import type { SqliteStore } from "../storage/sqlite-store.js";
import { ControllerError } from "./errors.js";
import { nowIso } from "./ids.js";

export const nativeQuestionId = /^native_[a-f0-9]{64}$/;
export interface NativeInboxRecordInput { activity_id: string; native_id: string; text?: string; option_id?: string }
type Answer = { kind: "option"; option_id: string; label: string } | { kind: "text"; text: string };

export interface NativeInboxDelivery {
  native_id: string;
  activity_id: string;
  target: { thread_id: string; turn_id: string; call_id: string; question_index: number; kind: CodexQuestionRef["kind"]; question_key?: string };
  prompt: string;
  answer: Answer;
  delivery_state: "pending" | "confirmed";
  recorded_at: string;
  confirmed_at: string | null;
  evidence: "codex_native_reply" | null;
  turn_acceptance: "unverified";
}

interface Row {
  native_id: string;
  activity_id: string;
  binding_json: string;
  prompt: string;
  answer_json: string;
  recorded_at: string;
  confirmed_at: string | null;
}

function sourceThread(activityId: string) {
  // The host-provided receipt APIs use the service home's native thread IDs.
  return /^codex:([^:]+)$/.exec(activityId)?.[1] ?? "";
}

function delivery({ native_id, activity_id, binding_json, prompt, answer_json, recorded_at, confirmed_at }: Row): NativeInboxDelivery {
  const ref = JSON.parse(binding_json) as CodexQuestionRef;
  return {
    native_id, activity_id, prompt, answer: JSON.parse(answer_json) as Answer,
    target: { thread_id: sourceThread(activity_id), turn_id: ref.turnId, call_id: ref.callId, question_index: ref.index,
      kind: ref.kind, question_key: ref.questionKey },
    delivery_state: confirmed_at ? "confirmed" : "pending", recorded_at, confirmed_at,
    evidence: confirmed_at ? "codex_native_reply" : null, turn_acceptance: "unverified"
  };
}

/** Durable local receipts for answers the operator still needs to deliver in Codex. */
export class NativeInbox {
  constructor(private store: SqliteStore) {}

  private get(nativeId: string) {
    return this.store.db.prepare("select * from codex_native_answer_receipts where native_id=?").get(nativeId) as Row | undefined;
  }

  messageStatus(nativeId: string) {
    return this.store.db.prepare("select status from codex_question_messages where native_id=?").pluck().get(nativeId) as
      "uncertain" | "queued" | "sent" | undefined;
  }

  // A chat message is neither a structured answer nor evidence that a native form closed.
  // Reserve the exact question across windows and restarts immediately before dispatch.
  reserveMessage(activityId: string, nativeId: string, answer: string, messageId: string, expectedTurnId?: string) {
    return this.store.immediateTransaction(() => {
      const threadId = sourceThread(activityId);
      if (!threadId || !nativeQuestionId.test(nativeId) || !answer.trim() || answer.length > 8000) {
        throw new ControllerError("Choose a question and enter an answer of up to 8,000 characters.", "validation");
      }
      if (this.get(nativeId) || this.messageStatus(nativeId)) {
        throw new ControllerError("An answer was already recorded or attempted. Check the original thread before sending again.", "conflict");
      }
      const pending = codexPendingQuestion(threadId, nativeId);
      if (!pending?.question.prompt || pending.ref.kind !== "async" || pending.state !== "working" ||
          (expectedTurnId && pending.ref.turnId !== expectedTurnId)) {
        throw new ControllerError("This question changed or needs a native answer. Check Codex Desktop.", "conflict");
      }
      const text = pending.question.prompt.split(/\r\n?|\n/).map(line => "> " + line).join("\n") + "\n\n" + answer.trim();
      if (text.length > 64_000) throw new ControllerError("The quoted message is too long. Reply in Codex Desktop.", "validation");
      this.store.db.prepare("insert into codex_question_messages (native_id,message_id,status,created_at) values (?,?,'uncertain',?)")
        .run(nativeId, messageId, nowIso());
      return text;
    });
  }

  acknowledgeMessage(messageId: string, queued: boolean) {
    this.store.db.prepare("update codex_question_messages set status=? where message_id=? and status='uncertain'")
      .run(queued ? "queued" : "sent", messageId);
  }

  isPending(activityId: string, nativeId: string): boolean {
    const threadId = sourceThread(activityId);
    return Boolean(threadId && nativeQuestionId.test(nativeId) && !this.get(nativeId) && !this.messageStatus(nativeId) && codexPendingQuestion(threadId, nativeId));
  }

  recordedIds(ids: string[]): Set<string> {
    if (!ids.length) return new Set();
    return new Set(this.store.db.prepare(`with ids as (select value from json_each(?))
      select native_id from codex_native_answer_receipts where native_id in ids
      union all select native_id from codex_question_messages where native_id in ids and status<>'uncertain'`)
      .pluck().all(JSON.stringify(ids)) as string[]);
  }

  record(input: NativeInboxRecordInput): NativeInboxDelivery {
    const { activity_id, native_id, text, option_id } = input;
    const threadId = sourceThread(activity_id);
    if (!threadId || !nativeQuestionId.test(native_id)) throw new ControllerError("Choose an exact native Codex question from the inbox.", "validation");
    if (text !== undefined ? option_id !== undefined || !text.trim() || text.length > 8000 : !option_id || !/^[1-9][0-9]*$/.test(option_id)) {
      throw new ControllerError("Provide one option ID or one written answer.", "validation");
    }

    return this.store.immediateTransaction(() => {
      const row = this.get(native_id);
      if (row) {
        const previous = delivery(row);
        const sameAnswer = previous.answer.kind === "option" ? previous.answer.option_id === option_id : previous.answer.text === text;
        if (row.activity_id !== activity_id || !sameAnswer) {
          throw new ControllerError("A different answer or thread is already recorded for this native question.", "tool_error");
        }
        return previous;
      }

      if (this.messageStatus(native_id)) throw new ControllerError("Check the chat message already sent for this question.", "conflict");
      const pending = codexPendingQuestion(threadId, native_id);
      if (!pending?.question.prompt) throw new ControllerError("This native question is no longer pending or its exact identity is unavailable. Refresh the inbox.", "tool_error");
      const option = option_id ? pending.question.options?.find(value => value.id === option_id) : undefined;
      if (option_id && !option) throw new ControllerError("Choose an option ID shown for this question.", "validation");
      const answer: Answer = option && option_id ? { kind: "option", option_id, label: option.label } : { kind: "text", text: text! };
      const record: Row = {
        native_id, activity_id, prompt: pending.question.prompt, binding_json: JSON.stringify(pending.ref),
        answer_json: JSON.stringify(answer), recorded_at: nowIso(), confirmed_at: null
      };
      this.store.db.prepare(`insert into codex_native_answer_receipts
        (native_id,activity_id,binding_json,prompt,answer_json,recorded_at) values (?,?,?,?,?,?)`)
        .run(record.native_id, record.activity_id, record.binding_json, record.prompt, record.answer_json, record.recorded_at);
      return delivery(record);
    });
  }

  deliveries(input: { native_id?: string } = {}): NativeInboxDelivery[] {
    if (input.native_id !== undefined) {
      if (!nativeQuestionId.test(input.native_id)) throw new ControllerError("Use the receipt's exact native question ID.", "validation");
      const row = this.get(input.native_id);
      return row ? [delivery(row)] : [];
    }
    const rows = this.store.db.prepare("select * from codex_native_answer_receipts where confirmed_at is null order by recorded_at, rowid").all() as Row[];
    return rows.map(delivery);
  }

  confirm({ native_id }: { native_id: string }): NativeInboxDelivery {
    if (!nativeQuestionId.test(native_id)) throw new ControllerError("Use the receipt's exact native question ID.", "validation");
    return this.store.immediateTransaction(() => {
      const row = this.get(native_id);
      if (!row) throw new ControllerError("No answer is recorded for this native question.", "tool_error");
      const current = delivery(row);
      if (row.confirmed_at) return current;
      const { answer } = current;
      const binding = JSON.parse(row.binding_json) as CodexQuestionRef;
      const value = answer.kind === "option" ? answer.label : answer.text;
      if (!codexHasNativeReply(sourceThread(row.activity_id), binding, native_id, value, answer.kind === "option" ? answer.option_id : undefined)) return current;
      row.confirmed_at = nowIso();
      this.store.db.prepare("update codex_native_answer_receipts set confirmed_at=? where native_id=?").run(row.confirmed_at, native_id);
      return delivery(row);
    });
  }
}
