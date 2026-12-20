import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { codexActivityHomes } from "../activity/codex.js";
import { automaticMessage, usageAccount } from "./cache-turn.js";
import { isAbsolute, join } from "node:path";
import * as zlib from "node:zlib";
import { jsonRecord, record } from "../activity/local.js";
import { projectKey } from "../activity/monitor.js";
const source = "Codex rollouts";
const maxFileBytes = 6 * 1024 * 1024;
const maxDecodedBytes = 24 * 1024 * 1024;
const maxScanBytes = 512 * 1024 * 1024;
const maxRecordBytes = 256 * 1024;
const maxDirectoryEntries = 20_000;
const maxFiles = 600;
const maxSamples = 100_000;
const maxScanMs = 7_000;
const rolloutName = /^rollout-.+\.jsonl(?:\.zst)?$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const metadataRow = /^\s*\{\s*"timestamp"\s*:\s*"[^"\n]+"\s*,\s*(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"(session_meta|turn_context|token_usage_record|compacted|event_msg)"\s*,\s*"payload"\s*:\s*\{/;
const meteringEvent = /^\s*"type"\s*:\s*"(token_count|task_started|turn_started|task_complete|turn_complete|turn_aborted|user_message|item_completed|context_compacted|retry|stream_error|error)"/;
const fields = {
    input: "input_tokens", output: "output_tokens", cacheRead: "cached_input_tokens",
    cacheWrite: "cache_write_input_tokens", reasoning: "reasoning_output_tokens", total: "total_tokens",
};
const tokenKeys = ["input", "output", "cacheRead", "cacheWrite", "reasoning"];
const keys = Object.keys(fields);
const mainKeys = ["input", "output", "total"];
const string = (val) => typeof val === "string" ? val : undefined;
const slug = (val) => typeof val === "string" && /^[a-z\d][a-z\d_./:+-]{0,127}$/i.test(val) ? val : undefined;
const milliseconds = (val) => typeof val === "string" ? Date.parse(val) : NaN;
const opaqueKey = (values) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
function originOf(payload, timestamp) {
    const id = string(payload.id);
    if (!id || !uuid.test(id))
        return;
    const originator = string(payload.originator) ?? "";
    const source = string(payload.source);
    const harness = source === "cli" || (source === "exec" && payload.thread_source === "user") ? "codex-cli"
        : /^(codex desktop|codex_work_desktop)$/i.test(originator) ? "codex"
            : /^(codex_cli_rs|codex_exec)$/i.test(originator) || (!/desktop|vscode/i.test(originator) && source === "exec")
                ? "codex-cli" : "codex-unknown";
    const created = milliseconds(payload.timestamp);
    const cwd = string(payload.cwd);
    return { id, harness,
        automatic: !!(payload.thread_source && payload.thread_source !== "user") || !!record(payload.source)?.subagent,
        accountKey: payload.creator_user_id ? usageAccount(slug(payload.model_provider), payload.creator_account_id, payload.creator_user_id) : undefined,
        config: opaqueKey([payload.base_instructions, payload.dynamic_tools, payload.cli_version, payload.cwd]),
        provider: slug(payload.model_provider), created: Number.isFinite(created) ? created : milliseconds(timestamp),
        projectId: cwd && isAbsolute(cwd) ? projectKey(cwd) : undefined, forked: Boolean(payload.forked_from_id || payload.history_base) };
}
function countsOf(payload) {
    const values = record(payload);
    if (!values)
        return;
    const counts = {};
    for (const key of keys) {
        const value = values[fields[key]];
        if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
            counts[key] = value;
    }
    if (Object.keys(counts).length)
        return counts;
}
async function candidates(home, since, signal) {
    const dirs = [join(home, "archived_sessions"), join(home, "sessions")];
    const paths = [];
    let available = false, partial = false, visited = 0;
    while (dirs.length && !signal.aborted) {
        const dir = dirs.pop();
        try {
            const entries = await readdir(dir, { withFileTypes: true });
            available = true;
            visited += entries.length;
            if (visited > maxDirectoryEntries) {
                partial = true;
                break;
            }
            entries.sort((a, b) => a.name.localeCompare(b.name));
            for (const entry of entries) {
                if (entry.isDirectory())
                    dirs.push(join(dir, entry.name));
                else if (entry.isFile() && rolloutName.test(entry.name))
                    paths.push(join(dir, entry.name));
            }
        }
        catch (error) {
            if (error.code !== "ENOENT")
                partial = true;
        }
    }
    const files = [];
    for (let index = 0; index < paths.length && !signal.aborted; index += 48) {
        const batch = await Promise.allSettled(paths.slice(index, index + 48).map(async (path) => ({ path, info: await stat(path) })));
        for (const result of batch) {
            if (result.status === "rejected") {
                partial = true;
                continue;
            }
            const { path, info } = result.value;
            if (info.isFile() && info.size > 0 && info.mtimeMs >= since) {
                files.push({ path, size: info.size, modified: info.mtimeMs, compressed: path.endsWith(".zst") });
            }
        }
    }
    files.sort((a, b) => b.modified - a.modified || a.size - b.size);
    return { files, available, partial: partial || signal.aborted };
}
async function scanFile(file, since, byteLimit, sampleLimit, signal) {
    const result = { samples: [], bytes: 0, partial: false };
    if (file.compressed && (file.size > byteLimit || !zlib.createZstdDecompress))
        return { ...result, partial: true };
    const fd = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        if (!(await fd.stat()).isFile())
            return { ...result, partial: true };
        let context;
        let active;
        let interrupted = false, metered = false;
        let first = true, modernBaseline = false, earliest = Infinity;
        const start = file.compressed ? 0 : Math.max(0, file.size - byteLimit);
        const readLine = (line, header = false) => {
            const prefix = line.toString("utf8", 0, 448);
            const match = metadataRow.exec(prefix);
            if (!match || match[1] === "event_msg" && !meteringEvent.test(prefix.slice(match[0].length)))
                return;
            if (match[1] === "event_msg" && prefix.includes('"item_completed"') && !prefix.includes('"UserMessage"'))
                return;
            const row = jsonRecord(line.toString("utf8"));
            const payload = record(row?.payload), time = string(row?.timestamp), at = milliseconds(time);
            if (!row || !payload || !time || !Number.isFinite(at)) {
                result.partial = true;
                return;
            }
            earliest = Math.min(earliest, at);
            if (row.type === "session_meta" && header)
                result.origin = originOf(payload, time);
            const origin = result.origin;
            if (!origin)
                return;
            origin.namespace = file.namespace;
            const turnId = string(payload.turn_id);
            const event = row.type === "event_msg" ? payload.type : undefined;
            if (event === "task_started" || event === "turn_started") {
                if (context?.turn !== turnId)
                    context = undefined;
                const attribution = record(payload.turn_attribution);
                const trigger = string(attribution?.turn_trigger);
                const automatic = origin.automatic || attribution?.parent_turn_id || attribution?.initiating_agent_path ||
                    (trigger && !["composer", "user", "cli", "exec", "user_input"].includes(trigger));
                active = { key: turnId ?? time, startedAt: at, kind: automatic ? "automatic" : "unknown",
                    ambiguous: origin.forked || interrupted || !turnId };
                interrupted = metered = false;
            }
            if (row.type === "turn_context") {
                context = { model: slug(payload.model), provider: slug(payload.model_provider), turn: turnId };
                if (!active || (turnId && turnId !== active.key)) {
                    active = { key: turnId ?? time, startedAt: at, kind: origin.automatic ? "automatic" : "unknown", ambiguous: true };
                    metered = false;
                }
                active.effort = slug(payload.effort);
                active.config = opaqueKey([origin.config, payload.effort, payload.cwd, payload.comp_hash, payload.disabled_plugin_ids,
                    payload.approval_policy, payload.sandbox_policy, payload.permission_profile, payload.developer_instructions,
                    payload.user_instructions, payload.instructions, payload.tools, payload.collaboration_mode, payload.personality]);
            }
            if (event === "user_message" || (event === "item_completed" && record(payload.item)?.type === "UserMessage")) {
                if (!active)
                    active = { key: turnId ?? time, startedAt: at, kind: "unknown", ambiguous: true };
                if (!metered && (!turnId || active.key === turnId) && active.kind === "unknown") {
                    active.kind = origin.automatic || automaticMessage(record(payload.item)?.content ?? payload.message) ? "automatic" : "user";
                }
            }
            if (row.type === "compacted" || event === "context_compacted" || event === "retry" || event === "error" || event === "stream_error") {
                interrupted = true;
                if (active) {
                    active.ambiguous = true;
                    if (!metered)
                        active.kind = row.type === "compacted" || event === "context_compacted" ? "compaction" : "retry";
                }
            }
            if (event === "task_complete" || event === "turn_complete" || event === "turn_aborted") {
                interrupted ||= event === "turn_aborted";
                context = active = undefined;
                metered = false;
            }
            if (row.type === "token_usage_record") {
                // A fork can carry copies of another thread's response records in its history.
                if (payload.thread_id !== origin.id || (at < since && modernBaseline))
                    return;
                const response = string(payload.response_id), counts = countsOf(payload.usage);
                if (!response || !counts) {
                    result.partial = true;
                    return;
                }
                const turn = context?.turn === payload.turn_id ? context : undefined;
                modernBaseline ||= at < since;
                if (at >= since && (counts.input === undefined || counts.output === undefined))
                    result.partial = true;
                metered = true;
                result.samples.push({ origin, at, time, response, turn: active?.key === turnId ? active : undefined, model: slug(payload.model) ?? turn?.model, provider: turn?.provider ?? origin.provider, counts });
            }
            else if (row.type === "event_msg" && payload.type === "token_count") {
                const info = record(payload.info);
                const counts = countsOf(info?.total_token_usage);
                if (!counts)
                    return; // A rate-limit update can have a null usage snapshot.
                const current = { origin, at, time, turn: active, model: context?.model, provider: context?.provider ?? origin.provider,
                    counts, last: countsOf(info?.last_token_usage), first: first && start === 0 };
                first = false;
                // The last cumulative snapshot outside the window is enough to anchor its first delta.
                const previous = result.samples.at(-1);
                if (at < since && previous && !previous.response && previous.at < since)
                    result.samples[result.samples.length - 1] = current;
                else
                    result.samples.push(current);
            }
        };
        if (start) {
            const data = Buffer.alloc(maxRecordBytes);
            const { bytesRead } = await fd.read(data, 0, data.length, 0);
            result.bytes += bytesRead;
            const end = data.subarray(0, bytesRead).indexOf(10);
            if (end < 0)
                return { ...result, partial: true };
            readLine(data.subarray(0, end), true);
            if (!result.origin)
                return { ...result, partial: true };
            earliest = Infinity;
        }
        if (signal.aborted)
            return { ...result, partial: true };
        const input = fd.createReadStream({ start, end: file.size - 1, autoClose: false, signal });
        const decoder = file.compressed ? zlib.createZstdDecompress() : undefined;
        const stream = decoder ?? input;
        // The deadline can close the stream before or after its iterator is active.
        input.on("error", error => {
            result.partial = true;
            decoder?.destroy(error);
        });
        if (decoder) {
            decoder.on("error", () => { result.partial = true; });
            input.on("data", chunk => { result.bytes += Buffer.byteLength(chunk); });
            input.pipe(decoder);
        }
        let header = start === 0, skip = start > 0, decoded = 0;
        let pending = Buffer.alloc(0);
        try {
            rows: for await (const chunk of stream) {
                if (!file.compressed)
                    result.bytes += chunk.length;
                decoded += chunk.length;
                if (decoded > maxDecodedBytes || signal.aborted) {
                    result.partial = true;
                    break;
                }
                let offset = 0;
                while (offset < chunk.length) {
                    const newline = chunk.indexOf(10, offset);
                    const part = chunk.subarray(offset, newline < 0 ? chunk.length : newline);
                    if (!skip && pending.length + part.length <= maxRecordBytes) {
                        pending = pending.length ? Buffer.concat([pending, part]) : part;
                    }
                    else
                        skip = true;
                    offset = newline < 0 ? chunk.length : newline + 1;
                    if (newline < 0)
                        continue;
                    if (!skip)
                        readLine(pending, header);
                    if (header && !result.origin) {
                        result.partial = true;
                        break rows;
                    }
                    header = false;
                    skip = false;
                    pending = Buffer.alloc(0);
                }
                if (result.samples.length >= sampleLimit) {
                    result.partial = true;
                    break;
                }
            }
            if (pending.length && !skip && !signal.aborted)
                readLine(pending, header);
        }
        catch {
            result.partial = true;
        }
        finally {
            input.destroy();
            stream.destroy();
        }
        if (!result.origin || (start > 0 && earliest > since))
            result.partial = true;
        return result;
    }
    finally {
        await fd.close();
    }
}
function matchingResponse(counts, last) {
    return Boolean(last && mainKeys.every(key => counts[key] !== undefined && counts[key] === last[key]));
}
function makeEntry(sample, counts, id, model) {
    const tokens = {};
    for (const key of tokenKeys)
        if (counts[key] !== undefined)
            tokens[key] = counts[key];
    // Codex exposes the Responses API breakdown. Cached input is within input,
    // and reasoning is within output. Discard inconsistent subdivisions.
    if (tokens.input !== undefined && (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0) > tokens.input) {
        delete tokens.cacheRead;
        delete tokens.cacheWrite;
    }
    if (tokens.output !== undefined && tokens.reasoning !== undefined && tokens.reasoning > tokens.output)
        delete tokens.reasoning;
    if (!Object.values(tokens).some(value => value > 0))
        return;
    const priceable = Boolean(sample.provider === "openai" && model && tokens.input !== undefined && tokens.output !== undefined && tokens.cacheRead !== undefined);
    return { id, accountKey: sample.origin.accountKey, turn: sample.turn,
        sessionId: `codex:${sample.origin.namespace ?? ""}${sample.origin.id}`, timestamp: sample.at, harness: sample.origin.harness,
        provider: sample.provider, model, projectId: sample.origin.projectId, ...tokens, ...(priceable ? { priceable } : {}) };
}
function collectEntries(samples, since) {
    const entries = new Map();
    const modernSince = new Map();
    for (const sample of samples) {
        if (!sample.response)
            continue;
        const thread = sample.origin.id;
        modernSince.set(thread, Math.min(modernSince.get(thread) ?? Infinity, sample.at));
        if (sample.at < since)
            continue;
        const id = opaqueKey([thread, sample.response]);
        const entry = makeEntry(sample, sample.counts, id, sample.model);
        const existing = entries.get(id);
        if (entry && (!existing || entry.timestamp < existing.timestamp ||
            (entry.timestamp === existing.timestamp && existing.harness === "codex-unknown")))
            entries.set(id, entry);
    }
    const previous = new Map();
    let partial = false;
    samples.sort((a, b) => a.at - b.at || a.time.localeCompare(b.time) || Number(!!b.first) - Number(!!a.first));
    for (const sample of samples) {
        const thread = sample.origin.id;
        // Modern Codex writes the response record before the accompanying snapshot.
        // Older turns in the same rollout still need their legacy deltas.
        if (sample.response || sample.at >= (modernSince.get(thread) ?? Infinity))
            continue;
        const prior = previous.get(thread);
        const fresh = sample.first && !sample.origin.forked && matchingResponse(sample.counts, sample.last)
            && (!prior || sample.origin.created > prior.at);
        previous.set(thread, sample);
        // A copied legacy fork includes both its ancestor's timestamp and cumulative total.
        if (sample.at < since || sample.at < sample.origin.created)
            continue;
        if (!prior && !fresh) {
            partial = true;
            continue;
        }
        const delta = {};
        for (const key of keys) {
            const before = fresh ? 0 : prior?.counts[key], after = sample.counts[key];
            if (before !== undefined && after !== undefined && after >= before)
                delta[key] = after - before;
        }
        if (mainKeys.some(key => prior?.counts[key] !== undefined && sample.counts[key] !== undefined && sample.counts[key] < prior.counts[key]) && !fresh) {
            partial = true;
            continue;
        }
        const id = opaqueKey([thread, sample.time, keys.map(key => sample.counts[key])]);
        const matched = matchingResponse(delta, sample.last);
        const entry = makeEntry(sample, delta, id, matched ? sample.model : undefined);
        if (entry && !matched && entry.turn)
            entry.turn = { ...entry.turn, kind: "unknown" };
        if (entry)
            entries.set(id, entry);
    }
    return { entries: [...entries.values()].sort((a, b) => b.timestamp - a.timestamp), partial };
}
export async function collectCodexUsage(since, modifiedSince = since) {
    const signal = AbortSignal.timeout(maxScanMs);
    const homes = await codexActivityHomes();
    const discoveries = await Promise.all(homes.map(async ({ home, namespace }) => {
        const result = await candidates(home, modifiedSince, signal);
        for (const file of result.files)
            file.namespace = namespace;
        return result;
    }));
    const discovery = {
        files: discoveries.flatMap(item => item.files).sort((a, b) => b.modified - a.modified || a.size - b.size),
        available: discoveries.some(item => item.available),
        partial: discoveries.some(item => item.partial)
    };
    const samples = [];
    let budget = maxScanBytes, read = 0, partial = discovery.partial;
    for (const [index, file] of discovery.files.entries()) {
        if (signal.aborted || index >= maxFiles || budget <= maxRecordBytes || samples.length >= maxSamples) {
            partial = true;
            break;
        }
        try {
            const result = await scanFile(file, since, Math.min(maxFileBytes, budget - maxRecordBytes), maxSamples - samples.length, signal);
            if (result.origin)
                read++;
            budget -= result.bytes;
            partial ||= result.partial;
            for (const sample of result.samples)
                samples.push(sample);
        }
        catch {
            partial = true;
        }
    }
    const usage = collectEntries(samples, since);
    const coverage = { source, status: "available" };
    if (!discovery.available || (discovery.files.length > 0 && read === 0)) {
        coverage.status = "unavailable";
        coverage.note = "No recent Codex rollouts could be read from this host.";
    }
    else if (partial || usage.partial) {
        coverage.status = "partial";
        coverage.note = "Some Codex usage fell outside the scan limits or had incomplete rollout data.";
    }
    return { entries: usage.entries, coverage: [coverage] };
}
