import { readFileSync } from "node:fs";
import { CodexAppServerClient, readThreadThroughClient } from "./codex-thread-adapter.js";
import { ControllerError } from "../core/errors.js";
function clientFor(handle) {
    const file = handle.data.auth_token_file ?? process.env.CODEX_APP_SERVER_AUTH_TOKEN_FILE;
    const token = typeof file === "string" ? readFileSync(file, "utf8").trim() : process.env.CODEX_APP_SERVER_AUTH_TOKEN ?? process.env.CODEX_REMOTE_TOKEN;
    return new CodexAppServerClient(String(handle.data.app_server_url ?? process.env.CODEX_APP_SERVER_URL ?? process.env.CODEX_APP_SERVER ?? "unix://"), token);
}
async function readAttached(client, handle) {
    const threadId = String(handle.data.thread_id);
    const thread = await readThreadThroughClient(client, { thread_id: threadId }, true);
    if (thread.id !== threadId)
        throw new ControllerError("The control endpoint returned a different thread identity.", "backend_unavailable");
    return thread;
}
export async function inspectSessionControl(handle) {
    const client = clientFor(handle);
    try {
        await client.initialize();
        return await readAttached(client, handle);
    }
    finally {
        client.close();
    }
}
/** Operations go to the owning app-server; an archive is never a competing writer. */
export async function controlExistingSession(handle, action, message) {
    if (String(handle.data.app_server_url ?? "").startsWith("stdio"))
        throw new ControllerError("Control requires the session's persistent app-server endpoint; a temporary stdio process cannot own continued work.", "backend_unavailable");
    const client = clientFor(handle);
    try {
        await client.initialize();
        const thread = await readAttached(client, handle);
        // An unloaded record may belong to a live CLI writer invisible to this endpoint.
        // Resume only when persisted terminal evidence was established by the caller.
        if (thread.status.type === "notLoaded") {
            if (!handle.data.safe_to_resume)
                throw new ControllerError("This endpoint does not own the active session. Connect worker_attach to its owning app-server; no second writer was started.", "backend_unavailable");
            if (action === "interrupt")
                return;
            await client.request("thread/resume", { threadId: String(handle.data.thread_id),
                modelProvider: handle.data.model_provider ?? thread.modelProvider,
                model: handle.data.model, cwd: handle.data.cwd });
        }
        const turn = thread.turns?.slice().reverse().find(t => t.status === "inProgress");
        if (thread.status.type === "active" && !turn)
            throw new ControllerError("The owning session is active but has no addressable turn yet; retry after its next event.", "backend_unavailable");
        if (action === "interrupt") {
            if (turn)
                await client.request("turn/interrupt", { threadId: String(handle.data.thread_id), turnId: turn.id });
            return;
        }
        const input = [{ type: "text", text: message, text_elements: [] }];
        if (thread.canAcceptDirectInput === false && thread.status.type !== "notLoaded") {
            throw new ControllerError("The session owner is not accepting direct input.", "backend_unavailable");
        }
        if (turn) {
            // expectedTurnId prevents a completion race from redirecting a message to a new turn.
            await client.request("turn/steer", { threadId: String(handle.data.thread_id), expectedTurnId: turn.id, input });
        }
        else {
            await client.request("turn/start", { threadId: String(handle.data.thread_id), input });
        }
    }
    finally {
        client.close();
    }
}
