import { randomUUID } from "node:crypto";
import Database from "../storage/database.js";
import { installationPath } from "../core/machiya-identity.js";
const LEASE_MS = 15_000;
const PROBE_MS = 5_000;
export const CODEX_VOICE_PING = Buffer.from("agent-control-voice-presence");
export const CODEX_REALTIME_CONTENT_NOTIFICATIONS = [
    "thread/realtime/itemAdded",
    "thread/realtime/item/started",
    "thread/realtime/item/transcript/delta",
    "thread/realtime/item/completed",
    "thread/realtime/transcript/delta",
    "thread/realtime/transcript/done",
    "thread/realtime/outputAudio/delta",
    "thread/realtime/sdp"
];
export function activeCodexVoiceThreads(db, now) {
    const rows = db.prepare("select distinct thread_id from codex_voice_presence where expires_at > ?").all(now);
    return new Set(rows.map(row => row.thread_id));
}
/** Publishes lifecycle observations from one live subscription across local controller processes. */
export class CodexVoicePresence {
    dbPath;
    probe;
    threads = new Set();
    db;
    timer;
    connectionId;
    constructor(dbPath, probe) {
        this.dbPath = dbPath;
        this.probe = probe;
    }
    observe(method, params) {
        if (!params || typeof params !== "object")
            return;
        const { threadId, version, status } = params;
        if (typeof threadId !== "string" || !threadId)
            return;
        if (method === "thread/realtime/started") {
            // Codex only permits audio for v1/v3 and normalizes both to conversational
            // mode. The same notification for v2 cannot distinguish voice from transcription or text.
            if (version === "v1" || version === "v3") {
                this.threads.add(threadId);
                this.heartbeat();
                if (this.timer === undefined && this.threads.size) {
                    this.timer = setInterval(this.probe, PROBE_MS);
                    this.timer.unref();
                }
                return;
            }
        }
        else if (method !== "thread/realtime/closed" && method !== "thread/realtime/error"
            && method !== "thread/closed" && method !== "thread/archived" && method !== "thread/deleted"
            && method !== "thread/unsubscribe"
            && !(method === "thread/status/changed" && (status?.type === "notLoaded" || status?.type === "systemError"))) {
            return;
        }
        if (this.threads.delete(threadId))
            this.heartbeat();
    }
    heartbeat() {
        if (!this.threads.size) {
            this.clear();
            return;
        }
        if (this.dbPath === ":memory:" || !this.dbPath)
            return;
        try {
            this.db ??= new Database(installationPath(this.dbPath), { fileMustExist: true, timeout: 0 });
            this.connectionId ??= randomUUID();
            const now = Date.now();
            const db = this.db;
            db.transaction(() => {
                db.prepare("delete from codex_voice_presence where connection_id = ? or expires_at <= ?").run(this.connectionId, now);
                const insert = db.prepare("insert into codex_voice_presence(connection_id, thread_id, expires_at) values (?, ?, ?)");
                for (const id of this.threads)
                    insert.run(this.connectionId, id, now + LEASE_MS);
            }).immediate();
        }
        catch { /* Missing or busy state can only hide presence until another heartbeat. */ }
    }
    clear() {
        clearInterval(this.timer);
        this.timer = undefined;
        this.threads.clear();
        if (this.db) {
            try {
                this.db.prepare("delete from codex_voice_presence where connection_id = ?").run(this.connectionId);
            }
            catch { /* Inaccessible observations expire even if cleanup cannot write. */ }
            this.db.close();
            this.db = undefined;
        }
        this.connectionId = undefined;
    }
}
