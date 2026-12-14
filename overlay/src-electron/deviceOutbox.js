'use strict';
/**
 * Fork: the files behind the desktop's device outbox, the events the desktop
 * has stored for the server and not yet seen acknowledged
 * (`client-desktop/device/outbox.ts` decides what they mean; this module only
 * keeps them safe on disk).
 *
 * One folder per server under VRCX's own data folder (`%APPDATA%\VRCX` on
 * Windows, `~/.config/VRCX` on Linux), never under the Electron profile,
 * which Linux keeps in `~/.cache`, where cleaners may empty it. Each folder
 * holds numbered segment files, append-only, one record per line, each line
 * prefixed with a CRC-32 of its JSON. A segment is never rewritten: it is
 * deleted whole once nothing in it is needed. Each run appends to a new
 * segment, so a line torn by a crash or power loss stays the last line of
 * its file and is skipped on every read.
 *
 * A durable append is fsynced before it resolves; any other append is written
 * at once and fsynced with the next batch, about every 500 ms.
 *
 * Kept free of Electron imports so it can be unit-tested.
 */
const crypto = require('node:crypto');
const path = require('node:path');
const zlib = require('node:zlib');

/** A segment holding more than this is closed and the next one started. */
const SEGMENT_MAX_BYTES = 4 * 1024 * 1024;
const FLUSH_DELAY_MS = 500;
/** The most bytes one record may take. */
const APPEND_MAX_BYTES = 16 * 1024 * 1024;
const RECORD_TYPES = new Set(['s', 'e', 'c', 'p', 'g', 'd']);
const SEGMENT_NAME = /^(\d{8})\.seg$/;
const SERVER_KEY = /^[a-z0-9.-]{1,80}-[0-9a-f]{16}$/;
const LINE = /^([0-9a-f]{8}) (.*)$/;

/**
 * @param {string} text
 * @returns {string} The CRC-32 of the text's UTF-8 bytes, eight hex digits
 */
function crc32(text) {
    return zlib.crc32(text).toString(16).padStart(8, '0');
}

/**
 * @param {unknown} record
 * @returns {string} One line, newline included
 */
function encodeLine(record) {
    const json = JSON.stringify(record);
    return `${crc32(json)} ${json}\n`;
}

/**
 * @param {string} line Without its newline
 * @returns {{ ok: true; record: unknown } | { ok: false }}
 */
function decodeLine(line) {
    const match = LINE.exec(line);
    if (!match || crc32(match[2]) !== match[1]) {
        return { ok: false };
    }
    try {
        return { ok: true, record: JSON.parse(match[2]) };
    } catch {
        return { ok: false };
    }
}

/**
 * The folder name for a server: its host for a person reading the folder,
 * and a hash of the whole URL so two servers on one host stay apart.
 *
 * @param {string} serverUrl
 * @returns {string}
 */
function serverKey(serverUrl) {
    let host = 'server';
    try {
        host =
            new URL(serverUrl).host
                .toLowerCase()
                .replace(/[^a-z0-9.-]+/g, '-')
                .slice(0, 80) || 'server';
    } catch {
        // Not a URL: the hash still tells servers apart.
    }
    const hash = crypto.createHash('sha256').update(serverUrl).digest('hex').slice(0, 16);
    return `${host}-${hash}`;
}

/**
 * VRCX's own data folder, as `main.js`'s `getVRCXPath()` gives it. Repeated
 * here because `main.js` keeps it to itself; a test checks the two agree.
 *
 * @param {NodeJS.Platform} platform
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function vrcxDataPath(platform = process.platform, env = process.env) {
    if (platform === 'win32') {
        return path.join(env.APPDATA, 'VRCX');
    }
    if (platform === 'darwin') {
        return path.join(env.HOME, 'Library/Application Support/VRCX');
    }
    return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME, '.config'), 'VRCX');
}

/**
 * Encodes one record, refusing anything that is not an outbox record: an
 * object with a known type and a stream id.
 *
 * @param {unknown} record
 * @returns {Buffer}
 */
function encodeAppend(record) {
    if (
        typeof record !== 'object' ||
        record === null ||
        Array.isArray(record) ||
        !RECORD_TYPES.has(record.t) ||
        typeof record.s !== 'string'
    ) {
        throw new Error('Not an outbox record');
    }
    const buffer = Buffer.from(encodeLine(record), 'utf8');
    if (buffer.length > APPEND_MAX_BYTES) {
        throw new Error('Append too large');
    }
    return buffer;
}

