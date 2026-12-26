import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { defaultAgentName } from "../agent-names.js";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { belongsToThread, isCliSession } from "../adapters/codex-session.js";
import { hasConfirmedCodexWriter } from "../adapters/cli-writer.js";
import { sameNativePath } from "../core/paths.js";
import { containsPath } from "../core/portable-resources.js";
import { codexNamespace, codexCliProfiles, readCodexQuotaConfiguration } from "../usage/codex-cli-profiles.js";
import { isPublic, jsonRecord, label, localDb, publicMessage, recentSignal, record, sessionTail } from "./local.js";
import { activityTool, mergeActivityTools } from "./tool-messages.js";
import { codexTasks } from "./codex-tasks.js";
import { codexDeliveries } from "./codex-deliveries.js";
import { rolloutTurn } from "./codex-turn-evidence.js";
import { DELIVERY_WINDOW_MS } from "./types.js";
function newest(home, prefix) {
    const pattern = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`);
    return readdirSync(home).filter(name => pattern.test(name))
        .sort((a, b) => Number(pattern.exec(b)[1]) - Number(pattern.exec(a)[1]))[0];
}
function codexHome() {
    return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}
export async function codexActivityHomes() {
    const serviceHome = codexHome();
    const [canonical, configuration] = await Promise.all([
        realpath(serviceHome).catch(() => serviceHome),
        readCodexQuotaConfiguration()
    ]);
    const profiles = await codexCliProfiles(configuration.profiles);
    const primary = profiles.find(profile => sameNativePath(profile.home, canonical));
    return [{ home: serviceHome, accountId: primary?.configured ? primary.id : undefined, label: primary?.configured ? primary.label ?? primary.id : undefined }, ...profiles.flatMap(profile => {
            // The desktop launcher preserves an inherited CLI home alongside the registry.
            const inheritedCli = profile.id === "environment" && !!process.env.AGENT_CONTROL_DESKTOP_CLI_HOME;
            if ((!profile.configured && !inheritedCli) || sameNativePath(profile.home, canonical))
                return [];
            return [{ home: profile.home, accountId: profile.id, namespace: codexNamespace(profile.home), label: profile.label ?? (inheritedCli ? "CLI environment" : profile.id) }];
        })];
}
function activityIndex({ home, namespace }, file) {
    const path = join(home, file);
    if (!namespace)
        return path;
    const canonical = realpathSync(path);
    if (!containsPath(home, canonical) || !statSync(canonical).isFile())
        throw new Error("Invalid Codex index.");
    return canonical;
}
export function codexActiveGoalItems(scope = { home: codexHome() }) {
    const { home, namespace = "" } = scope;
    let db;
    try {
        // Older Codex versions stored Goals in the main index. Once the dedicated
        // database exists, consulting the old copy could revive a paused Goal.
        const file = newest(home, "goals") ?? newest(home, "state");
        if (!file)
            return [];
        db = localDb(activityIndex(scope, file));
        const rows = db.prepare("select thread_id from thread_goals where status='active'").all();
        return rows.map(({ thread_id }) => `codex:${namespace}${thread_id}`);
    }
    catch {
        return []; // No Goal metadata in older builds or during a database rotation.
    }
    finally {
        db?.close();
    }
}
const NATIVE_TOOLS = ["sleep", "commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "plan",
    "functionCallOutput", "collabAgentToolCall", "subAgentActivity", "imageView", "imageGeneration"];
const INTERNAL_USER_TEXT = /^\s*(?:# AGENTS\.md instructions|<(?:environment_context|INSTRUCTIONS|user_instructions|developer_instructions|permissions instructions|skills_instructions|turn_aborted|subagent_notification|collaboration_mode)(?:\s|>))/i;
function codexUserMessage(item) {
    const metadata = record(item.internal_chat_message_metadata_passthrough);
    const kinds = metadata?.content_item_kinds;
    const content = Array.isArray(item.content) ? item.content.filter((value, index) => {
        const part = record(value);
        if (!part || typeof part.text !== "string")
            return false;
        if (Array.isArray(kinds) && typeof kinds[index] === "string" && kinds[index] !== "unknown") {
            return kinds[index] === "user.text" || (kinds[index] === "user.answered_question" && questionReply(part.text).length > 0);
        }
        return !INTERNAL_USER_TEXT.test(part.text);
    }) : typeof item.content === "string" && !INTERNAL_USER_TEXT.test(item.content) ? item.content : [];
    const visible = publicMessage("user", content);
    const reply = visible.length ? questionReply(visible[0].text) : [];
    if (reply.length)
        return publicMessage("user", reply.map(entry => entry.answer).join("\n"));
    return visible;
}
// Desktop receives delegated input as a tool result. Use it only as private
// evidence for a tagged Machiya request, never as public transcript text.
function delegatedRequest(item, turnId) {
    if (!turnId || item.namespace !== "codex_app" || item.name !== "send_message_to_thread" || typeof item.output !== "string")
        return [];
    const match = /^<codex_delegation>\s+<source_thread_id>[\da-f-]{36}<\/source_thread_id>\s+<input>(\[Machiya request [\da-f-]{36}\]\n[\s\S]*)<\/input>\s+<\/codex_delegation>$/i.exec(item.output);
    return match ? [{ role: "user", text: match[1], metadata: { turnId, delegation: true } }] : [];
}
/** Project only public conversation items from the already attached endpoint. */
export function attachedMessages(turns) {
    return turns.slice(-40).flatMap(turn => (turn.items ?? []).flatMap(value => {
        const item = record(value);
        if (!item || !isPublic(item))
            return [];
        const messages = item.type === "userMessage" ? codexUserMessage(item) :
            item.type === "agentMessage" ? publicMessage("assistant", item.text, item.phase) : [];
        for (const message of messages)
            message.metadata = { turnId: turn.id, turnStatus: turn.status };
        return messages;
    })).slice(-320);
}
function nativeTool(type, item, id) {
    const tool = { status: item.status, exitCode: item.exitCode, error: item.error };
    switch (type) {
        case "commandExecution": return activityTool({ ...tool, name: "Command", command: item.command, output: item.aggregatedOutput }, id);
        case "fileChange": return activityTool({ ...tool, name: "File changes", output: item.changes }, id);
        case "mcpToolCall":
        case "dynamicToolCall":
            return activityTool({ ...tool, name: item.tool ?? item.name ?? "Tool", input: item.arguments,
                output: item.contentItems ?? item.result }, id);
        case "webSearch": return activityTool({ ...tool, name: "Web search", input: item.query || item.action, output: item.results }, id, "item.completed");
        case "sleep": return activityTool({ ...tool, name: "Wait", input: { durationMs: item.durationMs } }, id, "item.completed");
        case "plan": return activityTool({ ...tool, name: "Plan", output: item.text ?? item.plan }, id, "item.completed");
        case "functionCallOutput": return activityTool({ ...tool, name: item.name ?? "Tool result", output: item.output }, id, "item.completed");
        case "collabAgentToolCall":
        case "subAgentActivity": return activityTool({ ...tool, name: item.tool ?? "Subagent",
            input: item.kind ?? item.agentPath, output: item.agentsStates }, id);
        case "imageView": return activityTool({ ...tool, name: "View image", input: item.path }, id, "item.completed");
        case "imageGeneration": return activityTool({ ...tool, name: "Generate image", input: item.revisedPrompt,
            output: item.savedPath, error: item.failure }, id);
    }
}
function rolloutTool(item, id) {
    const callId = typeof item.call_id === "string" && item.call_id ? item.call_id : id;
    switch (item.type) {
        case "function_call":
        case "custom_tool_call": {
            const input = item.arguments ?? item.input;
            const args = typeof input === "string" ? jsonRecord(input) : record(input);
            return activityTool({ name: item.name ?? "Tool", status: "running", input, command: args?.cmd ?? args?.command }, callId);
        }
        case "function_call_output":
        case "custom_tool_call_output":
            return activityTool({ name: item.name ?? "Tool result", status: item.status, output: item.output }, callId, "item.completed");
        case "web_search_call": return activityTool({ name: "Web search", status: item.status, input: item.action }, id);
        case "local_shell_call": {
            const command = record(item.action)?.command;
            return activityTool({ name: "Command", status: item.status,
                command: Array.isArray(command) ? command.filter(value => typeof value === "string").join(" ") : command }, callId);
        }
        case "image_generation_call": return activityTool({ name: "Generate image", status: item.status,
            input: item.revised_prompt }, id);
    }
}
function messages(history, home, thread, pending, before, includeTools = false, includeReferences = false) {
    if (history) {
        let db;
        try {
            db = localDb(history);
            const types = ["agentMessage", "userMessage", ...(includeTools ? NATIVE_TOOLS : [])];
            const turn = includeReferences && db.prepare("select 1 from pragma_table_info('thread_items') where name='turn_id'").get();
            const delegated = turn && !includeTools ? " or (item_type='functionCallOutput' and json_extract(item_json, '$.namespace')='codex_app' and json_extract(item_json, '$.name')='send_message_to_thread')" : "";
            const rows = db.prepare(`select item_type, rollout_ordinal, item_json${turn ? ", turn_id" : ""} from thread_items
        where thread_id = ? and rollout_ordinal < ? and (item_type in (${types.map(() => "?").join(",")})${delegated})
        order by rollout_ordinal desc limit 41`).all(thread.id, before ?? Number.MAX_SAFE_INTEGER, ...types);
            if (rows.length) {
                const messages = rows.slice(0, 40).reverse().flatMap(row => {
                    const item = jsonRecord(row.item_json);
                    if (!item || !isPublic(item))
                        return [];
                    if (row.item_type === "functionCallOutput" && !includeTools)
                        return delegatedRequest(item, row.turn_id);
                    if (row.item_type === "agentMessage" || row.item_type === "userMessage") {
                        // Desktop also emits a Markdown copy. Show it as history once the card is gone.
                        if (item.delivery === "async" && pending.some(input => input.callId === item.id))
                            return [];
                        const output = row.item_type === "agentMessage" ? publicMessage("assistant", item.text, item.phase) : codexUserMessage(item);
                        if (row.turn_id && output[0])
                            output[0].metadata = { turnId: row.turn_id };
                        return output;
                    }
                    const tool = nativeTool(row.item_type, item, typeof item.id === "string" && item.id ? item.id : `item:${row.rollout_ordinal}`);
                    return tool ? [tool] : [];
                });
                return { messages, before: rows.length > 40 ? rows[39].rollout_ordinal : undefined };
            }
        }
        catch { /* Older projections may lack thread_items. */ }
        finally {
            db?.close();
        }
    }
    if (!belongsToThread(thread.rollout_path, home, thread.id))
        return { messages: [] };
    const page = sessionTail(join(home, "sessions"), thread.rollout_path, 1024 * 1024, before);
    const messages = page.rows.flatMap((row, index) => {
        const item = record(row.payload);
        if (row.type !== "response_item" || !item || !isPublic(item))
            return [];
        if (item.type === "message")
            return item.role === "user" ? codexUserMessage(item) : publicMessage(item.role, item.content, item.phase);
        if (!includeTools)
            return [];
        const tool = rolloutTool(item, typeof item.id === "string" && item.id ? item.id : `rollout:${row.timestamp}:${index}`);
        return tool ? [tool] : [];
    });
    return { before: page.before, messages: includeTools ? mergeActivityTools(messages) : messages };
}
function questionText(value) {
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
const REPLY_OPEN = "<send_user_message_question_reply>";
const REPLY_CLOSE = "</send_user_message_question_reply>";
function questionReply(text) {
    const body = text.trim();
    if (!body.startsWith(REPLY_OPEN) || !body.endsWith(REPLY_CLOSE))
        return [];
    try {
        const parsed = JSON.parse(body.slice(REPLY_OPEN.length, -REPLY_CLOSE.length));
        const entries = Array.isArray(parsed) ? parsed : [parsed];
        return entries.every(entry => typeof entry?.questionItemId === "string" && typeof entry.answer === "string") ? entries : [];
    }
    catch {
        return [];
    }
}
function questionInput(threadId, callId, index, kind, value, turnId) {
    // A signal-only entry carries no recordable identity. Do not recover private
    // content from a tool envelope or synthesize an ID from the display position.
    const source = record(value);
    const prompt = source && isPublic(source) && !source.isSecret && !source.is_secret
        ? questionText(kind === "async" ? source.title : source.question) : undefined;
    if (!prompt)
        return { callId, question: {} };
    const options = Array.isArray(source?.options) ? source.options.flatMap((value, index) => {
        const option = record(value);
        if (option && (!isPublic(option) || option.isSecret || option.is_secret))
            return [];
        const label = questionText(option ? option.label : value);
        return label ? [{ id: String(index + 1), label, description: questionText(option?.description) }] : [];
    }) : [];
    const question = options.length ? { prompt, options } : { prompt };
    if (!turnId || !callId)
        return { callId, question };
    const questionKey = kind === "blocking" && typeof source?.id === "string" && source.id ? source.id : undefined;
    const ref = { turnId, callId, index, kind, questionKey };
    const digest = createHash("sha256").update(JSON.stringify([threadId, ref, question])).digest("hex");
    return { callId, question: { ...question, nativeId: `native_${digest}` }, ref };
}
function blockingInputs(threadId, item, turnId) {
    const callId = typeof item.call_id === "string" ? item.call_id : "";
    const args = typeof item.arguments === "string" ? jsonRecord(item.arguments) : record(item.arguments);
    return callId && isPublic(item) && args && isPublic(args) && Array.isArray(args.questions) && args.questions.length
        ? args.questions.map((value, index) => questionInput(threadId, callId, index, "blocking", value, turnId))
        : [{ callId, question: {} }];
}
function threadRollout(home, thread, bytes) {
    if (!existsSync(thread.rollout_path) || !belongsToThread(thread.rollout_path, home, thread.id))
        return [];
    return sessionTail(join(home, "sessions"), thread.rollout_path, bytes).rows;
}
function readTurnTail(home, thread, now) {
    try {
        let rows = threadRollout(home, thread);
        const updatedAt = thread.updated_at * 1000;
        let evidence = rolloutTurn(rows, thread.id, updatedAt, now);
        // A media result may occupy the entire first window. Bound the fallback so
        // a poll never reparses a whole conversation just to recover the start.
        if (!evidence && rows.length && recentSignal(updatedAt, now) === "working") {
            rows = threadRollout(home, thread, 4 * 1024 * 1024);
            evidence = rolloutTurn(rows, thread.id, updatedAt, now);
        }
        return { rows, evidence, fileSize: rows.length ? statSync(thread.rollout_path).size : undefined };
    }
    catch { /* A rotation can race an index read. */ }
    return { rows: [], evidence: undefined, fileSize: undefined };
}
function blockingTailInputs(rows, threadId, evidence, projectedId) {
    const resolved = new Set();
    const start = evidence?.boundary ?? -1;
    const turnId = evidence?.id ?? projectedId;
    for (let index = rows.length - 1; index > start; index--) {
        const { type, payload: item } = rows[index];
        if (!item || type !== "response_item")
            continue;
        const tagged = record(item.internal_chat_message_metadata_passthrough)?.turn_id;
        if (turnId && tagged && tagged !== turnId)
            continue;
        if (item.type === "function_call_output" || item.type === "custom_tool_call_output")
            resolved.add(item.call_id);
        if (item.type !== "function_call" || item.name !== "request_user_input" || resolved.has(item.call_id))
            continue;
        if (start < 0 && (!turnId || tagged !== turnId))
            return [{ callId: "", question: {} }];
        const unique = rows.slice(start + 1).filter(row => row.type === "response_item" &&
            row.payload?.type === "function_call" && row.payload.call_id === item.call_id).length === 1;
        return blockingInputs(threadId, item, unique ? turnId : undefined);
    }
    return [];
}
function asyncTailInputs(rows, threadId, turnId) {
    if (!turnId)
        return [];
    const replies = new Set();
    const seen = new Set();
    const pending = [];
    for (let index = rows.length - 1; index >= 0; index--) {
        const { type, payload } = rows[index];
        if (!payload || !isPublic(payload))
            continue;
        if (type === "response_item" && payload.type === "message" && payload.role === "user"
            && record(payload.internal_chat_message_metadata_passthrough)?.turn_id === turnId && Array.isArray(payload.content)) {
            for (const value of payload.content) {
                const part = record(value);
                if (typeof part?.text === "string" && isPublic(part)) {
                    for (const reply of questionReply(part.text))
                        replies.add(reply.questionItemId);
                }
            }
        }
        if (type !== "event_msg" || payload.thread_id !== threadId || payload.turn_id !== turnId || payload.type !== "item_completed")
            continue;
        const item = record(payload.item);
        if (item?.type !== "AgentMessage" || item.delivery !== "async" || typeof item.id !== "string"
            || !Array.isArray(item.questions) || !isPublic(item) || seen.has(item.id))
            continue;
        seen.add(item.id);
        // The rollout can establish that a card was displayed. Leave delivery
        // bookkeeping to the indexed input, whose reply identity can be verified.
        for (const [position, value] of item.questions.entries()) {
            if (!replies.has(desktopQuestionId(item.id, position)))
                pending.push(questionInput(threadId, item.id, position, "async", value));
        }
    }
    return pending;
}
function turnReader(db) {
    try {
        const hasId = db?.prepare("select 1 from pragma_table_info('thread_turns') where name='turn_id'").get();
        const hasEndOffset = db?.prepare("select 1 from pragma_table_info('thread_turns') where name='rollout_end_byte_offset'").get();
        return db?.prepare(`select status, started_at, completed_at, rollout_ordinal${hasId ? ",turn_id" : ""}${hasEndOffset ? ",rollout_end_byte_offset" : ""} from thread_turns
      where thread_id = ? order by started_at desc, rollout_ordinal desc limit 1`);
    }
    catch {
        return undefined;
    }
}
function asyncQuestionProjection(db, exact) {
    const hasId = db.prepare("select 1 from pragma_table_info('thread_items') where name='turn_id'").get();
    const scope = "thread_id=?" + (exact ? " and turn_id=?" : " and rollout_ordinal>=?" + (hasId ? " and (? is null or turn_id=?)" : ""));
    const base = `from thread_items where ${scope}`;
    return {
        hasId: Boolean(hasId),
        questions: db.prepare(`select item_id, item_json, rollout_ordinal, ${hasId ? "turn_id" : "null as turn_id"},
      count(*) over (partition by item_id${hasId ? ",turn_id" : ""}) as copies ${base} and item_type='agentMessage'
      and json_extract(item_json,'$.delivery')='async' and json_array_length(item_json,'$.questions')>0 order by rollout_ordinal`),
        replies: db.prepare(`select item_id,item_json,rollout_ordinal from thread_items where ${scope} and item_type='userMessage'
      and trim(json_extract(item_json,'$.content[0].text'),char(9,10,13,32)) glob '${REPLY_OPEN}*${REPLY_CLOSE}' order by rollout_ordinal`)
    };
}
function projectedReplies(rows) {
    return rows.flatMap(row => {
        const item = jsonRecord(row.item_json);
        const part = record(Array.isArray(item?.content) && item.content.length === 1 ? item.content[0] : undefined);
        if (!item || !isPublic(item) || !part || !isPublic(part) || !["text", "input_text"].includes(String(part.type)) || typeof part.text !== "string")
            return [];
        return questionReply(part.text).map(reply => ({ ...reply, ordinal: row.rollout_ordinal }));
    });
}
function desktopQuestionId(callId, index) {
    return JSON.stringify(["request_user_input_async", callId, index]);
}
function questionReader(db) {
    if (!db)
        return;
    try {
        const { hasId, questions, replies } = asyncQuestionProjection(db, false);
        return (thread, turn) => {
            try {
                const params = [thread, turn.rollout_ordinal, ...(hasId ? [turn.turn_id ?? null, turn.turn_id ?? null] : [])];
                const calls = questions.all(...params);
                if (!calls.length)
                    return [];
                const answered = new Map(projectedReplies(replies.all(...params))
                    .map(reply => [reply.questionItemId, reply.ordinal]));
                const pending = [];
                for (const call of calls) {
                    const item = jsonRecord(call.item_json);
                    if (!item || !Array.isArray(item.questions) || !call.item_id)
                        continue;
                    for (const [index, question] of item.questions.entries()) {
                        if ((answered.get(desktopQuestionId(call.item_id, index)) ?? -1) > call.rollout_ordinal)
                            continue;
                        const turnId = call.copies === 1 && call.turn_id === turn.turn_id ? turn.turn_id : undefined;
                        pending.push(questionInput(thread, call.item_id, index, "async", isPublic(item) ? question : undefined, turnId));
                    }
                }
                return pending;
            }
            catch { /* An incomplete projection is not a request for input. */ }
            return [];
        };
    }
    catch {
        return undefined;
    } // Older projections lack thread_items.
}
function preferRollout(evidence, turn, projectedAt) {
    if (!turn)
        return true;
    if (evidence.id && evidence.id === turn.turn_id) {
        return turn.status === "inProgress" || (evidence.status !== "inProgress" && evidence.at >= projectedAt);
    }
    // An item belonging to an older turn can finish after a newer turn starts.
    // Compare when that item began, rather than promoting it by its completion time.
    return evidence.kind === "item" ? evidence.since > projectedAt : evidence.at >= projectedAt;
}
function threadQuestionState(home, thread, now, lastTurn, pendingQuestion) {
    const turn = lastTurn?.get(thread.id);
    const projectionAt = Math.max(turn?.completed_at ?? 0, turn?.started_at ?? 0) * 1000;
    const indexAt = thread.updated_at * 1000;
    const shouldRead = turn?.status === "inProgress" || (turn ? indexAt > projectionAt : indexAt >= now - 60 * 60_000)
        || recentSignal(indexAt, now) === "working";
    const { rows, evidence, fileSize } = shouldRead ? readTurnTail(home, thread, now) : { rows: [], evidence: undefined, fileSize: undefined };
    const selected = evidence && preferRollout(evidence, turn, projectionAt) ? evidence : undefined;
    const outsideFile = fileSize !== undefined && (turn?.rollout_end_byte_offset ?? 0) > fileSize;
    const status = selected?.status ?? (outsideFile ? undefined : turn?.status);
    const currentId = selected?.id ?? turn?.turn_id;
    if (status === "completed" || status === "failed" || status === "interrupted") {
        const state = status === "interrupted" ? "paused" : status;
        return { state, updatedAt: selected?.at ?? projectionAt, inputs: [], pending: [], workRevision: `${currentId ?? turn?.rollout_ordinal ?? ""}:${status}` };
    }
    const currentRows = evidence && !selected && evidence.id !== currentId ? [] : rows;
    const blocking = blockingTailInputs(currentRows, thread.id, selected, currentId);
    const projected = turn && (!selected?.id || selected.id === turn.turn_id) ? turn
        : currentId && selected ? { status: "inProgress", turn_id: currentId, rollout_ordinal: 0, started_at: 0, completed_at: 0 } : undefined;
    const indexed = projected && status === "inProgress" ? pendingQuestion?.(thread.id, projected) ?? [] : [];
    const pending = indexed.length ? indexed : status === "inProgress" ? asyncTailInputs(currentRows, thread.id, currentId) : [];
    const updatedAt = Math.max(selected?.at ?? 0, projectionAt, indexAt);
    let state = "unknown";
    if (blocking.length)
        state = "waiting";
    else if (status === "inProgress") {
        // An ordinary tool or wait stays part of the active turn. For older turns,
        // require a writable rollout held by Codex rather than trusting silence.
        if (recentSignal(selected?.at ?? projectionAt, now) === "working"
            || (rows.length > 0 && hasConfirmedCodexWriter(thread.rollout_path)))
            state = "working";
    }
    return { inputs: [...pending, ...blocking], state, updatedAt, pending, workRevision: `${currentId ?? turn?.rollout_ordinal ?? ""}:${status ?? ""}` };
}
function findCodexThread(home, threadId) {
    const file = newest(home, "state");
    if (!file)
        return;
    const db = localDb(join(home, file));
    try {
        return indexedThreads(db, threadId)[0];
    }
    finally {
        db.close();
    }
}
function openThreadHistory(home) {
    const file = newest(home, "thread_history");
    if (file)
        return localDb(join(home, file));
}
export function codexPendingQuestion(threadId, nativeId) {
    const home = codexHome();
    let db;
    try {
        const thread = findCodexThread(home, threadId);
        if (!thread)
            return;
        try {
            db = openThreadHistory(home);
        }
        catch { /* Use the rollout if the index is rotating. */ }
        const { inputs, state } = threadQuestionState(home, thread, Date.now(), turnReader(db), questionReader(db));
        const input = inputs.find(value => value.question.nativeId === nativeId);
        if (input?.ref)
            return { question: input.question, ref: input.ref, state };
    }
    catch { /* Do not record from a stale or unreadable source. */ }
    finally {
        db?.close();
    }
}
function answerMatchesOption(question, answer, optionId) {
    if (!optionId)
        return true;
    const matching = question.options?.filter(option => option.label === answer);
    return matching?.length === 1 && matching[0].id === optionId;
}
function hasProjectedReply(db, threadId, ref, nativeId, answer, optionId) {
    const { questions, replies } = asyncQuestionProjection(db, true);
    const calls = questions.all(threadId, ref.turnId).filter(call => call.item_id === ref.callId);
    if (calls.length !== 1)
        return false;
    const call = calls[0];
    const item = jsonRecord(call.item_json);
    if (!item || !isPublic(item) || !Array.isArray(item.questions))
        return false;
    const { question } = questionInput(threadId, ref.callId, ref.index, "async", item.questions[ref.index], ref.turnId);
    if (question.nativeId !== nativeId || !question.prompt || !answerMatchesOption(question, answer, optionId))
        return false;
    const rawPrompt = record(item.questions[ref.index])?.title;
    if (typeof rawPrompt !== "string")
        return false;
    // Codex replaces line breaks and truncates prompt text at a UTF-8 boundary
    // when producing an explicit form reply. Never accept a plain user message.
    const bytes = Buffer.from(rawPrompt);
    let end = Math.min(bytes.length, 512);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80)
        end--;
    const prefix = bytes.subarray(0, end).toString().replace(/[\r\n]/g, " ");
    const exact = projectedReplies(replies.all(threadId, ref.turnId)).filter(reply => reply.ordinal > call.rollout_ordinal && reply.questionItemId === desktopQuestionId(ref.callId, ref.index)
        && (reply.question === rawPrompt || reply.question === prefix));
    return exact.length > 0 && exact.every(reply => reply.answer === answer);
}
function hasBlockingReply(home, thread, ref, nativeId, answer, optionId) {
    if (!ref.questionKey)
        return false;
    let inTurn = false;
    let matched = false;
    // Read only a bounded slice of the owned rollout. No other turn can verify
    // a reply even if the native caller reused the same call and question IDs.
    for (const { type, payload: item } of threadRollout(home, thread, 1024 * 1024)) {
        if (!item)
            continue;
        if (type === "event_msg") {
            if (item.type === "task_started") {
                inTurn = item.turn_id === ref.turnId;
                matched = false;
            }
            else if (item.type === "task_complete" || item.type === "turn_aborted") {
                inTurn = false;
            }
        }
        if (!inTurn || type !== "response_item" || item.call_id !== ref.callId)
            continue;
        if (item.type === "function_call" && item.name === "request_user_input") {
            const input = blockingInputs(thread.id, item, ref.turnId)[ref.index];
            if (matched || input?.question.nativeId !== nativeId || !answerMatchesOption(input.question, answer, optionId))
                return false;
            const args = typeof item.arguments === "string" ? jsonRecord(item.arguments) : record(item.arguments);
            const questions = Array.isArray(args?.questions) ? args.questions : [];
            matched = questions.filter(value => record(value)?.id === ref.questionKey).length === 1;
        }
        if (item.type === "function_call_output" && matched && isPublic(item)) {
            const output = typeof item.output === "string" ? jsonRecord(item.output) : record(item.output);
            const answers = record(record(output?.answers)?.[ref.questionKey])?.answers;
            return Array.isArray(answers) && answers.length === 1
                && (answers[0] === answer || (!optionId && answers[0] === `user_note: ${answer}`));
        }
    }
    return false;
}
export function codexHasNativeReply(threadId, ref, nativeId, answer, optionId) {
    const home = codexHome();
    let db;
    try {
        if (ref.kind === "blocking") {
            const thread = findCodexThread(home, threadId);
            return Boolean(thread && hasBlockingReply(home, thread, ref, nativeId, answer, optionId));
        }
        db = openThreadHistory(home);
        return Boolean(db && hasProjectedReply(db, threadId, ref, nativeId, answer, optionId));
    }
    catch {
        return false;
    }
    finally {
        db?.close();
    }
}
function indexedThreads(db, id, since) {
    const columns = new Set(db.pragma("table_info(threads)").map(row => row.name));
    const optional = ["name", "agent_path", "agent_nickname", "model", "originator", "thread_source", "attached_thread_parent_id"]
        .filter(field => columns.has(field)).map(field => `t.${field},`).join(" ");
    const edges = db.prepare("select 1 from sqlite_master where type='table' and name='thread_spawn_edges'").get();
    return db.prepare(`select t.id, t.source, t.cwd, t.rollout_path, t.updated_at, ${optional}
    ${edges ? "e.parent_thread_id" : "null"} as parent from threads t
    ${edges ? "left join thread_spawn_edges e on e.child_thread_id=t.id" : ""}
    where t.archived=0${id ? " and t.id=?" : ""}${since !== undefined ? " and t.updated_at>=?" : ""}`).all(...(id ? [id] : []), ...(since !== undefined ? [since] : []));
}
function threadParent(thread) {
    let parent = thread.parent ?? thread.attached_thread_parent_id;
    if (!parent && thread.source?.startsWith("{")) {
        try {
            parent = JSON.parse(thread.source).subagent?.thread_spawn?.parent_thread_id;
        }
        catch { /* Unknown source. */ }
    }
    return parent;
}
function cliAndExecThreads(rows) {
    const children = new Map();
    const cli = new Set();
    for (const thread of rows) {
        // Standalone exec may inherit a Desktop originator. Input still needs proof of ownership.
        if (thread.source === "cli" || thread.source === "exec")
            cli.add(thread.id);
        const parent = threadParent(thread);
        if (!parent)
            continue;
        const siblings = children.get(parent);
        if (siblings)
            siblings.push(thread.id);
        else
            children.set(parent, [thread.id]);
    }
    // Set iteration also visits children added here. IDs are local to this index.
    for (const id of cli)
        for (const child of children.get(id) ?? [])
            cli.add(child);
    return rows.filter(thread => cli.has(thread.id));
}
function threadName(thread) {
    return label(thread.name) || label(thread.agent_path && basename(thread.agent_path).replaceAll("_", " "))
        || label(thread.agent_nickname) || defaultAgentName(thread.id);
}
/** Resolve the host-supplied id from the local index, without opening a transcript. */
export function codexInboxThread(id) {
    const home = codexHome();
    let db;
    try {
        const file = newest(home, "state");
        if (!file)
            return;
        db = localDb(join(home, file));
        const thread = indexedThreads(db, id)[0];
        if (!thread)
            return;
        return {
            id, name: threadName(thread), directory: thread.cwd || null, project: basename(thread.cwd || "") || "Codex",
            personal: !threadParent(thread) && ["vscode", "cli"].includes(thread.source) && thread.originator !== "agent-control"
        };
    }
    catch {
        return;
    }
    finally {
        db?.close();
    }
}
function conversationBranch(db, id) {
    const rows = new Map();
    for (let cursor = id; cursor && !rows.has(cursor);) {
        const thread = indexedThreads(db, cursor)[0];
        if (!thread)
            break;
        rows.set(thread.id, thread);
        const parent = threadParent(thread);
        cursor = typeof parent === "string" ? parent : "";
    }
    return [...rows.values()];
}
export async function codexActivity(now, since, registered, scope = { home: codexHome() }, only) {
    const { home, namespace = "" } = scope;
    const identity = (threadId) => `codex:${namespace}${threadId}`;
    const file = newest(home, "state");
    if (!file)
        throw new Error("Missing Codex index.");
    const db = localDb(activityIndex(scope, file));
    let turns;
    try {
        let historyName;
        try {
            historyName = newest(home, "thread_history");
            if (historyName)
                turns = localDb(activityIndex(scope, historyName));
        }
        catch { /* Use the rollout if the index is rotating. */ }
        const lastTurn = turnReader(turns);
        const pendingQuestion = questionReader(turns);
        const indexed = only ? conversationBranch(db, only) : indexedThreads(db);
        const rows = namespace ? cliAndExecThreads(indexed) : indexed;
        const threads = new Map(rows.map(row => [row.id, row]));
        const items = new Map();
        function visit(thread) {
            const existing = items.get(thread.id);
            if (existing)
                return existing;
            const parent = threadParent(thread);
            const { inputs, state, updatedAt, pending, workRevision } = threadQuestionState(home, thread, now, lastTurn, pendingQuestion);
            // Receipts with raw native IDs are scoped to the service home. Other
            // profiles can surface the question without advertising that binding.
            const desktopThreadId = !namespace && !parent && thread.thread_source !== "subagent" && thread.source === "vscode" &&
                thread.originator === "Codex Desktop" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(thread.id) ? thread.id : undefined;
            const nativeQuestions = inputs.map(({ question, ref }) => {
                if (namespace)
                    return { ...question, nativeId: undefined };
                if (desktopThreadId && ref?.kind === "async" && state === "working")
                    return { ...question, messageReply: "available" };
                return question;
            });
            const item = {
                id: identity(thread.id), source: isCliSession(thread) || (thread.source === "exec" && thread.thread_source === "user") ? "codex-cli" : "codex",
                name: threadName(thread),
                codexAccountId: scope.accountId,
                desktopThreadId,
                ...(scope.label ? { codexProfile: scope.label } : {}),
                ...(namespace ? { codexOwner: { home, accountId: scope.accountId, threadId: thread.id, rolloutPath: thread.rollout_path } } : {}),
                directory: thread.cwd, model: label(thread.model) || undefined, state, updatedAt, workRevision,
                tasks: !only && (state === "working" || nativeQuestions.length || updatedAt >= now - 10 * 60_000 || registered.has(thread.id))
                    ? codexTasks(home, thread.rollout_path, thread.id) : undefined,
                questionPending: nativeQuestions?.length ? true : undefined, nativeQuestions,
                messages: (before, includeTools, refs) => {
                    let history;
                    try {
                        if (historyName)
                            history = activityIndex(scope, historyName);
                    }
                    catch { /* Use the rollout. */ }
                    return messages(history, home, thread, nativeQuestions.length ? pending : [], before, includeTools, refs);
                }
            };
            items.set(thread.id, item);
            if (parent) {
                item.parentId = identity(parent);
                const owner = threads.get(parent);
                if (owner && visit(owner).source === "codex-cli")
                    item.source = "codex-cli";
            }
            return item;
        }
        // A controller poll can touch a months-old attachment today. Resolve its
        // actual turn before applying the time window so polling cannot revive it.
        let deadline = performance.now() + 16;
        for (const thread of rows) {
            if (thread.updated_at * 1000 < since && !registered.has(thread.id))
                continue;
            visit(thread);
            if (performance.now() >= deadline) {
                await setImmediate();
                deadline = performance.now() + 16;
            }
        }
        let deliveries = [];
        if (turns && !only) {
            try {
                const recent = [...items.entries()].filter(([, item]) => item.updatedAt >= now - DELIVERY_WINDOW_MS || item.state === "working");
                deliveries = codexDeliveries(turns, now, new Set(threads.keys()), recent.map(([id]) => id), namespace);
            }
            catch { /* Older projections may lack the delivery metadata. */ }
        }
        return { items: [...items.values()], deliveries };
    }
    finally {
        db.close();
        turns?.close();
    }
}
/** Only latest, failed, top-level turns. Never search arbitrary transcript text
 * for errors. Lookup by thread keeps large history indexes off the scan path. */
export function codexQuotaStops(scope, since) {
    const { home } = scope;
    const state = newest(home, "state"), history = newest(home, "thread_history");
    if (!state || !history)
        return [];
    let index, turns, goals;
    try {
        index = localDb(activityIndex(scope, state));
        turns = localDb(activityIndex(scope, history));
        const goalFile = newest(home, "goals");
        if (goalFile)
            goals = localDb(activityIndex(scope, goalFile));
        const goalDb = goals ?? index;
        const goal = goalDb.prepare("select 1 from sqlite_master where type='table' and name='thread_goals'").get()
            ? goalDb.prepare("select status from thread_goals where thread_id=?") : undefined;
        const last = turns.prepare(`select turn_id,status,error_json,completed_at from thread_turns
      where thread_id=? order by rollout_ordinal desc limit 1`);
        return indexedThreads(index, undefined, Math.floor(since / 1000)).flatMap(thread => {
            if (threadParent(thread) || !["vscode", "cli", "exec"].includes(thread.source) ||
                (scope.namespace && thread.source === "vscode") || (thread.thread_source && thread.thread_source !== "user"))
                return [];
            const turn = last.get(thread.id);
            if (turn?.status !== "failed" || !turn.turn_id || !turn.error_json || turn.completed_at < Math.floor(since / 1000))
                return [];
            const error = jsonRecord(turn.error_json);
            if (error?.codexErrorInfo !== "usageLimitExceeded" && error?.codex_error_info !== "usage_limit_exceeded")
                return [];
            const objective = goal?.get(thread.id);
            if (objective && objective.status !== "active")
                return [];
            return [{ id: thread.id, turn: turn.turn_id, path: thread.rollout_path, model: thread.model, source: thread.source, cwd: thread.cwd }];
        });
    }
    finally {
        index?.close();
        turns?.close();
        goals?.close();
    }
}
