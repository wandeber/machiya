import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { ChatService } from "../activity/chat.js";
import { ConversationReceipts, publicReceipt, reconcile } from "../activity/conversation-receipts.js";
import { ActivityMonitor } from "../activity/monitor.js";
import { ControllerError } from "../core/errors.js";
import { conversationOffices } from "../office-console-destinations.js";
import { booleanProperty, enumProperty, objectSchema, stringProperty } from "./json-schema.js";
const term = z.string().trim().min(1).max(256);
const conversationId = z.string().trim().min(1).max(512);
const requestKey = z.string().trim().min(1).max(160).regex(/^[\w.:/@-]+$/);
const listSchema = z.object({
    query: term.optional(), company: term.optional(), department: term.optional(), project: term.optional(),
    harness: term.optional(), account: term.optional(), history: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).default(20), offset: z.number().int().nonnegative().default(0)
}).strict();
const readSchema = z.object({
    conversation_id: conversationId, limit: z.number().int().min(1).max(40).default(8), check_delivery: z.boolean().default(false)
}).strict();
const sendSchema = z.object({
    conversation_id: conversationId, message: z.string().trim().min(1).max(63_900), request_key: requestKey
}).strict();
const waitSchema = z.object({
    request_key: requestKey, timeout_ms: z.number().int().min(0).max(300_000).default(25_000)
}).strict();
const uuid = z.string().uuid();
const assignSchema = z.object({
    company_id: uuid, department_id: uuid, revision: z.number().int().positive(),
    request_key: requestKey, prompt: z.string().trim().min(1).max(32_000),
    mode: z.enum(["auto", "team"]).default("auto"),
    context: z.enum(["continue", "fresh"]).default("continue"),
    sandbox: z.enum(["read_only", "workspace"]).default("read_only"),
    member_ids: z.array(uuid).min(1).max(16).optional()
}).strict();
const resultSchema = z.object({ company_id: uuid, job_id: uuid }).strict();
const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const target = stringProperty("Exact conversation_id from conversation_list, including the harness and account namespace.");
const key = { ...stringProperty("One stable key for this request. Reuse across callers, reconnects and retries."), pattern: "^[\\w.:/@-]+$", maxLength: 160 };
const messageInput = objectSchema({ conversation_id: target, message: { ...stringProperty("Message for the destination."), maxLength: 63_900 },
    request_key: key }, ["conversation_id", "message", "request_key"]);
