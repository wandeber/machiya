import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm, unlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { defaultControlHome } from "../core/paths.js";
const SAMPLE_RATE = 16_000;
const MAX_DURATION_SECONDS = 5 * 60;
const MAX_PCM_BYTES = MAX_DURATION_SECONDS * SAMPLE_RATE * 2;
const MAX_RECORDING_BYTES = 16 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const WORKER_IDLE_MS = 2 * 60_000;
const WORKER_STARTUP_MS = 6 * 60_000;
const TRANSCRIPTION_MS = 2 * 60_000;
const MAX_PENDING_LOCAL = 4;
const WORKER_SCRIPTS = {
    "qwen3-asr": "dictation.py",
    "whisper-base": "dictation-windows.py",
};
const ENDPOINT_ERROR = "Use an HTTP loopback URL ending in /v1/audio/transcriptions, without credentials or URL parameters.";
const AUDIO_FORMATS = new Map([
    ["audio/webm", "matroska"],
    ["video/webm", "matroska"],
    ["audio/mp4", "mov"],
    ["video/mp4", "mov"],
    ["audio/x-m4a", "mov"],
    ["audio/ogg", "ogg"],
    ["audio/wav", "wav"],
    ["audio/wave", "wav"],
    ["audio/x-wav", "wav"],
    ["audio/mpeg", "mp3"],
]);
export function validateExternalDictationEndpoint(endpoint) {
    if (!endpoint?.trim())
        throw new Error(ENDPOINT_ERROR);
    let url;
    try {
        url = new URL(endpoint);
    }
    catch {
        throw new Error(ENDPOINT_ERROR);
    }
    if (url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
        || url.username || url.password || url.search || url.hash
        || url.pathname !== "/v1/audio/transcriptions") {
        throw new Error(ENDPOINT_ERROR);
    }
    return url;
}
export function localDictationModel() {
    if (process.platform === "darwin" && process.arch === "arm64")
        return "qwen3-asr";
    if (process.platform === "win32" && process.arch === "x64")
        return "whisper-base";
    return null;
}
function executablePath() {
    if (process.platform === "win32") {
        return [process.env.PATH, join(homedir(), ".local", "bin")].filter(Boolean).join(delimiter);
    }
    return [process.env.PATH, join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]
        .filter(Boolean).join(delimiter);
}
async function decodeRecording(audio, format, signal) {
    const directory = await mkdtemp(join(tmpdir(), "agent-control-dictation-"));
    const source = join(directory, "recording");
    try {
        await writeFile(source, audio, { mode: 0o600, signal });
        const handle = await open(source, "r");
        try {
            if (process.platform !== "win32")
                await unlink(source);
            return await new Promise((resolveRecording, reject) => {
                // A seekable stdin handles MP4 metadata at either end of the file and
                // avoids inheriting extra descriptors on Windows. Do not allow file URLs.
                const decoder = spawn("ffmpeg", [
                    "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror",
                    "-protocol_whitelist", "fd,pipe", "-f", format, "-fd", "0", "-i", "fd:",
                    "-map", "0:a:0", "-t", String(MAX_DURATION_SECONDS + 0.01),
                    "-ac", "1", "-ar", String(SAMPLE_RATE), "-f", "s16le", "pipe:1",
                ], {
                    env: { ...process.env, PATH: executablePath() },
                    stdio: [handle.fd, "pipe", "ignore"],
                    signal,
                    killSignal: "SIGKILL",
                    windowsHide: true,
                });
                const chunks = [];
                let size = 0;
                let unavailable = false;
                decoder.on("error", (error) => {
                    unavailable = error.code === "ENOENT";
                });
                decoder.stdout?.on("data", (chunk) => {
                    size += chunk.length;
                    if (size > MAX_PCM_BYTES)
                        decoder.kill("SIGKILL");
                    else
                        chunks.push(chunk);
                });
                decoder.once("close", (code) => {
                    if (signal.aborted)
                        reject(signal.reason);
                    else if (unavailable)
                        reject(new Error("Dictation requires FFmpeg 6.1 or later on the Machiya host."));
                    else if (size > MAX_PCM_BYTES)
                        reject(new Error("Recordings must be five minutes or shorter."));
                    else if (code !== 0 || !size)
                        reject(new Error("The audio recording could not be decoded."));
                    else
                        resolveRecording(Buffer.concat(chunks, size));
                });
            });
        }
        finally {
            await handle.close();
        }
    }
    finally {
        await rm(directory, { recursive: true, force: true });
    }
}
function wavHeader(pcmBytes) {
    const header = Buffer.alloc(44);
    header.write("RIFF", 0);
    header.writeUInt32LE(pcmBytes + 36, 4);
    header.write("WAVEfmt ", 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(SAMPLE_RATE, 24);
    header.writeUInt32LE(SAMPLE_RATE * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36);
    header.writeUInt32LE(pcmBytes, 40);
    return header;
}
export async function compatibleAudio(audio, mimeType, signal) {
    const format = AUDIO_FORMATS.get(mimeType);
    if (!format)
        throw new Error("Unsupported recording format.");
    const pcm = await decodeRecording(audio, format, AbortSignal.any([signal, AbortSignal.timeout(30_000)]));
    return Buffer.concat([wavHeader(pcm.length), pcm]);
}
// Pin localhost to OS loopback addresses without consulting DNS or the hosts file.
const loopbackLookup = (_host, options, callback) => {
    const ipv4 = { address: "127.0.0.1", family: 4 };
    const ipv6 = { address: "::1", family: 6 };
    if (options.all)
        callback(null, [ipv4, ipv6]);
    else {
        const { address, family } = options.family === 6 ? ipv6 : ipv4;
        callback(null, address, family);
    }
};
async function transcribeExternally(pcm, endpoint, model, signal) {
    const boundary = randomUUID();
    const body = [
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}\r\n`
            + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
        wavHeader(pcm.length),
        pcm,
        Buffer.from(`\r\n--${boundary}--\r\n`),
    ];
    const unavailable = () => new Error("The external transcription service could not be reached.");
    const invalidResponse = () => new Error("The external transcription service returned an invalid response.");
    return new Promise((resolveText, reject) => {
        const outgoing = request({
            hostname: endpoint.hostname === "[::1]" ? "::1" : endpoint.hostname,
            port: endpoint.port,
            path: endpoint.pathname,
            method: "POST",
            agent: false,
            lookup: loopbackLookup,
            signal,
            headers: {
                "Content-Type": `multipart/form-data; boundary=${boundary}`,
                "Content-Length": body.reduce((length, part) => length + part.length, 0),
                Accept: "application/json",
            },
        }, (incoming) => {
            incoming.on("error", () => reject(signal.aborted ? signal.reason : unavailable()));
            if (!incoming.statusCode || incoming.statusCode < 200 || incoming.statusCode >= 300) {
                reject(new Error("The external transcription service rejected the recording."));
                incoming.destroy();
                return;
            }
            const chunks = [];
            let size = 0;
            incoming.on("data", (chunk) => {
                size += chunk.length;
                if (size > MAX_RESPONSE_BYTES) {
                    reject(invalidResponse());
                    incoming.destroy();
                }
                else
                    chunks.push(chunk);
            });
            incoming.once("end", () => {
                try {
                    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                    if (typeof value?.text === "string")
                        resolveText(value.text.trim());
                    else
                        reject(invalidResponse());
                }
                catch {
                    reject(invalidResponse());
                }
            });
        });
        outgoing.on("error", () => reject(signal.aborted ? signal.reason : unavailable()));
        for (const part of body)
            outgoing.write(part);
        outgoing.end();
    });
}
function withAbort(promise, signal) {
    return new Promise((resolveResult, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted)
            abort();
        else
            signal.addEventListener("abort", abort, { once: true });
        const cleanup = () => signal.removeEventListener("abort", abort);
        promise.then((value) => { cleanup(); resolveResult(value); }, (error) => { cleanup(); reject(error); });
    });
}
class LocalDictationWorker {
    model;
    #child;
    #responses;
    #ready = false;
    #closed = false;
    #missingUv = false;
    constructor(model) {
        this.model = model;
        const directory = resolve(defaultControlHome(), "dictation");
        const windows = model === "whisper-base";
        const script = fileURLToPath(new URL(`../../runtime/${WORKER_SCRIPTS[model]}`, import.meta.url));
        const args = ["run", "--locked", "--no-config", ...(windows ? ["--no-build"] : []), "--script", script];
        this.#child = spawn("uv", args, {
            detached: !windows,
            windowsHide: true,
            stdio: ["pipe", "pipe", "ignore"],
            env: {
                ...(windows && {
                    SystemRoot: process.env.SystemRoot,
                    USERPROFILE: process.env.USERPROFILE,
                    LOCALAPPDATA: process.env.LOCALAPPDATA,
                    TEMP: tmpdir(),
                }),
                HOME: homedir(),
                PATH: executablePath(),
                UV_CACHE_DIR: join(directory, "uv"),
                UV_PYTHON_INSTALL_DIR: join(directory, "python"),
                HF_HOME: join(directory, "huggingface"),
                HF_HUB_DISABLE_TELEMETRY: "1",
                HF_HUB_DISABLE_IMPLICIT_TOKEN: "1",
                HF_HUB_DISABLE_XET: "1",
                PYTHONUNBUFFERED: "1",
            },
        });
        const lines = createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
        this.#responses = lines[Symbol.asyncIterator]();
        this.#child.stdin.on("error", () => lines.close());
        this.#child.on("error", (error) => {
            this.#missingUv = error.code === "ENOENT";
            lines.close();
        });
    }
    get running() {
        return !this.#closed && this.#child.exitCode === null && this.#child.signalCode === null;
    }
    async #receive(signal) {
        const message = await withAbort(this.#responses.next(), signal);
        if (!message.done && Buffer.byteLength(message.value) <= MAX_RESPONSE_BYTES) {
            return JSON.parse(message.value);
        }
        throw new Error("Dictation worker exited.");
    }
    async transcribe(pcm, signal) {
        try {
            if (!this.#ready) {
                const startup = AbortSignal.any([signal, AbortSignal.timeout(WORKER_STARTUP_MS)]);
                const response = await this.#receive(startup);
                if (response?.ready !== true)
                    throw new Error("Dictation model could not start.");
                this.#ready = true;
            }
            signal.throwIfAborted();
            const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(TRANSCRIPTION_MS)]);
            const header = Buffer.alloc(4);
            header.writeUInt32BE(pcm.length);
            this.#child.stdin.write(header);
            this.#child.stdin.write(pcm);
            const response = await this.#receive(requestSignal);
            if (typeof response?.text === "string")
                return response.text.trim();
            throw new Error("Dictation worker could not transcribe the audio.");
        }
        catch (error) {
            this.close();
            if (signal.aborted)
                throw signal.reason;
            if (this.#missingUv)
                throw new Error("Local dictation requires uv on the Machiya host.");
            if (error instanceof Error && error.name === "TimeoutError") {
                throw new Error(this.#ready ? "Local transcription timed out." : "The dictation model took too long to start.");
            }
            throw new Error(this.#ready
                ? "The local dictation model could not transcribe the recording."
                : "The local dictation model could not start. Check the host's network access and available disk space."
                    + (this.model === "whisper-base" ? " On Windows, install the Microsoft Visual C++ Redistributable (x64)." : ""));
        }
    }
    close() {
        if (this.running && this.#child.pid) {
            // Stop uv and its Python child together, including during first-time setup.
            if (this.model === "whisper-base") {
                const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
                const stop = spawn(taskkill, ["/PID", String(this.#child.pid), "/T", "/F"], {
                    stdio: "ignore", windowsHide: true,
                });
                this.#child.stdin.destroy();
                stop.on("error", () => this.#child.kill("SIGKILL"));
                stop.on("exit", code => { if (code !== 0)
                    this.#child.kill("SIGKILL"); });
            }
            else {
                try {
                    process.kill(-this.#child.pid, "SIGKILL");
                }
                catch {
                    this.#child.kill("SIGKILL");
                }
            }
        }
        this.#closed = true;
    }
}
export class DictationEngine {
    #worker;
    #idleTimer;
    #queue = Promise.resolve();
    #localRequests = 0;
    #closed = new AbortController();
    async transcribe(audio, mimeType, config, signal) {
        const requestSignal = signal ? AbortSignal.any([this.#closed.signal, signal]) : this.#closed.signal;
        requestSignal.throwIfAborted();
        if (!audio.length || audio.length > MAX_RECORDING_BYTES) {
            throw new Error("Use a nonempty audio recording of 16 MiB or less.");
        }
        const format = AUDIO_FORMATS.get(mimeType.split(";")[0].trim().toLowerCase());
        if (!format)
            throw new Error("Unsupported recording format.");
        if (config.mode === "external") {
            const endpoint = validateExternalDictationEndpoint(config.endpoint);
            const model = config.model?.trim();
            if (!model || model.length > 200)
                throw new Error("Enter an external transcription model name.");
            const pcm = await this.#decode(audio, format, requestSignal);
            try {
                return await transcribeExternally(pcm, endpoint, model, AbortSignal.any([requestSignal, AbortSignal.timeout(TRANSCRIPTION_MS)]));
            }
            catch (error) {
                if (requestSignal.aborted)
                    throw requestSignal.reason;
                if (error instanceof Error && error.name === "TimeoutError")
                    throw new Error("External transcription timed out.");
                throw error;
            }
        }
        const model = localDictationModel();
        if (!model) {
            throw new Error("Local dictation requires Apple silicon or Windows x64. You can configure a loopback transcription service.");
        }
        if (this.#localRequests >= MAX_PENDING_LOCAL)
            throw new Error("Dictation is busy. Try again in a moment.");
        ++this.#localRequests;
        clearTimeout(this.#idleTimer);
        const transcription = this.#queue.then(async () => {
            requestSignal.throwIfAborted();
            const pcm = await this.#decode(audio, format, requestSignal);
            requestSignal.throwIfAborted();
            if (!this.#worker?.running)
                this.#worker = new LocalDictationWorker(model);
            return this.#worker.transcribe(pcm, requestSignal);
        });
        this.#queue = transcription.then(() => undefined, () => undefined).finally(() => {
            --this.#localRequests;
            if (this.#localRequests === 0 && this.#worker?.running && !this.#closed.signal.aborted) {
                this.#idleTimer = setTimeout(() => this.#worker?.close(), WORKER_IDLE_MS);
                this.#idleTimer.unref();
            }
        });
        return withAbort(transcription, requestSignal);
    }
    async #decode(audio, format, signal) {
        const timeout = AbortSignal.timeout(30_000);
        try {
            return await decodeRecording(audio, format, AbortSignal.any([signal, timeout]));
        }
        catch (error) {
            if (signal.aborted)
                throw signal.reason;
            if (timeout.aborted)
                throw new Error("Decoding the audio recording timed out.");
            if (error instanceof Error && error.name === "Error" && !("code" in error))
                throw error;
            throw new Error("The audio recording could not be decoded.");
        }
    }
    close() {
        this.#closed.abort();
        clearTimeout(this.#idleTimer);
        this.#worker?.close();
    }
}
