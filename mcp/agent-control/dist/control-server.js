import { CodexQuotaRecovery } from "./usage/codex-recovery.js";
import { serveQuestionMedia } from "./question-media-response.js";
import { NativeInbox } from "./core/native-inbox.js";
import { consoleQuestionAnswerSchema } from "./tools/questions.js";
import { canvasSetSchema } from "./tools/schemas.js";
import { randomUUID } from "node:crypto";
import { previewFlowCatalog } from "./core/flow-preview.js";
import { createReadStream, existsSync } from "node:fs";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { createController } from "./core/factory.js";
import { AgentDefinitionService } from "./agent-definitions.js";
import { GroupService } from "./groups.js";
import { ControllerError, errorToPayload } from "./core/errors.js";
import { resolveAdminKey } from "./core/identity.js";
import { ActivityMonitor } from "./activity/monitor.js";
import { ActivityPresenceError } from "./activity/presence.js";
import { codexAccountChoices } from "./usage/codex-cli-profiles.js";
import { verifyCodexAccount } from "./adapters/codex-account.js";
import { resolveQuotaAlias, codexQuotaAccountPolicy, disableCodexQuotaPolicy, setCodexQuotaPolicy } from "./usage/codex-quota-policy.js";
import { ChatService } from "./activity/chat.js";
import { compatibleAudio, DictationEngine, localDictationModel } from "./activity/dictation.js";
import { OFFICE_CONSOLE_POLL, OfficeConsoleBroker, officeConsolePollSchema } from "./office-console-broker.js";
import { resolveOfficeDestination } from "./office-console-destinations.js";
import { readUsageAttribution } from "./usage/attribution.js";
import { CacheHistory } from "./usage/cache-history.js";
import { UsageDashboardService } from "./usage/service.js";
import { TeamsRoom, TEAMS_ROOM_ROUTE } from "./rooms/teams-room.js";
import { MicrosoftAccounts, MicrosoftError } from "./rooms/microsoft-accounts.js";
import { MailRoom, MAIL_ROOM_ROUTE, MailRoomError } from "./rooms/mail-room.js";
import { TelegramRoom, TELEGRAM_ROOM_ROUTE, TelegramRoomError } from "./rooms/telegram-room.js";
import { CalendarRoom, CALENDAR_ROOM_ROUTE } from "./rooms/calendar-room.js";
import { createSystemSampler, SYSTEM_STATS_ROUTE } from "./rooms/system-stats.js";
import { PersonalRelay, RELAY_ROUTE } from "./relay/service.js";
import { RelayError } from "./relay/types.js";
export async function startControlServer(options) {
    const { controller, store, credentialStore } = createController(undefined, { interactiveOnly: options.desktop });
    const teams = options.desktop ? new TeamsRoom(credentialStore) : undefined;
    const microsoft = options.desktop ? new MicrosoftAccounts(credentialStore, fetch, Date.now, teams?.accountLinks) : undefined;
    const calendar = microsoft && new CalendarRoom(microsoft, options.localCalendar);
    const mail = microsoft && new MailRoom(microsoft);
    const telegram = options.desktop ? new TelegramRoom({ registration: options.telegramRegistration, state: options.telegramState }) : undefined;
    const sampleSystem = options.desktop ? createSystemSampler() : undefined;
    const relay = teams && microsoft && mail && new PersonalRelay(credentialStore, { teams: teams.graph, ...microsoft.clients }, service => { if (service === "teams")
        teams.invalidate();
    else if (service === "mail")
        mail.invalidate(); }, fetch, undefined, options.notificationPlugins);
    const rooms = [[TEAMS_ROOM_ROUTE, teams], [CALENDAR_ROOM_ROUTE, calendar], [MAIL_ROOM_ROUTE, mail], [TELEGRAM_ROOM_ROUTE, telegram],
        [RELAY_ROUTE, relay]];
    const stopRooms = () => {
        relay?.close();
        teams?.close();
        microsoft?.close();
        mail?.close();
        return telegram?.close();
    };
    const agentDefinitions = new AgentDefinitionService(controller);
    const activity = new ActivityMonitor(store);
    const recovery = options.desktop ? new CodexQuotaRecovery(store, controller) : undefined;
    // A bundled Mac service runs inside its own resources, never a project folder.
    const offices = new GroupService(store, agentDefinitions, options.desktop ? "" : undefined);
    const chat = new ChatService(store, controller, activity, offices);
    const dictation = new DictationEngine();
    const usage = new UsageDashboardService(() => readUsageAttribution(store, agentDefinitions.list().agents), new CacheHistory(store.db));
    const officeConsole = new OfficeConsoleBroker(input => resolveOfficeDestination(input, { offices, activity, chat }), options.desktop, operation => operation.question_id.startsWith("codex:")
        ? operation.op === "select" && new NativeInbox(store).isPending(operation.question_id, operation.item_id)
        : controller.pendingConsoleQuestions().some(item => item.question_id === operation.question_id &&
            (operation.op !== "dictate" || !item.notice && item.questions.some(question => question.id === operation.item_id))), mail && (input => mail.resolveMessage(input)));
    let uiOrigin = options.uiOrigin;
    const permissionTokens = new Map();
    let closing = false;
    const activeRequests = new Set();
    const socketTimers = new Set();
    function isConsoleRequest(request) {
        return ["::1", "127.0.0.1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress ?? "")
            && !!uiOrigin && request.headers.origin === uiOrigin
            && request.headers.host === `localhost:${server.address()?.port}`
            && request.headers["sec-fetch-site"] !== "cross-site";
    }
    const server = createServer((request, response) => {
        const work = handleRequest(request, response).finally(() => activeRequests.delete(work));
        activeRequests.add(work);
    });
    const handleRequest = async (request, response) => {
        if (closing) {
            response.writeHead(503);
            response.end();
            return;
        }
        const roomRoute = request.url?.startsWith("/api/control/rooms/") === true;
        if (roomRoute && !options.desktop) {
            sendJson(response, 404, { error: "Rooms require Agent Control desktop." });
            return;
        }
        const questionRoute = request.url?.startsWith("/api/control/questions/");
        const approvalRoute = request.url?.startsWith("/api/control/permissions/") || request.url?.startsWith("/api/control/canvas/") || questionRoute;
        const officeRoute = request.url?.startsWith("/api/control/office") === true;
        const catalogRoute = officeRoute || request.url?.startsWith("/api/control/agent-definitions") === true;
        const activityRoute = request.url?.startsWith("/api/control/activity") === true;
        const chatRoute = request.url?.startsWith("/api/control/chat/") === true;
        const usageRoute = request.url?.startsWith("/api/control/usage") === true;
        const cacheRoute = request.url?.split("?")[0] === "/api/control/usage/cache";
        const quotaRecoveryRoute = request.url?.startsWith("/api/control/usage/codex-recovery") === true;
        if (options.desktop || approvalRoute || catalogRoute || activityRoute || chatRoute || usageRoute) {
            if (!uiOrigin || !isConsoleRequest(request)) {
                if (options.desktop) {
                    sendJson(response, 403, { error: "Desktop requests require the configured local console origin." });
                    return;
                }
                sendJson(response, 403, { error: chatRoute ? "Chat requires the configured local console origin." : activityRoute ? "Activity requires the configured local console origin." : usageRoute ? "Usage requires the configured local console origin." : catalogRoute ? "Configured agents require the configured local console origin." : "Permission decisions require the configured local console origin." });
                return;
            }
            response.setHeader("Access-Control-Allow-Origin", uiOrigin);
            response.setHeader("Vary", "Origin");
            response.setHeader("Access-Control-Allow-Headers", questionRoute ? "Content-Type, X-Agent-Control-Permission, Range" : "Content-Type, X-Agent-Control-Permission");
            response.setHeader("Access-Control-Allow-Methods", chatRoute || questionRoute || cacheRoute || (quotaRecoveryRoute && recovery) || activityRoute ? "GET, POST, OPTIONS" : usageRoute ? "GET, OPTIONS" : catalogRoute || options.desktop ? "GET, POST, DELETE, OPTIONS" : "POST, OPTIONS");
        }
        else
            setCorsHeaders(response);
        if (request.method === "OPTIONS") {
            response.statusCode = 204;
            response.end();
            return;
        }
        try {
            const url = new URL(request.url ?? "/", `http://${request.headers.host ?? `${options.host}:${options.port}`}`);
            if (url.pathname === "/") {
                sendJson(response, 200, {
                    name: "Agent Control API",
                    status: "ok",
                    endpoints: [
                        "/api/control/health",
                        "/api/control/activity",
                        "/api/control/usage",
                        "/api/control/snapshot",
                        "/api/control/auth/orchestrator-login",
                        "/api/control/runs",
                        "/api/control/agents/:id/messages",
                        "/api/control/agents/:id/log",
                        "/ws/control"
                    ]
                });
                return;
            }
            if (url.pathname === "/api/control/health") {
                sendJson(response, 200, {
                    ok: true,
                    name: "Agent Control API"
                });
                return;
            }
            if (roomRoute && options.desktop) {
                response.setHeader("Cache-Control", "no-store");
                if (sampleSystem && url.pathname === SYSTEM_STATS_ROUTE) {
                    if (request.method !== "GET")
                        sendJson(response, 405, { error: "System metrics are read-only." });
                    else
                        sendJson(response, 200, await sampleSystem());
                    return;
                }
                const match = rooms.find(([base]) => url.pathname === base || url.pathname.startsWith(base + "/"));
                if (!match?.[1]) {
                    sendJson(response, 404, { error: "Unknown desktop room." });
                    return;
                }
                const [base, room] = match;
                const abort = new AbortController();
                response.once("close", () => abort.abort());
                const result = await room.route(request.method, url.pathname.slice(base.length), () => readJson(request, room === calendar ? 65536 : 4096), url.searchParams, abort.signal);
                if (room !== relay && request.method === "DELETE" && url.pathname.startsWith(base + "/connections/"))
                    relay?.accountChanged();
                if (!abort.signal.aborted) {
                    if ("bytes" in result) {
                        let { bytes, mimeType } = result;
                        if (url.searchParams.get("format") === "wav") {
                            try {
                                bytes = await compatibleAudio(bytes, mimeType, abort.signal);
                            }
                            catch {
                                if (!abort.signal.aborted)
                                    sendJson(response, 422, { error: "Could not convert this audio. Compatible playback requires FFmpeg 6.1+ and audio of five minutes or less." });
                                return;
                            }
                            mimeType = "audio/wav";
                        }
                        if (abort.signal.aborted)
                            return;
                        response.setHeader("content-type", mimeType);
                        response.setHeader("content-length", bytes.length);
                        response.setHeader("x-content-type-options", "nosniff");
                        response.end(bytes);
                    }
                    else
                        sendJson(response, 200, result);
                }
                return;
            }
            if (usageRoute) {
                response.setHeader("Cache-Control", "no-store");
                if (cacheRoute && (request.method === "GET" || request.method === "POST")) {
                    const change = request.method === "POST" ? await readJson(request, 8192) : undefined;
                    sendJson(response, 200, usage.cache(url.searchParams, change));
                }
                else if (url.pathname === "/api/control/usage/codex-recovery" && request.method === "GET") {
                    const accounts = recovery && process.platform !== "win32" ? await codexAccountChoices() : [];
                    sendJson(response, 200, await Promise.all(accounts.map(async (account) => {
                        await resolveQuotaAlias(store.db, account.id);
                        return { ...account, ...codexQuotaAccountPolicy(store.db, account.id) };
                    })));
                }
                else if (quotaRecoveryRoute && recovery && process.platform !== "win32" && request.method === "POST") {
                    if (url.pathname === "/api/control/usage/codex-recovery/check") {
                        await recovery.check();
                        sendJson(response, 200, { checked: true });
                    }
                    else if (url.pathname === "/api/control/usage/codex-recovery") {
                        const { accountId, enabled, allowCredits, external = false } = await readJson(request, 2048);
                        if (typeof accountId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,47}$/.test(accountId) ||
                            typeof enabled !== "boolean" || typeof allowCredits !== "boolean" || typeof external !== "boolean") {
                            throw new ControllerError("Choose a Codex account and its quota recovery preferences.", "validation");
                        }
                        if (enabled)
                            setCodexQuotaPolicy(store.db, await verifyCodexAccount(accountId), true, allowCredits, external);
                        else {
                            await resolveQuotaAlias(store.db, accountId);
                            disableCodexQuotaPolicy(store.db, accountId);
                        }
                        sendJson(response, 200, codexQuotaAccountPolicy(store.db, accountId));
                    }
                    else
                        sendJson(response, 404, { error: "Unknown quota recovery operation." });
                }
                else if (request.method !== "GET")
                    sendJson(response, 405, { error: "Usage is read-only." });
                else if (url.pathname === "/api/control/usage")
                    sendJson(response, 200, await usage.read(url.searchParams));
                else if (url.pathname === "/api/control/usage/limits")
                    sendJson(response, 200, await usage.limits(url.searchParams));
                else
                    sendJson(response, 404, { error: "Unknown usage operation." });
                return;
            }
            if (chatRoute) {
                response.setHeader("Cache-Control", "no-store");
                if (request.method === "GET" && url.pathname === "/api/control/chat/codex-accounts") {
                    sendJson(response, 200, await codexAccountChoices());
                }
                else if (request.method === "GET" && url.pathname === "/api/control/chat/projects") {
                    sendJson(response, 200, await chat.projects());
                }
                else if (request.method === "GET" && url.pathname === "/api/control/chat/options") {
                    sendJson(response, 200, await chat.options(url.searchParams));
                }
                else if (request.method === "POST" && url.pathname === "/api/control/chat/send") {
                    sendJson(response, 202, await chat.send(await readJson(request, 300_000)));
                }
                else if (request.method === "GET" && url.pathname === "/api/control/chat/transcribe") {
                    sendJson(response, 200, { localModel: localDictationModel() });
                }
                else if (request.method === "POST" && url.pathname === "/api/control/chat/transcribe") {
                    const abort = new AbortController();
                    response.once("close", () => { if (!response.writableFinished)
                        abort.abort(); });
                    const audio = await readBody(request, 16 * 1024 * 1024);
                    const mode = url.searchParams.get("mode") ?? "local";
                    if (mode !== "local" && mode !== "external")
                        throw new ControllerError("Invalid dictation mode.", "validation");
                    const text = await dictation.transcribe(audio, request.headers["content-type"] ?? "", {
                        mode, endpoint: url.searchParams.get("endpoint") ?? undefined, model: url.searchParams.get("model") ?? undefined
                    }, abort.signal);
                    sendJson(response, 200, { text });
                }
                else
                    sendJson(response, 404, { error: "Unknown chat operation." });
                return;
            }
            if (activityRoute) {
                if (url.pathname === "/api/control/activity/presence") {
                    if (request.method !== "POST")
                        sendJson(response, 405, { error: "Unsupported method." });
                    else {
                        const input = await readJson(request, 4_096);
                        const conversationId = typeof input.conversation_id === "string" ? input.conversation_id.trim() : "";
                        if (input.action !== "dismiss" || !conversationId || conversationId.length > 512) {
                            sendJson(response, 400, { error: "Invalid office presence request." });
                        }
                        else {
                            try {
                                sendJson(response, 200, await activity.withdraw(conversationId));
                            }
                            catch (error) {
                                if (error instanceof ActivityPresenceError)
                                    sendJson(response, error.code === "not_found" ? 404 : 409, { error: error.message, code: error.code });
                                else
                                    throw error;
                            }
                        }
                    }
                }
                else if (request.method !== "GET")
                    sendJson(response, 405, { error: "Read-only endpoint." });
                else if (url.pathname === "/api/control/activity")
                    sendJson(response, 200, chat.locate(await activity.snapshot(url.searchParams.get("history") === "all")));
                else if (url.pathname === "/api/control/activity/messages") {
                    const before = numberParam(url.searchParams.get("before"), 0);
                    sendJson(response, 200, activity.messages(url.searchParams.get("id") ?? "", Number.isSafeInteger(before) && before > 0 ? before : undefined, url.searchParams.get("tools") === "1"));
                }
                else
                    sendJson(response, 404, { error: "Not found." });
                return;
            }
            if (officeRoute) {
                if (url.pathname === OFFICE_CONSOLE_POLL) {
                    if (request.method !== "POST")
                        sendJson(response, 405, { error: "Unsupported method." });
                    else {
                        const input = officeConsolePollSchema.safeParse(await readJson(request, 16_384));
                        if (input.success)
                            sendJson(response, 200, officeConsole.poll(input.data));
                        else
                            sendJson(response, 400, { error: "Invalid Office console poll." });
                    }
                    return;
                }
                const path = url.pathname.slice("/api/control/office".length);
                const id = url.searchParams.get("id") ?? "";
                if (request.method === "GET") {
                    if (!path)
                        sendJson(response, 200, offices.list());
                    else if (path === "/state")
                        sendJson(response, 200, offices.state(id));
                    else if (path === "/result")
                        sendJson(response, 200, offices.result(id, url.searchParams.get("jobId") ?? ""));
                    else if (path === "/posts")
                        sendJson(response, 200, offices.channels.list(id, url.searchParams.get("departmentId") ?? undefined, url.searchParams.get("definitionId") ?? undefined));
                    else if (path === "/history") {
                        const params = url.searchParams;
                        sendJson(response, 200, offices.channels.history(id, params.get("from") ?? "", params.get("to") ?? "", params.has("before") ? Number(params.get("before")) : undefined, params.get("definitionId") ?? undefined, params.get("recipientId") ?? undefined));
                    }
                    else if (path === "/appearances")
                        sendJson(response, 200, offices.appearances());
                    else if (path === "/sprite")
                        sendJson(response, 200, offices.sprite(url.searchParams.get("hash") ?? ""));
                    else
                        sendJson(response, 404, { error: "Not found." });
                }
                else if (request.method === "POST") {
                    const body = await readJson(request, 3_100_000);
                    if (path === "/save")
                        sendJson(response, 200, offices.save(body));
                    else if (path === "/launch")
                        sendJson(response, 202, await offices.launch(body));
                    else if (path === "/stop")
                        sendJson(response, 200, await offices.stop(body));
                    else if (path === "/post")
                        sendJson(response, 200, offices.post(body));
                    else if (path === "/appearance")
                        sendJson(response, 200, offices.setAppearance(body));
                    else
                        sendJson(response, 404, { error: "Not found." });
                }
                else
                    sendJson(response, 405, { error: "Unsupported method." });
                return;
            }
            if (catalogRoute) {
                await handleAgentDefinitionApi(agentDefinitions, controller, request, response, url);
                return;
            }
            if (questionRoute && request.method === "GET") {
                response.setHeader("Cache-Control", "private, no-store");
                const media = url.pathname.match(/^\/api\/control\/questions\/([^/]+)\/media\/([^/]+)$/);
                if (media)
                    serveQuestionMedia(store, request, response, media[1], media[2]);
                else if (url.pathname === "/api/control/questions/inbox") {
                    const native = await activity.nativeQuestions(undefined, 2500);
                    sendJson(response, 200, { questions: controller.pendingConsoleQuestions(), native });
                }
                else if (url.pathname === "/api/control/questions/native") {
                    sendJson(response, 200, { questions: await activity.nativeQuestions(url.searchParams.get("activity_id") ?? undefined) });
                }
                else if (url.pathname === "/api/control/questions/list") {
                    sendJson(response, 200, { questions: controller.listConsoleQuestions(url.searchParams.get("agent_id") ?? "") });
                }
                else
                    sendJson(response, 404, { error: "Question not found." });
                return;
            }
            if (approvalRoute && request.method === "POST") {
                const body = await readJson(request);
                if (url.pathname === "/api/control/canvas/positions") {
                    const input = canvasSetSchema.parse(body);
                    sendJson(response, 200, { canvas_positions: controller.setCanvasPositions(input.run_id, input.expected_revision, input.positions) });
                    return;
                }
                if (url.pathname === "/api/control/questions/access" || url.pathname === "/api/control/questions/answer") {
                    const input = consoleQuestionAnswerSchema.parse(body);
                    const question = controller.listConsoleQuestions(input.agent_id).find(item => item.question_id === input.question_id);
                    if (!question) {
                        sendJson(response, 404, { error: "Question not found for this agent." });
                        return;
                    }
                    const requestKey = `question:${input.question_id}`;
                    if (url.pathname.endsWith("/access")) {
                        for (const [key, value] of permissionTokens)
                            if (value.expires < Date.now())
                                permissionTokens.delete(key);
                        const token = randomUUID();
                        permissionTokens.set(token, { agent: input.agent_id, request: requestKey, expires: Date.now() + 60_000 });
                        response.setHeader("Cache-Control", "no-store");
                        sendJson(response, 200, { token });
                        return;
                    }
                    const token = String(request.headers["x-agent-control-permission"] ?? ""), grant = permissionTokens.get(token);
                    if (!grant || grant.expires < Date.now() || grant.agent !== input.agent_id || grant.request !== requestKey) {
                        sendJson(response, 403, { error: "Missing or expired question-scoped console capability." });
                        return;
                    }
                    const answered = controller.answerConsoleQuestion(input.agent_id, input.question_id, input.answers);
                    permissionTokens.delete(token);
                    sendJson(response, 200, { question: answered });
                    return;
                }
                const agentId = String(body.agent_id), requestId = String(body.request_id);
                if (url.pathname === "/api/control/permissions/access-policy-token") {
                    const access = controller.getAgentAccess(agentId);
                    if (access.state === "unsupported") {
                        sendJson(response, 409, { error: "This backend does not support access changes." });
                        return;
                    }
                    for (const [key, value] of permissionTokens)
                        if (value.expires < Date.now())
                            permissionTokens.delete(key);
                    const token = randomUUID();
                    permissionTokens.set(token, { agent: agentId, request: `access:${body.revision}`, expires: Date.now() + 60_000 });
                    response.setHeader("Cache-Control", "no-store");
                    sendJson(response, 200, { token });
                    return;
                }
                if (url.pathname === "/api/control/permissions/access-policy") {
                    const token = String(request.headers["x-agent-control-permission"] ?? ""), grant = permissionTokens.get(token);
                    if (!grant || grant.expires < Date.now() || grant.agent !== agentId || grant.request !== `access:${body.revision}`) {
                        sendJson(response, 403, { error: "Missing or expired agent-scoped console capability." });
                        return;
                    }
                    const access = controller.requestAgentAccess(agentId, body.policy, Number(body.revision));
                    permissionTokens.delete(token);
                    sendJson(response, 200, { access });
                    return;
                }
                if (url.pathname === "/api/control/permissions/access") {
                    const agent = controller.getAgent(agentId);
                    const permission = controller.getDashboardSnapshot(agent.run_id).permission_requests?.find(item => item.request_id === requestId && item.agent_id === agentId);
                    if (!permission) {
                        sendJson(response, 404, { error: "Permission request not found." });
                        return;
                    }
                    for (const [key, value] of permissionTokens)
                        if (value.expires < Date.now())
                            permissionTokens.delete(key);
                    const token = randomUUID();
                    permissionTokens.set(token, { agent: agentId, request: requestId, expires: Date.now() + 60_000 });
                    response.setHeader("Cache-Control", "no-store");
                    sendJson(response, 200, { token });
                    return;
                }
                if (url.pathname === "/api/control/permissions/decide") {
                    const token = String(request.headers["x-agent-control-permission"] ?? "");
                    const grant = permissionTokens.get(token);
                    if (!grant || grant.expires < Date.now() || grant.agent !== agentId || grant.request !== requestId) {
                        sendJson(response, 403, { error: "Missing or expired request-scoped console capability." });
                        return;
                    }
                    const permission = controller.decidePermission(agentId, requestId, body.decision);
                    permissionTokens.delete(token);
                    sendJson(response, 200, { permission });
                    return;
                }
            }
            if (url.pathname.startsWith("/api/control")) {
                await handleApi(controller, request, response, url);
                return;
            }
            sendJson(response, 404, { error: "Not found." });
        }
        catch (error) {
            if (roomRoute) {
                if (error instanceof MicrosoftError || error instanceof MailRoomError || error instanceof TelegramRoomError || error instanceof RelayError)
                    sendJson(response, error.status, { error: error.message });
                else if (error instanceof SyntaxError)
                    sendJson(response, 400, { error: "Invalid room request." });
                else
                    sendJson(response, 503, { error: "The room is temporarily unavailable." });
                return;
            }
            if (activityRoute) {
                sendJson(response, error instanceof SyntaxError ? 400 : 503, { error: error instanceof SyntaxError ? "Invalid request." : "Activity is temporarily unavailable." });
                return;
            }
            if (usageRoute) {
                if (error instanceof ControllerError && error.reason === "validation")
                    sendJson(response, 400, { error: error.message });
                else
                    sendJson(response, 503, { error: "Usage is temporarily unavailable." });
                return;
            }
            const payload = errorToPayload(error);
            if (chatRoute) {
                if (!response.destroyed)
                    sendJson(response, payload.reason === "validation" ? 400 : 409, { error: error instanceof SyntaxError ? "Invalid request." : payload.error });
                return;
            }
            sendJson(response, catalogRoute ? agentDefinitionErrorStatus(payload.reason) : approvalRoute ? 409 : 500, catalogRoute ? payload : { error: error instanceof Error ? error.message : String(error) });
        }
    };
    const wss = new WebSocketServer({ noServer: true });
    server.on("upgrade", (request, socket, head) => {
        const url = new URL(request.url ?? "/", `http://${request.headers.host ?? `${options.host}:${options.port}`}`);
        if (url.pathname !== "/ws/control" || (options.desktop && !isConsoleRequest(request))) {
            socket.destroy();
            return;
        }
        wss.handleUpgrade(request, socket, head, (client) => {
            wss.emit("connection", client, request);
        });
    });
    wss.on("connection", (client) => {
        const state = {
            runId: null,
            runIds: [],
            agentId: null,
            seenEventIds: new Set(controller.listEvents({ limit: 100 }).map((event) => event.event_id)),
            lastLogBytes: 0,
            lastMessageSignature: ""
        };
        sendSocket(client, {
            type: "snapshot",
            snapshot: controller.getDashboardSnapshot()
        });
        client.on("message", (raw) => {
            try {
                const message = JSON.parse(String(raw));
                if (message.type === "select") {
                    state.runIds = [...new Set(message.run_ids ?? (message.run_id ? [message.run_id] : []))];
                    if (!state.runIds.every(id => typeof id === "string" && id.length > 0))
                        throw new Error("Invalid run selection.");
                    state.runId = state.runIds[0] ?? null;
                    state.agentId = message.agent_id ?? null;
                    state.lastLogBytes = 0;
                    state.lastMessageSignature = "";
                    sendSelectedSnapshots(controller, client, state);
                }
            }
            catch {
                sendSocket(client, { type: "error", error: "Invalid websocket message." });
            }
        });
        let ticking = false;
        const timer = setInterval(() => {
            if (ticking)
                return;
            ticking = true;
            controller.runBackground(async () => {
                try {
                    await tickSocket(controller, client, state, !options.desktop);
                }
                finally {
                    ticking = false;
                }
            });
        }, 1000);
        timer.unref();
        socketTimers.add(timer);
        client.once("close", () => { clearInterval(timer); socketTimers.delete(timer); });
    });
    let cleanupTask;
    const cleanup = () => cleanupTask ??= (async () => {
        closing = true;
        for (const timer of socketTimers)
            clearInterval(timer);
        for (const client of wss.clients)
            client.terminate();
        wss.close();
        officeConsole.close();
        await usage.close();
        await recovery?.close();
        await stopRooms();
        dictation.close();
        chat.close();
        await Promise.allSettled([...activeRequests]);
        await offices.close();
        await controller.dispose();
        store.close();
    })();
    server.once("close", () => { void cleanup(); });
    await new Promise((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(options.port, options.host, resolveListen);
    }).catch(async (error) => { await cleanup(); throw error; });
    if (["::1", "127.0.0.1", "::ffff:127.0.0.1"].includes(server.address().address)) {
        await officeConsole.start();
        relay?.start();
        recovery?.start();
    }
    let closeTask;
    return {
        server,
        setUiOrigin: origin => { const value = new URL(origin); if (value.protocol !== "http:" || value.hostname !== "localhost")
            throw new Error("The console must use a localhost origin."); uiOrigin = value.origin; },
        close: () => closeTask ??= (async () => {
            // Stop accepting work first; upgraded sockets otherwise keep close pending.
            closing = true;
            void recovery?.close();
            void stopRooms();
            dictation.close();
            for (const client of wss.clients)
                client.terminate();
            await new Promise((resolveClose, rejectClose) => {
                server.close((error) => error ? rejectClose(error) : resolveClose());
            });
            await cleanup();
        })()
    };
}
function sendSelectedSnapshots(controller, client, state) {
    const snapshots = state.runIds.length
        ? state.runIds.map(id => controller.getDashboardSnapshot(id))
        : [controller.getDashboardSnapshot()];
    sendSocket(client, { type: "snapshot", snapshot: snapshots[0], snapshots });
    return snapshots;
}
async function tickSocket(controller, client, state, pollAgents) {
    if (client.readyState !== client.OPEN) {
        return;
    }
    // The desktop companion streams the same stored snapshots. Passive windows
    // must not initiate adapter recovery, heartbeat checks or event delivery.
    const runIds = state.runIds;
    if (pollAgents) {
        if (runIds.length) {
            for (const runId of runIds)
                await controller.pollActiveAgents(runId);
        }
        else
            await controller.pollActiveAgents();
    }
    if (runIds !== state.runIds || client.readyState !== client.OPEN)
        return;
    const snapshots = sendSelectedSnapshots(controller, client, state);
    if (state.agentId && !snapshots.some(snapshot => snapshot.agents.some((agent) => agent.agent_id === state.agentId))) {
        state.agentId = null;
        state.lastLogBytes = 0;
        state.lastMessageSignature = "";
    }
    const events = snapshots.flatMap(snapshot => snapshot.latest_events)
        .reverse()
        .filter((event) => !state.seenEventIds.has(event.event_id));
    for (const event of events) {
        state.seenEventIds.add(event.event_id);
        sendSocket(client, { type: "event", event });
    }
    if (state.agentId) {
        try {
            const messages = await controller.listAgentMessages(state.agentId, { limit: 96 });
            const messageSignature = JSON.stringify(messages.map((message) => {
                const item = message && typeof message === "object" ? message : {};
                return [item.id, item.role, item.created_at, typeof item.text === "string" ? item.text.length : 0, item.metadata];
            }));
            if (messageSignature !== state.lastMessageSignature) {
                state.lastMessageSignature = messageSignature;
                sendSocket(client, { type: "agent_messages", agent_id: state.agentId, messages });
            }
            const log = controller.readAgentLogTail(state.agentId, 8000);
            if (log.exists && log.bytes !== state.lastLogBytes) {
                state.lastLogBytes = log.bytes;
                sendSocket(client, { type: "agent_log", log });
            }
        }
        catch (error) {
            state.agentId = null;
            state.lastLogBytes = 0;
            state.lastMessageSignature = "";
            sendSocket(client, { type: "error", error: error instanceof Error ? error.message : String(error) });
        }
    }
}
async function handleAgentDefinitionApi(service, controller, request, response, url) {
    const base = "/api/control/agent-definitions";
    if (request.method === "GET" && url.pathname === base) {
        sendJson(response, 200, service.list());
        return;
    }
    if (request.method === "GET" && url.pathname === `${base}/inventory`) {
        sendJson(response, 200, await service.inventory({
            repo_dir: url.searchParams.get("repo_dir") ?? undefined,
            refresh: url.searchParams.get("refresh") === "true"
        }, true));
        return;
    }
    if (request.method === "POST" && url.pathname === `${base}/configure`) {
        const body = await readJson(request);
        sendJson(response, 200, service.configure(body, {
            trustedCatalogCapability: true
        }));
        return;
    }
    if (request.method === "POST" && url.pathname === `${base}/launch`) {
        const body = await readJson(request);
        sendJson(response, 201, await service.launch(body, {
            controller,
            output: () => { },
            authOptions: () => ({
                agentToken: optionalStringField(body, "agent_token") ?? undefined,
                adminKey: optionalStringField(body, "admin_key") ?? resolveAdminKey()
            })
        }));
        return;
    }
    const definition = url.pathname.match(/^\/api\/control\/agent-definitions\/([^/]+)$/);
    if (request.method === "GET" && definition) {
        sendJson(response, 200, service.get({ definition_id: decodeURIComponent(definition[1]) }));
        return;
    }
    if (request.method === "DELETE" && definition) {
        const body = await readJson(request);
        sendJson(response, 200, service.delete({
            definition_id: decodeURIComponent(definition[1]),
            expected_revision: stringField(body, "expected_revision")
        }, { trustedCatalogCapability: true }));
        return;
    }
    sendJson(response, 404, { error: "Not found.", reason: "not_found", details: {} });
}
function agentDefinitionErrorStatus(reason) {
    switch (reason) {
        case "validation": return 400;
        case "auth_required": return 401;
        case "not_found": return 404;
        case "conflict": return 409;
        case "capability_unavailable":
        case "unsupported_runtime": return 503;
        default: return 500;
    }
}
async function handleApi(controller, request, response, url) {
    if (request.method === "GET" && url.pathname === "/api/control/flows") {
        // Prompt text is a local file read. Cross-site pages must not use the
        // dashboard's legacy permissive CORS policy to read project sources.
        const origin = request.headers.origin;
        if (request.headers["sec-fetch-site"] === "cross-site" || (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin))) {
            sendJson(response, 403, { error: "Flow source previews are available to the local console only." });
            return;
        }
        sendJson(response, 200, previewFlowCatalog(url.searchParams.get("repo_dir"), url.searchParams.get("flow_id")));
        return;
    }
    if (request.method === "GET" && url.pathname === "/api/control/snapshots") {
        const ids = [...new Set(url.searchParams.getAll("run_id").filter(Boolean))];
        sendJson(response, 200, ids.length ? ids.map(id => controller.getDashboardSnapshot(id)) : [controller.getDashboardSnapshot()]);
        return;
    }
    if (request.method === "GET" && url.pathname === "/api/control/snapshot") {
        sendJson(response, 200, controller.getDashboardSnapshot(url.searchParams.get("run_id")));
        return;
    }
    if (request.method === "POST" && url.pathname === "/api/control/auth/orchestrator-login") {
        const body = await readJson(request);
        sendJson(response, 201, controller.orchestratorLogin({
            adminKey: stringField(body, "admin_key"),
            title: stringField(body, "title"),
            runTitle: optionalStringField(body, "run_title"),
            repoDir: optionalStringField(body, "repo_dir"),
            runId: optionalStringField(body, "run_id"),
            backend: optionalStringField(body, "backend"),
            objective: optionalStringField(body, "objective"),
            model: optionalStringField(body, "model"),
            backendHandle: optionalObjectField(body, "backend_handle")
        }));
        return;
    }
    if (request.method === "POST" && url.pathname === "/api/control/runs") {
        const body = await readJson(request);
        if (!optionalStringField(body, "admin_key") && !optionalStringField(body, "agent_token")) {
            throw new Error("run create requires admin_key or agent_token.");
        }
        sendJson(response, 201, controller.createRun({
            title: stringField(body, "title"),
            repoDir: optionalStringField(body, "repo_dir"),
            adminKey: optionalStringField(body, "admin_key"),
            agentToken: optionalStringField(body, "agent_token")
        }));
        return;
    }
    const agentMessages = url.pathname.match(/^\/api\/control\/agents\/([^/]+)\/messages$/);
    if (request.method === "GET" && agentMessages) {
        const limit = numberParam(url.searchParams.get("limit"), 5);
        sendJson(response, 200, await controller.listAgentMessages(agentMessages[1], { limit }));
        return;
    }
    const agentLog = url.pathname.match(/^\/api\/control\/agents\/([^/]+)\/log$/);
    if (request.method === "GET" && agentLog) {
        const maxChars = numberParam(url.searchParams.get("max_chars"), 8000);
        sendJson(response, 200, controller.readAgentLogTail(agentLog[1], maxChars));
        return;
    }
    const artifactFile = url.pathname.match(/^\/api\/control\/artifacts\/([^/]+)\/file$/);
    if (request.method === "GET" && artifactFile) {
        const artifactId = decodeURIComponent(artifactFile[1]);
        const artifact = controller.listArtifacts().find((entry) => entry.artifact_id === artifactId);
        if (!artifact || !existsSync(artifact.path)) {
            sendJson(response, 404, { error: "Artifact file not found." });
            return;
        }
        const contentType = imageContentType(artifact.path);
        if (!contentType) {
            sendJson(response, 415, { error: "Artifact is not a supported image." });
            return;
        }
        response.statusCode = 200;
        response.setHeader("content-type", contentType);
        createReadStream(artifact.path).pipe(response);
        return;
    }
    if (request.method === "POST" && url.pathname === "/api/control/links") {
        const body = await readJson(request);
        const caller = optionalStringField(body, "agent_token")
            ? controller.requireAgentToken(optionalStringField(body, "agent_token"))
            : null;
        sendJson(response, 201, controller.createAgentLink({
            runId: optionalStringField(body, "run_id") ?? caller?.run_id ?? missingStringField("run_id"),
            sourceAgentId: stringField(body, "source_agent_id"),
            targetAgentId: stringField(body, "target_agent_id"),
            type: stringField(body, "type"),
            label: optionalStringField(body, "label")
        }));
        return;
    }
    const linkDelete = url.pathname.match(/^\/api\/control\/links\/([^/]+)$/);
    if (request.method === "DELETE" && linkDelete) {
        sendJson(response, 200, controller.deleteAgentLink(linkDelete[1]));
        return;
    }
    if (request.method === "POST" && url.pathname === "/api/control/usage") {
        const body = await readJson(request);
        sendJson(response, 201, controller.createUsageSnapshot({
            runId: stringField(body, "run_id"),
            agentId: stringField(body, "agent_id"),
            inputTokens: optionalNumberField(body, "input_tokens"),
            outputTokens: optionalNumberField(body, "output_tokens"),
            totalTokens: optionalNumberField(body, "total_tokens"),
            contextUsed: optionalNumberField(body, "context_used"),
            contextLimit: optionalNumberField(body, "context_limit"),
            source: optionalStringField(body, "source"),
            model: optionalStringField(body, "model")
        }));
        return;
    }
    sendJson(response, 404, { error: "Not found." });
}
function sendJson(response, status, value) {
    response.statusCode = status;
    response.setHeader("content-type", "application/json; charset=utf-8");
    response.setHeader("cache-control", "no-store");
    response.end(JSON.stringify(value));
}
function setCorsHeaders(response) {
    response.setHeader("access-control-allow-origin", "*");
    response.setHeader("access-control-allow-methods", "GET,POST,DELETE,OPTIONS");
    response.setHeader("access-control-allow-headers", "content-type");
}
function sendSocket(client, payload) {
    if (client.readyState === client.OPEN) {
        client.send(JSON.stringify(payload));
    }
}
async function readBody(request, maxBytes) {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > maxBytes)
            throw new ControllerError("Request too large.", "validation");
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}
async function readJson(request, maxBytes = Infinity) {
    const body = await readBody(request, maxBytes);
    if (!body.length)
        return {};
    const parsed = JSON.parse(body.toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed
        : {};
}
function stringField(body, key) {
    const value = body[key];
    if (typeof value !== "string" || value.length === 0) {
        throw new Error(`Missing string field: ${key}`);
    }
    return value;
}
function optionalStringField(body, key) {
    const value = body[key];
    return typeof value === "string" && value.length > 0 ? value : null;
}
function optionalObjectField(body, key) {
    const value = body[key];
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function missingStringField(key) {
    throw new Error(`Missing string field: ${key}`);
}
function optionalNumberField(body, key) {
    const value = body[key];
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function numberParam(value, fallback) {
    const parsed = value ? Number.parseInt(value, 10) : fallback;
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}
function imageContentType(path) {
    const lower = path.toLowerCase();
    if (lower.endsWith(".png")) {
        return "image/png";
    }
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
        return "image/jpeg";
    }
    if (lower.endsWith(".gif")) {
        return "image/gif";
    }
    if (lower.endsWith(".webp")) {
        return "image/webp";
    }
    if (lower.endsWith(".svg")) {
        return "image/svg+xml";
    }
    return null;
}
