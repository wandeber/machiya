import { constants } from "node:fs";
import { open, readdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { jsonRecord, localDb, record } from "../activity/local.js";
import { automaticMessage, opaqueMetric, usageAccount } from "./cache-turn.js";
import { projectKey } from "../activity/monitor.js";
import { runsRuntimeRoot } from "../core/paths.js";
function counter(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function sum(...parts) {
    if (parts.some(part => part === undefined))
        return;
    return counter(parts.reduce((total, part) => total + part, 0));
}
function identifier(value) {
    return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,199}$/.test(value) ? value : undefined;
}
// Project token metadata in SQLite. In particular, do not select content, title,
// tool results, credentials, or the whole assistant message object.
function* openCodeRows(db, since, modifiedSince) {
    const hasTable = db.prepare("select 1 from sqlite_master where type='table' and name=?");
    const legacy = hasTable.get("message") && hasTable.get("session");
    const native = hasTable.get("session_message") && hasTable.get("session_v2");
    if (!legacy && !native)
        throw new Error("Unsupported OpenCode database schema");
    for (const version of [2, 1]) {
        if (version === 2 ? !native : !legacy)
            continue;
        const message = version === 2 ? "session_message" : "message";
        const session = version === 2 ? "session_v2" : "session";
        const role = version === 2 ? "m.type" : "json_extract(m.data,'$.role')";
        const mirrored = version === 1 && native ? "and not exists (select 1 from session_message n where n.id=m.id)" : "";
        const sessionColumns = db.pragma(`table_info(${session})`);
        const directory = sessionColumns.some(column => column.name === "directory") ? "s.directory" : "null";
        const recent = modifiedSince > since
            ? `and m.session_id in (select session_id from ${message} where time_updated >= ?)` : "";
        const model = version === 2 ? "$.model.id" : "$.modelID";
        const provider = version === 2 ? "$.model.providerID" : "$.providerID";
        // Both formats preserve the original message time when forking. Copied
        // usage predates the new session even when the fork assigns new row IDs.
        yield* db.prepare(`select m.id, m.session_id, ${role} as role, ${directory} as directory,
      coalesce(json_extract(m.data,'$.time.created'), m.time_created) as created,
      json_extract(m.data,'$.parentID') as parent,
      json_extract(m.data,'$.synthetic') as synthetic,
      json_extract(m.data,'$.summary') as summary,
      json_extract(m.data,'$.client') as client,
      json_extract(m.data,'$.accountId') as account,
      json_extract(m.data,'$.configHash') as config,
      json_extract(m.data,'$.retry') as retry, json_extract(m.data,'${model}') as model,
      json_extract(m.data,'${provider}') as provider,
      coalesce(json_extract(m.data,'$.time.completed'), m.time_updated) as timestamp,
      json_extract(m.data,'$.tokens.input') as input,
      json_extract(m.data,'$.tokens.output') as output,
      json_extract(m.data,'$.tokens.cache.read') as cacheRead,
      json_extract(m.data,'$.tokens.cache.write') as cacheWrite,
      json_extract(m.data,'$.tokens.reasoning') as reasoning
      from ${message} m join ${session} s on s.id=m.session_id
      where ${role} in ('assistant','compaction','user') and m.time_updated>=? and json_valid(m.data)
      and coalesce(json_extract(m.data,'$.time.created'), m.time_created)>=s.time_created
      ${mirrored} ${recent} order by m.session_id, created, m.id`).iterate(...(recent ? [since, modifiedSince] : [since]));
    }
}
function collectOpenCode(since, modifiedSince = since) {
    const source = "OpenCode / OpenChamber";
    const path = process.env.AGENT_CONTROL_OPENCODE_DB ??
        join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "opencode.db");
    const entries = [];
    let omitted = false;
    try {
        const db = localDb(path);
        try {
            const turns = new Map();
            for (const row of openCodeRows(db, since, modifiedSince)) {
                const timestamp = counter(row.timestamp);
                const id = identifier(row.id), sessionId = identifier(row.session_id);
                if (!id || !sessionId || !timestamp || timestamp < since)
                    continue;
                const startedAt = counter(row.created) ?? timestamp;
                if (row.role === "user" || row.role === "compaction" || row.summary || row.retry) {
                    const kind = row.role === "compaction" || row.summary ? "compaction" : row.retry ? "retry" : row.synthetic ? "automatic" : "user";
                    turns.set(sessionId, { key: id, startedAt, kind, config: row.config ? opaqueMetric(row.config) : undefined });
                    if (row.role === "user")
                        continue;
                }
                const turn = turns.get(sessionId);
                const input = counter(row.input), output = counter(row.output), reasoning = counter(row.reasoning);
                const cacheRead = counter(row.cacheRead), cacheWrite = counter(row.cacheWrite);
                if (![input, output, reasoning, cacheRead, cacheWrite].some(value => value && value > 0)) {
                    omitted = true;
                    continue;
                }
                // OpenCode's projection separates cached input and visible output.
                // It can normalize unavailable details to zero and rescale prompt
                // buckets for context accounting. Keep observed usage without pricing it.
                entries.push({
                    id: `opencode:${id}`, sessionId: `openchamber:${sessionId}`, timestamp,
                    harness: row.client === "openchamber" || row.client === "opencode" ? row.client : "opencode-unknown",
                    ...(turn && (!row.parent || row.parent === turn.key || turn.kind !== "user") ? { turn } : {}),
                    ...(typeof row.directory === "string" && isAbsolute(row.directory) ? { projectId: projectKey(row.directory) } : {}),
                    ...(row.account ? { accountKey: usageAccount(identifier(row.provider), row.account) } : {}),
                    model: identifier(row.model), provider: identifier(row.provider),
                    input: sum(input, cacheRead, cacheWrite), output: sum(output, reasoning),
                    cacheRead: cacheRead || undefined, cacheWrite: cacheWrite || undefined, reasoning: reasoning || undefined
                });
            }
        }
        finally {
            db.close();
        }
    }
    catch {
        return { entries, coverage: [{ source, status: entries.length ? "partial" : "unavailable",
                    note: "The supported local OpenCode history could not be fully read." }] };
    }
    return { entries, coverage: [{ source, status: "partial",
                note: "Shared history does not identify the client. OpenCode token projections may reflect context size." +
                    (omitted ? " Rows without confirmed token counts were skipped." : "") }] };
}
async function piSessionDirectory() {
    const home = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
    let directory = process.env.PI_CODING_AGENT_SESSION_DIR;
    if (!directory) {
        try {
            const sessionDir = jsonRecord(await readFile(join(home, "settings.json"), "utf8"))?.sessionDir;
            if (typeof sessionDir === "string")
                directory = sessionDir;
        }
        catch { /* Optional Pi settings. */ }
    }
    if (directory?.startsWith("~/"))
        return join(homedir(), directory.slice(2));
    return directory && isAbsolute(directory) ? directory : join(home, "sessions");
}
async function contents(path) {
    try {
        return await readdir(path, { withFileTypes: true });
    }
    catch (error) {
        if (error.code === "ENOENT")
            return;
        throw error;
    }
}
async function* piFiles(root, listing) {
    for (const entry of listing) {
        const path = join(root, entry.name);
        if (entry.isFile() && entry.name.endsWith(".jsonl"))
            yield path;
        if (!entry.isDirectory())
            continue;
        for (const file of (await contents(path)) ?? []) {
            if (file.isFile() && file.name.endsWith(".jsonl"))
                yield join(path, file.name);
        }
    }
}
async function* piManagedRoots() {
    const root = runsRuntimeRoot();
    const listing = await contents(root);
    if (!listing)
        return;
    const managed = await realpath(root);
    for (const run of listing) {
        if (!run.isDirectory())
            continue;
        const agents = join(managed, run.name, "agents");
        for (const agent of (await contents(agents)) ?? []) {
            if (!agent.isDirectory())
                continue;
            const path = join(agents, agent.name, "pi-rpc", "pi", "sessions");
            const resolved = await realpath(path).catch(error => {
                if (error.code !== "ENOENT")
                    throw error;
            });
            // Follow no symlink within the managed run path.
            if (resolved === path)
                yield path;
        }
    }
}
function time(value) {
    return typeof value === "string" ? counter(Date.parse(value)) : counter(value);
}
function piUsage(row, sessionId, timestamp) {
    const id = identifier(row.id);
    if (!id)
        return;
    const message = row.type === "message" ? record(row.message) : undefined;
    if (row.type === "message" && (message?.role !== "assistant" || message.stopReason === "pending"))
        return;
    if (!message && !["usage", "compaction", "branch_summary"].includes(String(row.type)))
        return;
    const used = record((message ?? row).usage);
    if (!used)
        return;
    const read = counter(used.cacheRead), write = counter(used.cacheWrite), uncached = counter(used.input);
    const output = counter(used.output), reasoning = counter(used.reasoning);
    if (![uncached, output, read, write].some(value => value && value > 0))
        return;
    const input = sum(uncached, read, write);
    const total = sum(input, output);
    const validReasoning = reasoning === undefined || (output !== undefined && reasoning <= output);
    const provider = identifier((message ?? row).provider), model = identifier((message ?? row).model);
    return {
        id: `pi:${sessionId}:${id}`, sessionId: `pi:${sessionId}`, timestamp, harness: "pi", provider, model,
        // Pi counts reasoning inside output and its retention split inside cacheWrite.
        input, output, cacheRead: read, cacheWrite: write,
        reasoning: validReasoning ? reasoning : undefined,
        priceable: !!(provider && model && validReasoning && total !== undefined && counter(used.totalTokens) === total &&
            (used.cacheWrite1h === undefined || used.cacheWrite1h === 0) &&
            (used.imageOutput === undefined || used.imageOutput === 0))
    };
}
async function readPiFile(path, since, modifiedSince, entries) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.mtimeMs < modifiedSince)
            return;
        const lines = createInterface({ input: file.createReadStream({ autoClose: false, encoding: "utf8" }), crlfDelay: Infinity });
        let header;
        let turn;
        for await (const line of lines) {
            const row = jsonRecord(line);
            if (!header) {
                const id = identifier(row?.id);
                if (!id || row?.type !== "session" || row.version !== 3)
                    throw new Error("Unsupported Pi session");
                const forkedAt = typeof row.parentSession === "string" ? time(row.timestamp) : undefined;
                if (typeof row.parentSession === "string" && forkedAt === undefined)
                    throw new Error("Unsupported Pi fork");
                header = { id, forkedAt, projectId: typeof row.cwd === "string" && isAbsolute(row.cwd) ? projectKey(row.cwd) : undefined };
                continue;
            }
            const when = time(row?.timestamp);
            if (!row || when === undefined || when < since || (header.forkedAt !== undefined && when < header.forkedAt))
                continue;
            const message = row.type === "message" ? record(row.message) : undefined;
            const compact = row.type === "compaction" || row.type === "branch_summary";
            const retry = row.type === "retry" || message?.stopReason === "error" || message?.stopReason === "aborted";
            if (message?.role === "user" || compact || retry || row.type === "usage") {
                const automatic = row.type === "usage" || message?.synthetic || automaticMessage(message?.content);
                turn = { key: identifier(row.id) ?? String(when), startedAt: when,
                    kind: compact ? "compaction" : retry ? "retry" : automatic ? "automatic" : "user",
                    ambiguous: header.forkedAt !== undefined || !row.id,
                    config: message?.configHash ? opaqueMetric(message.configHash) : undefined };
            }
            const usage = piUsage(row, header.id, when);
            if (usage)
                entries.set(usage.id, { ...usage, turn, projectId: header.projectId,
                    accountKey: usageAccount(usage.provider, message?.accountId ?? row.accountId) });
        }
    }
    finally {
        await file.close();
    }
}
async function collectPi(since, modifiedSince = since) {
    const source = "Pi";
    const entries = new Map();
    let readable = false, partial = false;
    async function collectRoot(root) {
        try {
            const listing = await contents(root);
            if (!listing)
                return;
            readable = true;
            for await (const path of piFiles(root, listing)) {
                try {
                    await readPiFile(path, since, modifiedSince, entries);
                }
                catch (error) {
                    if (error.code !== "ENOENT")
                        partial = true;
                }
            }
        }
        catch {
            partial = true;
        }
    }
    await collectRoot(await piSessionDirectory());
    try {
        for await (const root of piManagedRoots())
            await collectRoot(root);
    }
    catch {
        partial = true;
    }
    const coverage = readable
        ? { source, status: partial ? "partial" : "available", ...(partial ? { note: "Some Pi session logs could not be read." } : {}) }
        : { source, status: "unavailable", note: "No readable standalone or managed Pi session directory was found." };
    return { entries: [...entries.values()], coverage: [coverage] };
}
export async function collectLocalUsage(since, modifiedSince = since) {
    const openCode = collectOpenCode(since, modifiedSince);
    const pi = await collectPi(since, modifiedSince);
    return { entries: [...openCode.entries, ...pi.entries], coverage: [...openCode.coverage, ...pi.coverage] };
}
