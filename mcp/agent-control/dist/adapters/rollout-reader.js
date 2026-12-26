import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
function read(fd, offset, size) {
    const block = Buffer.allocUnsafe(size);
    const bytes = readSync(fd, block, 0, size, offset);
    if (!bytes)
        throw new Error("Rollout truncated during read.");
    return block.subarray(0, bytes);
}
// Validate both ends of the previous snapshot before treating growth as an append.
// Keep a digest instead of retaining arbitrary tool output in metering caches.
function boundary(fd, size) {
    const hash = createHash("sha256");
    if (size)
        hash.update(read(fd, 0, Math.min(size, 4096)));
    if (size > 4096)
        hash.update(read(fd, Math.max(4096, size - 4096), Math.min(4096, size - 4096)));
    return hash.digest("hex");
}
function sameFile(a, b) {
    return a.dev === b.dev && a.ino === b.ino && a.birthtimeMs === b.birthtimeMs;
}
/** Fold a Codex JSONL snapshot in bounded blocks. Only newline-terminated
 * records advance the checkpoint. A valid final record without a newline is
 * visible immediately, but will be reparsed if the writer appends more bytes. */
export class RolloutReader {
    limit;
    copy;
    accept;
    cache = new Map();
    constructor(limit, copy, accept) {
        this.limit = limit;
        this.copy = copy;
        this.accept = accept;
    }
    *scan(path, initial) {
        const previous = this.cache.get(path);
        const stat = statSync(path);
        if (previous && sameFile(previous.file, stat) && previous.file.size === stat.size &&
            previous.file.mtimeMs === stat.mtimeMs && previous.file.ctimeMs === stat.ctimeMs)
            return previous.visible;
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
            const file = fstatSync(fd);
            if (!file.isFile())
                throw new Error("Invalid rollout.");
            const base = previous && sameFile(previous.file, file) && file.size > previous.file.size &&
                boundary(fd, previous.file.size) === previous.boundary ? previous : undefined;
            const complete = base ? this.copy(base.complete) : initial();
            let offset = base?.offset ?? 0, line = base?.line ?? 0;
            const pending = [];
            for (let position = offset; position < file.size;) {
                const chunk = read(fd, position, Math.min(512 * 1024, file.size - position));
                let start = 0;
                for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
                    const raw = pending.length ? Buffer.concat([...pending, chunk.subarray(start, end)]).toString("utf8")
                        : chunk.toString("utf8", start, end);
                    pending.length = 0;
                    this.accept(complete, raw, line++);
                    start = end + 1;
                    offset = position + start;
                }
                if (start < chunk.length)
                    pending.push(chunk.subarray(start));
                position += chunk.length;
                if (position < file.size)
                    yield;
            }
            const visible = pending.length ? this.copy(complete) : complete;
            if (pending.length)
                this.accept(visible, Buffer.concat(pending).toString("utf8"), line);
            const current = statSync(path);
            if (!sameFile(file, current) || current.size < file.size ||
                (current.size === file.size && current.mtimeMs !== file.mtimeMs))
                throw new Error("Rollout changed during read.");
            // A yielding status read may have been overtaken by a newer synchronous read.
            const latest = this.cache.get(path);
            if (latest === previous) {
                if (!previous && this.cache.size >= this.limit)
                    this.cache.delete(this.cache.keys().next().value);
                this.cache.set(path, { file, boundary: boundary(fd, file.size), offset, line, complete, visible });
            }
            else if (latest && sameFile(latest.file, current) && latest.file.size >= file.size)
                return latest.visible;
            return visible;
        }
        finally {
            closeSync(fd);
        }
    }
}
export function readSnapshot(scan) {
    let step = scan.next();
    while (!step.done)
        step = scan.next();
    return step.value;
}
export async function observeSnapshot(scan) {
    let step = scan.next();
    while (!step.done) {
        await setImmediate();
        step = scan.next();
    }
    return step.value;
}
