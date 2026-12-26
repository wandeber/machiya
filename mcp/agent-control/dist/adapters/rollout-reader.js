import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import * as zlib from "node:zlib";
function read(fd, offset, size) {
    const block = Buffer.allocUnsafe(size);
    const bytes = readSync(fd, block, 0, size, offset);
    if (!bytes)
        throw new Error("Rollout truncated during read.");
    return block.subarray(0, bytes);
}
// A rewrite can preserve the inode, header and last record while changing
// a counter or turn in the middle. Check the entire old byte range without
// decoding it again. This cache checksum is independent of account validation.
function* unchanged(fd, size, expected) {
    if (!zlib.crc32)
        return false;
    const buffer = Buffer.allocUnsafe(Math.min(size, 1024 * 1024));
    let checksum = 0;
    for (let offset = 0; offset < size;) {
        const bytes = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
        if (!bytes)
            return false;
        checksum = zlib.crc32(buffer.subarray(0, bytes), checksum);
        offset += bytes;
        if (offset < size)
            yield;
    }
    return checksum === expected;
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
                (yield* unchanged(fd, previous.file.size, previous.checksum)) ? previous : undefined;
            const complete = base ? this.copy(base.complete) : initial();
            let checksum = base?.checksum ?? 0;
            let offset = base?.offset ?? 0, line = base?.line ?? 0;
            const pending = [];
            for (let position = offset; position < file.size;) {
                const chunk = read(fd, position, Math.min(512 * 1024, file.size - position));
                // A partial final row is parsed again but its previous bytes are already counted.
                const skip = Math.max(0, (base?.file.size ?? 0) - position);
                if (zlib.crc32 && skip < chunk.length)
                    checksum = zlib.crc32(chunk.subarray(skip), checksum);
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
                this.cache.set(path, { file, checksum, offset, line, complete, visible });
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