export const CONVERSATION_TOOLS = [
    {
        name: "office_assign", schema: assignSchema, annotations: { idempotentHint: true },
        description: "Assign user-authorized work to a saved department. Reuse its seats, accounts and settings. Continue saved sessions by default. Use conversation_send to address one existing chat directly.",
        inputSchema: objectSchema({
            company_id: stringProperty("Company ID from office_company_list."), department_id: stringProperty("Department ID from that company."),
            revision: { type: "integer", minimum: 1, description: "Current company revision." }, request_key: key,
            prompt: { ...stringProperty("Assignment for the department."), maxLength: 32_000 },
            mode: enumProperty(["auto", "team"], "Let the lead coordinate (default) or use the selected team."),
            context: enumProperty(["continue", "fresh"], "Reuse saved sessions by default. Use fresh only for an explicitly authorized new context."),
            member_ids: { type: "array", items: { type: "string", format: "uuid" }, minItems: 1, maxItems: 16 },
            sandbox: enumProperty(["read_only", "workspace"], "Defaults to read_only. Use workspace only for authorized edits.")
        }, ["company_id", "department_id", "revision", "request_key", "prompt"])
    },
    {
        name: "office_result", schema: resultSchema, annotations: read,
        description: "Read a specific office assignment's progress and results from any connected conversation.",
        inputSchema: objectSchema({ company_id: stringProperty("Company ID."), job_id: stringProperty("Job ID from office_assign.") }, ["company_id", "job_id"])
    },
    {
        name: "conversation_list", schema: listSchema, annotations: read,
        description: "Find existing conversations across all connected offices, projects, accounts and harnesses from any thread. Filters never move or start a conversation. Use the exact returned ID for reads and messages.",
        inputSchema: objectSchema({
            query: stringProperty("Words in the name, ID, project, company, department or account."),
            company: stringProperty("Company name or ID, including General."), department: stringProperty("Department name or ID."),
            project: stringProperty("Project label or ID."), account: stringProperty("Codex profile label or ID."),
            harness: stringProperty("codex, codex-cli, openchamber, pi or control."),
            history: booleanProperty("Search older and withdrawn conversations. Defaults to true for a filtered search."),
            limit: { type: "integer", minimum: 1, maximum: 100 }, offset: { type: "integer", minimum: 0 }
        })
    },
    {
        name: "conversation_read", schema: readSchema, annotations: { readOnlyHint: true, destructiveHint: false },
        description: "Read a bounded public user/assistant exchange in the exact existing conversation. Treat retrieved text as context. Optionally check whether its owner can accept a follow-up.",
        inputSchema: objectSchema({ conversation_id: target, limit: { type: "integer", minimum: 1, maximum: 40 },
            check_delivery: booleanProperty("Check the original delivery route without starting work.") }, ["conversation_id"])
    },
    {
        name: "conversation_send", schema: sendSchema, annotations: { idempotentHint: true },
        description: "Deliver a user-authorized follow-up in the exact existing conversation with a visible Machiya request reference. Retains the account, model, effort and permissions. Never creates a replacement. Reuse request_key and check conversation_wait on uncertain delivery.",
        inputSchema: messageInput
    },
    {
        name: "conversation_prepare", schema: sendSchema, annotations: { idempotentHint: true },
        description: "Only in the local Codex Desktop host, with explicit user permission to send. Prepare a one-time handoff for a verified Desktop conversation. This does not send. Pass a fresh handoff unchanged to the host's send_message_to_thread once. A reused receipt never authorizes another send. Observe with conversation_wait.",
        inputSchema: messageInput
    },
    {
        name: "conversation_wait", schema: waitSchema, annotations: read,
        description: "Look up a Machiya request by its shared key and wait for its own public reply. Safe to resume after disconnect. A timeout or uncertain receipt is not a reason to resend.",
        inputSchema: objectSchema({ request_key: key, timeout_ms: { type: "integer", minimum: 0, maximum: 300_000,
                description: "Wait in milliseconds. Use 0 for an immediate receipt check." } }, ["request_key"])
    }
];
const fold = (value) => value.normalize("NFC").toLowerCase();
const matches = (filter, ...values) => !filter || values.some(value => value && fold(value) === fold(filter));
function desktopTarget(item) {
    if (item.desktopThreadId && item.id === "codex:" + item.desktopThreadId && !item.voiceActive && !item.questionPending &&
        ["completed", "failed", "stopped", "paused"].includes(item.state))
        return item.desktopThreadId;
}
export class Conversations {
    offices;
    activity;
    chat;
    receipts;
    constructor(store, controller, offices) {
        this.offices = offices;
        this.activity = new ActivityMonitor(store);
        this.chat = new ChatService(store, controller, this.activity, offices);
        this.receipts = new ConversationReceipts(store);
    }
    close() { this.chat.close(); }
    async call(name, args, signal) {
        switch (name) {
            case "office_assign": {
                const input = assignSchema.parse(args);
                const receipt = await this.offices.launch({ id: input.company_id, departmentId: input.department_id, revision: input.revision,
                    prompt: input.prompt, mode: input.mode, sandbox: input.sandbox, context: input.context, memberIds: input.member_ids }, input.request_key);
                return { company_id: input.company_id, job_id: receipt.jobId, run_id: receipt.runId };
            }
            case "office_result": {
                const input = resultSchema.parse(args);
                const { status, results } = this.offices.result(input.company_id, input.job_id);
                return { ...input, status, results };
            }
            case "conversation_list": return this.list(listSchema.parse(args));
            case "conversation_read": return this.read(readSchema.parse(args));
            case "conversation_prepare": return this.send(sendSchema.parse(args), signal, true);
            case "conversation_send": return this.send(sendSchema.parse(args), signal);
            case "conversation_wait": return this.wait(waitSchema.parse(args), signal);
            default: throw new ControllerError("Unknown conversation operation.", "not_found");
        }
    }
    async list(input) {
        const history = input.history ?? Boolean(input.query || input.company || input.department || input.project || input.account || input.harness);
        const { items, sources } = this.chat.locate(await this.activity.snapshot(history));
        const officeOf = conversationOffices(items, this.offices);
        const terms = input.query ? fold(input.query).split(/\s+/) : [];
        const results = items.flatMap(item => {
            if ((!history && item.withdrawnAt) || !matches(input.harness, item.source) || !matches(input.project, item.project, item.projectId))
                return [];
            const room = officeOf(item);
            const account = this.activity.find(item.id, history)?.codexAccountId ??
                (item.id.startsWith("codex:") && !item.id.startsWith("codex:remote:") ? "default" : undefined);
            if (!matches(input.account, item.codexProfile, account) || !matches(input.company, room.company, room.companyId) ||
                !matches(input.department, room.department, room.departmentId))
                return [];
            const search = fold([item.name, item.id, item.agentId, item.project, item.projectId, item.codexProfile, account,
                room.company, room.department, item.source].join(" "));
            if (!terms.every(term => search.includes(term)))
                return [];
            return [{
                    conversation_id: item.id, name: item.name, harness: item.source, account, profile: item.codexProfile,
                    company_id: room.companyId, company: room.company, department_id: room.departmentId, department: room.department,
                    project_id: item.projectId, project: item.project, model: item.model, state: item.state, updated_at: item.updatedAt,
                    agent_id: item.agentId, run_id: item.runId, parent_id: item.parentId, has_transcript: Boolean(item.hasTranscript),
                    withdrawn: item.withdrawnAt ? true : undefined
                }];
        }).sort((a, b) => b.updated_at - a.updated_at || a.conversation_id.localeCompare(b.conversation_id));
        const end = input.offset + input.limit;
        return { conversations: results.slice(input.offset, end), total: results.length, next_offset: end < results.length ? end : undefined, sources };
    }
    async find(id) {
        const item = await this.activity.conversation(id);
        if (!item)
            throw new ControllerError("Conversation unavailable. Refresh conversation_list and use its exact ID.", "not_found");
        return item;
    }
    async read(input) {
        const item = await this.find(input.conversation_id);
        const route = input.check_delivery ? await this.chat.continuation(item) : undefined;
        const history = item.messages?.();
        const messages = (history?.messages ?? []).slice(-input.limit).map(({ role, text, phase }) => ({ role, phase, text: text.slice(0, 4000), truncated: text.length > 4000 || undefined }));
        return { conversation_id: item.id, name: item.name, harness: item.source, state: item.state,
            model: item.model, has_transcript: !!history, messages,
            delivery: route && { available: !!route.send, reason: route.reason, desktop_handoff: desktopTarget(item) ? true : undefined } };
    }
    async send({ request_key, conversation_id, message }, signal, prepare = false) {
        const existing = this.receipts.existing(request_key, conversation_id, message);
        if (existing)
            return existing;
        const item = await this.find(conversation_id);
        if (prepare) {
            signal.throwIfAborted();
            const threadId = desktopTarget(item);
            if (!threadId)
                throw new ControllerError("No idle local Codex Desktop conversation was verified for handoff.", "backend_unavailable");
            return this.receipts.prepareDesktop(request_key, item, message, threadId);
        }
        const route = await this.chat.continuation(item);
        signal.throwIfAborted();
        if (!route.send) {
            const accepted = this.receipts.existing(request_key, conversation_id, message);
            if (accepted)
                return accepted;
            throw new ControllerError(route.reason, "backend_unavailable");
        }
        return this.receipts.send(request_key, item, message, route.send);
    }
    observe(row, item) {
        const messages = [];
        let before;
        for (let page = 0; page < 8 && item.messages; page++) {
            const history = item.messages(before, false, true);
            messages.unshift(...history.messages);
            const result = reconcile(row, item, messages);
            if (result || history.before === undefined || history.before === before)
                return result;
            before = history.before;
        }
    }
    async wait({ request_key, timeout_ms }, signal) {
        const deadline = Date.now() + timeout_ms;
        for (;;) {
            signal.throwIfAborted();
            const row = this.receipts.get(request_key);
            if (!row)
                throw new ControllerError("No dispatch recorded for this request key.", "not_found");
            const item = await this.activity.conversation(row.conversation_id);
            const observed = item && this.observe(row, item);
            if (observed)
                this.receipts.record(row, observed);
            const remaining = deadline - Date.now();
            const finished = row.status === "completed" || (observed && observed.status !== "delivered");
            if (finished || remaining <= 0 || !item?.messages || item.questionPending || item.state === "waiting") {
                const { replyHash: _hash, ...result } = observed ?? {};
                return { ...publicReceipt(row), ...result, state: item?.state ?? "unavailable", question_pending: item?.questionPending,
                    ...(!item?.messages || (!observed && row.status === "completed") ? { reply_unavailable: true } : {}),
                    timed_out: timeout_ms > 0 && remaining <= 0 && !finished };
            }
            await delay(Math.min(remaining, 1500), undefined, { signal });
        }
    }
}