/**
 * @param {{
 *     root: string;
 *     fs: typeof import('node:fs/promises');
 *     flushDelayMs?: number;
 *     segmentMaxBytes?: number;
 *     platform?: NodeJS.Platform;
 *     warn?: (message: string) => void;
 * }} deps
 */
function createOutboxFiles({
    root,
    fs,
    flushDelayMs = FLUSH_DELAY_MS,
    segmentMaxBytes = SEGMENT_MAX_BYTES,
    platform = process.platform,
    warn = (message) => console.warn(message)
}) {
    /**
     * The segment each server's appends go to in this run.
     *
     * @type {Map<
     *     string,
     *     {
     *         seq: number;
     *         bytes: number;
     *         file: import('node:fs/promises').FileHandle | null;
     *         dirty: boolean;
     *         timer: NodeJS.Timeout | null;
     *     }
     * >}
     */
    const active = new Map();
    /** One chain per server, so reads, appends and trims never interleave. */
    const chains = new Map();

    function queue(key, task) {
        const run = (chains.get(key) ?? Promise.resolve()).then(task, task);
        chains.set(
            key,
            run.catch(() => undefined)
        );
        return run;
    }

    function assertKey(key) {
        if (typeof key !== 'string' || !SERVER_KEY.test(key)) {
            throw new Error('Invalid outbox key');
        }
    }

    /**
     * Fsyncs a folder, so a file created or deleted in it is on disk too.
     * Windows cannot open a folder for that, and NTFS journals the change.
     *
     * @param {string} dir
     */
    async function syncDir(dir) {
        if (platform === 'win32') {
            return;
        }
        const handle = await fs.open(dir, 'r');
        try {
            await handle.sync();
        } finally {
            await handle.close();
        }
    }

    const folder = (key) => path.join(root, key);
    const segmentPath = (key, seq) => path.join(folder(key), `${String(seq).padStart(8, '0')}.seg`);

    async function listSegments(key) {
        let names;
        try {
            names = await fs.readdir(folder(key));
        } catch (err) {
            if (err?.code === 'ENOENT') {
                return [];
            }
            throw err;
        }
        return names
            .map((name) => SEGMENT_NAME.exec(name))
            .filter(Boolean)
            .map((match) => Number(match[1]))
            .sort((a, b) => a - b);
    }

    async function syncActive(state) {
        if (state.timer) {
            clearTimeout(state.timer);
            state.timer = null;
        }
        if (state.file && state.dirty) {
            state.dirty = false;
            await state.file.sync();
        }
    }

    async function closeActive(key) {
        const state = active.get(key);
        if (!state) {
            return;
        }
        active.delete(key);
        await syncActive(state);
        await state.file?.close();
    }

    /**
     * Every segment's records in order, skipping lines that are torn or fail
     * their checksum. Later appends go to a new segment after the last one.
     *
     * @param {string} key
     * @returns {Promise<{ segments: { seq: number; bytes: number; records: unknown[]; skipped: number }[] }>}
     */
    function read(key) {
        assertKey(key);
        return queue(key, async () => {
            await closeActive(key);
            const segments = [];
            for (const seq of await listSegments(key)) {
                const buffer = await fs.readFile(segmentPath(key, seq));
                const records = [];
                let skipped = 0;
                const lines = buffer
                    .toString('utf8')
                    .split('\n')
                    .filter((line) => line !== '');
                for (const [index, line] of lines.entries()) {
                    const decoded = decodeLine(line);
                    if (decoded.ok) {
                        records.push(decoded.record);
                        continue;
                    }
                    skipped += 1;
                    // A torn last line is what a crash leaves; one before it means the file was damaged.
                    if (index < lines.length - 1) {
                        warn(`device outbox ${key} segment ${seq}: line ${index + 1} is damaged and was skipped`);
                    }
                }
                segments.push({ seq, bytes: buffer.length, records, skipped });
            }
            const last = segments.at(-1)?.seq ?? 0;
            active.set(key, { seq: last + 1, bytes: 0, file: null, dirty: false, timer: null });
            return { segments };
        });
    }

    /**
     * Appends a record to this run's segment, starting the next one when it
     * is full. A durable append is on disk when this resolves.
     *
     * @param {string} key
     * @param {unknown} record
     * @param {boolean} durable
     * @returns {Promise<{ seq: number; bytes: number }>} The segment written to, and its size now
     */
    function append(key, record, durable) {
        assertKey(key);
        let buffer;
        let copy = null;
        try {
            buffer = encodeAppend(record);
            if (durable && record !== null && typeof record === 'object' && !Array.isArray(record)) {
                copy = encodeAppend({ ...record, r: 1 });
            }
        } catch (err) {
            return Promise.reject(err);
        }
        return queue(key, () => writeRecord(key, buffer, durable, copy));
    }

    /**
     * Writes one encoded record, inside the key's queue.
     *
     * @param {string} key
     * @param {Buffer} buffer
     * @param {boolean} durable
     * @param {Buffer | null} copy The record marked as a copy (`r: 1`), written again if its fsync fails
     * @returns {Promise<{ seq: number; bytes: number; synced?: false }>}
     */
    async function writeRecord(key, buffer, durable, copy) {
        let state = active.get(key);
        if (!state) {
            throw new Error('Read the outbox before appending to it');
        }
        if (state.file && state.bytes > 0 && state.bytes + buffer.length > segmentMaxBytes) {
            const next = state.seq + 1;
            await closeActive(key);
            state = { seq: next, bytes: 0, file: null, dirty: false, timer: null };
            active.set(key, state);
        }
        if (!state.file) {
            // The first folder this created, if any: its parent must record it.
            const created = await fs.mkdir(folder(key), { recursive: true });
            if (created !== undefined) {
                await syncDir(path.dirname(created));
                if (created !== folder(key)) {
                    await syncDir(root);
                }
            }
            state.file = await fs.open(segmentPath(key, state.seq), 'a');
            await syncDir(folder(key));
        }
        let written = 0;
        try {
            ({ bytesWritten: written } = await state.file.write(buffer));
        } catch (err) {
            await abandonSegment(key, state);
            throw err;
        }
        if (written !== buffer.length) {
            await abandonSegment(key, state);
            throw new Error(`Short write to the device outbox (${written} of ${buffer.length} bytes)`);
        }
        state.bytes += buffer.length;
        state.dirty = true;
        if (durable) {
            try {
                await syncActive(state);
            } catch (err) {
                // A failed fsync can drop the written pages (Linux does), and a durable record is one the log
                // cannot give again. Later lines go to a new segment, and the record is written there again,
                // marked as a copy: reading the outbox keeps the copy only when the record before it is not
                // the same, so a record that did survive is not stored twice. If that fsync fails too, the
                // record counts as stored, as a line waiting for its batch's fsync does.
                warn(`device outbox ${key}: a record was written but its fsync failed (${err?.message ?? err})`);
                const seq = state.seq;
                await abandonSegment(key, state);
                if (copy !== null) {
                    return writeRecord(key, copy, durable, null);
                }
                return { seq, bytes: state.bytes, synced: false };
            }
        } else if (!state.timer) {
            const current = state;
            current.timer = setTimeout(() => {
                current.timer = null;
                void queue(key, () => syncActive(current)).catch(() => undefined);
            }, flushDelayMs);
        }
        return { seq: state.seq, bytes: state.bytes };
    }

    /**
     * Closes a segment a write failed in, so no later line joins the torn
     * bytes it may end with; the next append starts the following segment.
     */
    async function abandonSegment(key, state) {
        if (state.timer) {
            clearTimeout(state.timer);
        }
        try {
            await state.file?.close();
        } catch {
            // Already failing: the next segment is what matters.
        }
        active.set(key, { seq: state.seq + 1, bytes: 0, file: null, dirty: false, timer: null });
    }

    /**
     * Deletes whole segments whose records are no longer needed. This run's
     * segment is closed first if it is among them.
     *
     * @param {string} key
     * @param {number[]} seqs
     */
    function trim(key, seqs) {
        assertKey(key);
        if (!Array.isArray(seqs) || !seqs.every((seq) => Number.isInteger(seq) && seq > 0)) {
            return Promise.reject(new Error('Invalid segment list'));
        }
        return queue(key, async () => {
            const state = active.get(key);
            for (const seq of seqs) {
                if (state?.seq === seq && state.file) {
                    await closeActive(key);
                    active.set(key, { seq: seq + 1, bytes: 0, file: null, dirty: false, timer: null });
                }
                await fs.rm(segmentPath(key, seq), { force: true });
            }
            if (seqs.length > 0) {
                await syncDir(folder(key)).catch((err) => {
                    // Gone already when every segment was: nothing left to sync.
                    if (err?.code !== 'ENOENT') {
                        throw err;
                    }
                });
            }
        });
    }

    return { read, append, trim };
}

module.exports = {
    createOutboxFiles,
    serverKey,
    vrcxDataPath,
    crc32,
    encodeLine,
    decodeLine,
    SEGMENT_MAX_BYTES,
    FLUSH_DELAY_MS,
    APPEND_MAX_BYTES
};
