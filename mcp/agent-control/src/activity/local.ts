import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import Database from "../storage/database.js";
import type { ActivityDelivery, ActivityItem, ActivityMessage, ActivityPage, ActivityState, NativeQuestion } from "./types.js";

export interface Observation extends Omit<ActivityItem, "project" | "projectId"> {
  directory?: string | null;
  deliveries?: ActivityDelivery[];
  nativeQuestions?: NativeQuestion[];
  /** Private routing data for a thread in an additional Codex home. */
  codexOwner?: { home: string; accountId?: string; threadId: string; rolloutPath: string };
  codexAccountId?: string;
  desktopThreadId?: string;
  // The reader is never serialized. A browser supplies an observed id, never a path.
  messages?: (before?: number, includeTools?: boolean, includeReferences?: boolean) => ActivityPage;
}

export function localDb(path: string) {
  return new Database(path, { readonly: true, fileMustExist: true, timeout: 150 });
}

export function label(value: unknown): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, 100) : "";
}

// Incomplete, abandoned turns survive process exits. Silence is not a completion.
export function recentSignal(timestamp: number, now: number): ActivityState {
  return now - timestamp < 5 * 60_000 && timestamp <= now + 60_000 ? "working" : "unknown";
}

/** Only read the tail for status. Large tool outputs and partial writes can split records. */
export function sessionTail(root: string, file: string, bytes = 96 * 1024, before?: number) {
  const path = realpathSync(file);
  const rel = relative(realpathSync(root), path);
  if (!path.endsWith(".jsonl") || rel.split(sep)[0] === ".." || isAbsolute(rel)) throw new Error("Invalid session.");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Invalid session.");
    const end = Math.min(before ?? stat.size, stat.size);
    const start = Math.max(0, end - bytes);
    const data = Buffer.alloc(end - start);
    const size = readSync(fd, data, 0, data.length, start);
    const lines = data.toString("utf8", 0, size).split("\n");
    if (start) {
      lines.shift();
      const header = Buffer.alloc(8192);
      const used = readSync(fd, header, 0, header.length, 0);
      lines.unshift(header.toString("utf8", 0, used).split("\n", 1)[0]);
    }
    const rows = lines.flatMap(line => {
      try { return line ? [JSON.parse(line)] : []; } catch { return []; }
    }).filter(row => row && typeof row === "object");
    // Include the split record in the next, older window. Always advance
    // even if a single large tool output occupies the entire read.
    const newline = data.indexOf(10);
    const next = start + (newline < 0 || newline + 1 === size ? 0 : newline + 1);
    return { rows, before: start ? next : undefined };
  } finally { closeSync(fd); }
}

export function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function jsonRecord(value: string) {
  try { return record(JSON.parse(value)); } catch { return undefined; }
}

export function isPublic(value: Record<string, unknown>) {
  return !value.synthetic && !value.isSynthetic && !value.private && !value.isPrivate && !value.hidden && !value.ignored
    && ![value.visibility, value.phase, value.channel].some(kind => ["private", "hidden", "analysis", "reasoning", "thinking", "internal"].includes(String(kind)));
}

export function publicMessage(role: unknown, content: unknown, phase?: unknown): ActivityMessage[] {
  if (role !== "user" && role !== "assistant") return [];
  const text = typeof content === "string" ? content : Array.isArray(content)
    ? content.flatMap(value => {
      const part = record(value);
      return part && isPublic(part) && ["text", "input_text", "output_text"].includes(String(part.type)) && typeof part.text === "string"
        ? [part.text] : [];
    }).join("\n") : "";
  if (!text.trim()) return [];
  const message: ActivityMessage = { role, text };
  if (role === "assistant") {
    if (phase === "commentary") message.phase = "commentary";
    if (phase === "final" || phase === "final_answer") message.phase = "final";
  }
  return [message];
}

/** Keep public text adjacent within a message and flush it before each tool. */
export function orderedMessages(role: "assistant" | "user", parts: unknown[], tool: (part: Record<string, unknown>, index: number) => ActivityMessage[]): ActivityMessage[] {
  const messages: ActivityMessage[] = [];
  const text: Record<string, unknown>[] = [];
  parts.forEach((value, index) => {
    const part = record(value);
    if (!part || !isPublic(part)) return;
    if (["text", "input_text", "output_text"].includes(String(part.type))) text.push(part);
    else {
      const tools = tool(part, index);
      if (!tools.length) return;
      messages.push(...publicMessage(role, text.splice(0)), ...tools);
    }
  });
  messages.push(...publicMessage(role, text));
  return messages;
}
