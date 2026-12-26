import { createHash, randomUUID } from "node:crypto";
import { ControllerError } from "../core/errors.js";
const digest = (text) => createHash("sha256").update(text).digest("hex");
const header = (id) => `[Machiya request ${id}]\n`;
export function publicReceipt(row) {
    return { request_id: row.request_id, conversation_id: row.conversation_id, agent_id: row.agent_id ?? undefined,
        status: row.status, transport: row.transport, message_id: row.message_id ?? undefined, turn_id: row.turn_id ?? undefined, created_at: row.created_at };
}
/** A local request key names one dispatch across clients, processes and restarts.
 * The reservation precedes native I/O. A crash in that gap must not authorize replay. */
export class ConversationReceipts {
    store;
    constructor(store) {
        this.store = store;
        store.db.exec(`create table if not exists conversation_receipts (
      key_hash text primary key, request_id text unique not null, conversation_id text not null,
      agent_id text, message_hash text not null, status text not null, transport text not null, message_id text, turn_id text, reply_hash text,
      created_at integer not null)`);
    }
    get(key) {
        return this.store.db.prepare("select * from conversation_receipts where key_hash=?").get(digest(key));
    }
    existing(key, id, message) {
        const row = this.get(key);
        if (!row)
            return;
        if (row.conversation_id !== id || row.message_hash !== digest(message)) {
            throw new ControllerError("This request key already identifies a different message or conversation.", "conflict");
        }
        return { ...publicReceipt(row), reused: true };
    }
    record(row, observed) {
        if (row.status === "completed" || row.status === observed.status)
            return;
        if (observed.status === "completed" || observed.status === "delivered") {
            this.store.db.prepare(`update conversation_receipts set status=?, reply_hash=?, turn_id=coalesce(turn_id,?)
        where request_id=? and status<>'completed'`).run(observed.status, observed.replyHash ?? null, observed.turn_id ?? null, row.request_id);
        }
    }
    reserve(key, item, message, transport) {
        const id = randomUUID();
        const claim = this.store.db.prepare(`insert into conversation_receipts
      (key_hash, request_id, conversation_id, agent_id, message_hash, status, transport, created_at)
      values (?, ?, ?, ?, ?, ?, ?, ?) on conflict(key_hash) do nothing`)
            .run(digest(key), id, item.id, item.agentId ?? null, digest(message), transport === "machiya" ? "uncertain" : "prepared", transport, Date.now());
        return claim.changes ? id : undefined;
    }
    prepareDesktop(key, item, message, threadId) {
        const id = this.reserve(key, item, message, "codex_desktop");
        if (!id)
            return this.existing(key, item.id, message);
        // Only the first caller receives dispatch instructions. A retry or a
        // second coordinator can observe the receipt without sending twice.
        return { ...publicReceipt(this.get(key)), reused: false, handoff: { threadId, prompt: header(id) + message } };
    }
    async send(key, item, message, deliver) {
        const id = this.reserve(key, item, message, "machiya");
        if (!id)
            return this.existing(key, item.id, message);
        try {
            // The visible reference works on clients that cannot preserve a native
            // message ID. Never store a second copy of the prompt or transcript.
            const sent = await deliver(header(id) + message, id);
            if (sent.id === item.id)
                this.store.db.prepare(`update conversation_receipts
        set status=case when status='uncertain' then ? else status end, message_id=?, turn_id=? where request_id=?`)
                    .run(sent.queued ? "queued" : "accepted", sent.messageId ?? null, sent.turnId ?? null, id);
        }
        catch { /* The provider may have received the message before the connection failed. */ }
        return { ...publicReceipt(this.get(key)), reused: false };
    }
}
/** Only an exact public input and the reply before the next user input can
 * establish a result. A previous completion, tool output or quoted tag cannot. */
export function reconcile(row, item, messages) {
    const marker = header(row.request_id);
    const nativeId = item.source === "openchamber" && !row.agent_id ? "msg_" + row.request_id : undefined;
    const position = messages.findIndex(message => message.role === "user" && message.text.startsWith(marker) &&
        (row.transport === "codex_desktop") === (message.metadata?.delegation === true) &&
        (!nativeId || message.metadata?.messageId === nativeId) &&
        (!row.turn_id || !message.metadata?.turnId || row.turn_id === message.metadata.turnId) &&
        digest(message.text.slice(marker.length)) === row.message_hash);
    if (position < 0)
        return;
    const nativeTurn = messages[position].metadata?.turnId;
    const turn = row.turn_id ?? (typeof nativeTurn === "string" ? nativeTurn : undefined);
    const turnStatus = messages[position].metadata?.turnStatus;
    if (!row.reply_hash && turnStatus === "failed")
        return { status: "failed", turn_id: turn };
    if (!row.reply_hash && turnStatus === "interrupted")
        return { status: "paused", turn_id: turn };
    if (!row.reply_hash && turnStatus === "inProgress")
        return { status: "delivered", turn_id: turn };
    const parent = messages[position].metadata?.messageId;
    const following = messages.slice(position + 1);
    const next = following.findIndex(message => message.role === "user");
    const answers = (next < 0 ? following : following.slice(0, next))
        .filter(message => message.role === "assistant" && message.phase !== "commentary" &&
        (!turn || !message.metadata?.turnId || message.metadata.turnId === turn) &&
        (!parent || !message.metadata?.parentId || message.metadata.parentId === parent));
    const answer = row.reply_hash ? answers.find(message => digest(message.text) === row.reply_hash) : answers.at(-1);
    if (answer && (row.reply_hash || answer.phase === "final" || (next < 0 && item.state === "completed"))) {
        return { status: "completed", turn_id: turn, reply: answer.text.slice(0, 32_000), truncated: answer.text.length > 32_000,
            replyHash: digest(answer.text) };
    }
    if (row.reply_hash)
        return { status: "completed", reply_unavailable: true };
    if (next >= 0)
        return { status: "superseded" };
    if (["failed", "paused", "stopped"].includes(item.state))
        return { status: item.state };
    return { status: "delivered", turn_id: turn };
}
