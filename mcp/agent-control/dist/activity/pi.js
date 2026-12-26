import { defaultAgentName } from "../agent-names.js";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isPublic, label, orderedMessages, publicMessage, recentSignal, record, sessionTail } from "./local.js";
import { activityTool, mergeActivityTools } from "./tool-messages.js";
import { DELIVERY_WINDOW_MS } from "./types.js";
const observedSessions = new WeakMap();
export function observedPiSession(item) {
    return item.source === "pi" && !item.agentId && item.messages ? observedSessions.get(item.messages) : undefined;
}
export function piMessages(root, file, id, before, includeTools = false, includeReferences = false) {
    const page = sessionTail(root, file, 1024 * 1024, before);
    if (page.rows[0]?.type !== "session" || page.rows[0].id !== id)
        return { messages: [] };
    const messages = page.rows.flatMap(row => {
        const message = record(row.message);
        if (row.type !== "message" || !message || !isPublic(message))
            return [];
        if (!includeTools) {
            const phase = message.stopReason === "stop" ? "final" : message.stopReason === "toolUse" ? "commentary" : undefined;
            return publicMessage(message.role, message.content, includeReferences ? phase : undefined);
        }
        if (message.role === "toolResult" && typeof message.toolCallId === "string" && message.toolCallId) {
            return [activityTool({ name: message.toolName ?? "Tool result", status: message.isError ? "failed" : "completed",
                    output: message.content }, message.toolCallId)];
        }
        if (message.role === "assistant" && Array.isArray(message.content)) {
            return orderedMessages(message.role, message.content, part => {
                if (part.type !== "toolCall" || typeof part.id !== "string" || !part.id || typeof part.name !== "string")
                    return [];
                return [activityTool({ name: part.name, status: "running", input: part.arguments,
                        command: record(part.arguments)?.command }, part.id)];
            });
        }
        return publicMessage(message.role, message.content);
    });
    return { messages: includeTools ? mergeActivityTools(messages) : messages, before: page.before };
}
function sessionDirectory() {
    const home = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
    let directory = process.env.PI_CODING_AGENT_SESSION_DIR;
    if (!directory) {
        try {
            directory = JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).sessionDir;
        }
        catch { /* Optional Pi settings. */ }
    }
    if (directory?.startsWith("~/"))
        return join(homedir(), directory.slice(2));
    return directory && isAbsolute(directory) ? directory : join(home, "sessions");
}
export function piActivity(now, since) {
    const root = resolve(sessionDirectory());
    const files = new Set();
    for (const entry of readdirSync(root, { withFileTypes: true })) {
        const path = join(root, entry.name);
        if (entry.isFile() && path.endsWith(".jsonl"))
            files.add(path);
        if (entry.isDirectory()) {
            for (const file of readdirSync(path, { withFileTypes: true })) {
                if (file.isFile() && file.name.endsWith(".jsonl"))
                    files.add(join(path, file.name));
            }
        }
    }
    const items = new Map();
    function visit(file) {
        if (items.has(file))
            return items.get(file);
        if (!files.has(file))
            return;
        try {
            const { rows } = sessionTail(root, file);
            const header = rows[0];
            if (header?.type !== "session" || typeof header.id !== "string" || !header.id)
                return;
            const latest = rows.reverse().find(row => row.type === "message" && ["user", "assistant", "toolResult"].includes(row.message?.role));
            const message = latest?.message;
            const updatedAt = Date.parse(latest?.timestamp ?? header.timestamp) || statSync(file).mtimeMs;
            let state = "unknown";
            if (message?.stopReason === "stop" || message?.stopReason === "length")
                state = "completed";
            else if (message?.stopReason === "aborted")
                state = "stopped";
            else if (message?.stopReason === "error")
                state = "failed";
            else if (message && (message.role !== "assistant" || ["toolUse", "pending"].includes(message.stopReason)))
                state = recentSignal(updatedAt, now);
            const messages = (before, includeTools, refs) => piMessages(root, file, header.id, before, includeTools, refs);
            const item = {
                source: "pi", id: `pi:${header.id}`, state, updatedAt, directory: header.cwd,
                name: label(rows.find(row => row.type === "session_info")?.name) || defaultAgentName(header.id),
                model: label(rows.find(row => row.message?.model)?.message.model) || undefined,
                messages,
                deliveries: rows.flatMap(row => {
                    if (row.type !== "message" || row.message?.role !== "user" || typeof row.id !== "string" ||
                        !row.id || !isPublic(row.message))
                        return [];
                    const observedAt = Date.parse(row.timestamp);
                    if (!Number.isFinite(observedAt) || observedAt < now - DELIVERY_WINDOW_MS || observedAt > now)
                        return [];
                    return [{ id: `pi-input:${header.id}:${row.id}`, to: `pi:${header.id}`, observedAt }];
                })
            };
            observedSessions.set(messages, { root, file, id: header.id });
            items.set(file, item);
            if (typeof header.parentSession === "string")
                item.parentId = visit(resolve(header.parentSession))?.id;
            return item;
        }
        catch {
            return;
        } // A single unreadable or rotating transcript is not a source outage.
    }
    for (const file of files) {
        try {
            if (statSync(file).mtimeMs >= since)
                visit(file);
        }
        catch { /* Removed between directory reads. */ }
    }
    return [...items.values()];
}
