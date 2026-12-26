import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ControllerError } from "./core/errors.js";
import { AGENT_CONTROL_VERSION } from "./core/version.js";
import { readServiceConfig, stateFingerprint } from "./service-config.js";
import { coordinationOperations } from "./core/coordination.js";
import { defaultStatePath } from "./core/paths.js";
/** The installation service owns long-running turns, not this short-lived CLI.
 * Never forward a worker token, borrow a Codex identity or retry a lost POST. */
export async function callCoordination(name, args, signal) {
    if (!coordinationOperations.has(name))
        throw new ControllerError("Unknown coordination operation.", "validation");
    let config;
    try {
        config = readServiceConfig();
    }
    catch {
        throw new ControllerError("Check the installed local Machiya MCP service configuration.", "backend_unavailable");
    }
    const client = new Client({ name: "machiya-cli", version: AGENT_CONTROL_VERSION });
    const transport = new StreamableHTTPClientTransport(new URL(`http://localhost:${config.port}/mcp`), {
        requestInit: { headers: { Authorization: "Bearer " + config.token, "X-Machiya-State": stateFingerprint(defaultStatePath()) }, redirect: "error" }
    });
    try {
        await client.connect(transport);
        const result = await client.callTool({ name, arguments: args }, undefined, { signal, timeout: name === "conversation_wait" ? 310_000 : 60_000 });
        const text = result.content.find(item => item.type === "text")?.text;
        if (!text)
            throw new Error("Missing coordination result.");
        const receipt = JSON.parse(text);
        if (result.isError)
            throw new ControllerError(receipt.error ?? "Machiya rejected this operation.", receipt.reason, receipt.details);
        return receipt;
    }
    catch (error) {
        if (error instanceof ControllerError)
            throw error;
        if (error && typeof error === "object" && "code" in error && error.code === 409) {
            throw new ControllerError("The selected state database does not belong to this Machiya service.", "conflict");
        }
        throw new ControllerError("The local Machiya service could not confirm the response. Check the service and reuse the same request key.", "backend_unavailable");
    }
    finally {
        if (transport.sessionId)
            await transport.terminateSession().catch(() => { });
        await client.close().catch(() => { });
    }
}
