/**
 * The device outbox's files in the desktop's main process
 * (`src-electron/deviceOutbox.js`): checksummed lines in append-only
 * segments, torn lines skipped, durable appends fsynced before they resolve
 * and the rest in batches, whole segments deleted, and the folder under
 * VRCX's data folder as `main.js` names it.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
    createOutboxFiles,
    serverKey,
    vrcxDataPath,
    crc32,
    decodeLine,
    encodeLine,
    APPEND_MAX_RECORDS,
    APPEND_MAX_BYTES
} = require('../../../overlay/src-electron/deviceOutbox.js');

const KEY = serverKey('https://vrcx.example:8443');

let root: string;

beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'outbox-files-'));
});

afterEach(() => {
    vi.useRealTimers();
    rmSync(root, { recursive: true, force: true });
});

/** The real file system, with each handle's `sync` counted. */
function countingFs() {
    const syncs = { count: 0 };
    const fs = {
        ...fsPromises,
        open: async (...args: Parameters<typeof fsPromises.open>) => {
            const handle = await fsPromises.open(...args);
            const sync = handle.sync.bind(handle);
            handle.sync = async () => {
                syncs.count += 1;
                await sync();
            };
            return handle;
        }
    };
    return { fs, syncs };
}

const segmentFiles = () => readdirSync(path.join(root, KEY)).toSorted();

describe('lines', () => {
    it('carries a CRC-32 of its JSON, and a line that fails it is refused', () => {
        expect(crc32('123456789')).toBe('cbf43926');
        const line = encodeLine({ t: 'e', n: 1 }).trimEnd();
        expect(decodeLine(line)).toEqual({ ok: true, record: { t: 'e', n: 1 } });
        expect(decodeLine(line.replace('"n":1', '"n":2'))).toEqual({ ok: false });
        expect(decodeLine(line.slice(0, -3))).toEqual({ ok: false });
        expect(decodeLine('not a line')).toEqual({ ok: false });
        const bad = `${crc32('{')} {`;
        expect(decodeLine(bad)).toEqual({ ok: false });
    });
});

describe('server keys', () => {
    it('names the folder after the host, with a hash that tells two servers on one host apart', () => {
        expect(KEY).toMatch(/^vrcx\.example-8443-[0-9a-f]{16}$/);
        expect(serverKey('https://vrcx.example:8443/a')).not.toBe(serverKey('https://vrcx.example:8443/b'));
        expect(serverKey('not a url')).toMatch(/^server-[0-9a-f]{16}$/);
    });

    it('refuses a key that is not one, so no call can leave the outbox folder', async () => {
        const files = createOutboxFiles({ root, fs: fsPromises });
        expect(() => files.read('../escape')).toThrow('Invalid outbox key');
        expect(() => files.append('..', [{}], true)).toThrow('Invalid outbox key');
        expect(() => files.trim('a/b', [1])).toThrow('Invalid outbox key');
        await expect(files.trim(KEY, [0])).rejects.toThrow('Invalid segment list');
        await expect(files.append(KEY, [], true)).rejects.toThrow('Nothing to append');
    });
});

describe('the data folder', () => {
    it('is VRCX’s own, as main.js’s getVRCXPath gives it, never the Electron profile', () => {
        expect(vrcxDataPath('win32', { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' })).toBe(
            path.join('C:\\Users\\a\\AppData\\Roaming', 'VRCX')
        );
        expect(vrcxDataPath('linux', { HOME: '/home/a' })).toBe(path.join('/home/a/.config', 'VRCX'));
        expect(vrcxDataPath('linux', { HOME: '/home/a', XDG_CONFIG_HOME: '/cfg' })).toBe(path.join('/cfg', 'VRCX'));
        expect(vrcxDataPath('darwin', { HOME: '/Users/a' })).toBe(
            path.join('/Users/a', 'Library/Application Support/VRCX')
        );
        // The copy in main.js this mirrors: a change there must be made here too.
        const main = readFileSync(path.join(import.meta.dirname, '../../../vrcx/src-electron/main.js'), 'utf8');
        const getVRCXPath = /function getVRCXPath\(\) \{[\s\S]*?\n\}/.exec(main)?.[0] ?? '';
        expect(getVRCXPath).toContain("path.join(process.env.APPDATA, 'VRCX')");
        expect(getVRCXPath).toContain("'Library/Application Support/VRCX'");
        expect(getVRCXPath).toContain('process.env.XDG_CONFIG_HOME');
        expect(getVRCXPath).toContain("path.join(process.env.HOME, '.config')");
    });
});

describe('the files', () => {
    it('reads back what was appended, and appends of a later run go to a new segment', async () => {
        const files = createOutboxFiles({ root, fs: fsPromises });
        expect(await files.read(KEY)).toEqual({ segments: [] });
        expect(
            await files.append(
                KEY,
                [
                    { t: 'e', s: 'x', n: 1 },
                    { t: 'e', s: 'x', n: 2 }
                ],
                true
            )
        ).toMatchObject({ seq: 1 });
        await files.close();

        const again = createOutboxFiles({ root, fs: fsPromises });
        const { segments } = await again.read(KEY);
        expect(segments).toEqual([
            {
                seq: 1,
                bytes: expect.any(Number),
                records: [
                    { t: 'e', s: 'x', n: 1 },
                    { t: 'e', s: 'x', n: 2 }
                ],
                skipped: 0
            }
        ]);
        expect(await again.append(KEY, [{ t: 'e', s: 'x', n: 3 }], true)).toMatchObject({ seq: 2 });
        expect(segmentFiles()).toEqual(['00000001.seg', '00000002.seg']);
        await again.close();
    });

    it('skips a torn last line and a line whose checksum fails, and appends after them safely', async () => {
        const files = createOutboxFiles({ root, fs: fsPromises });
        await files.read(KEY);
        await files.append(
            KEY,
            [
                { t: 'e', s: 'x', n: 1 },
                { t: 'e', s: 'x', n: 2 }
            ],
            true
        );
        await files.close();
        const file = path.join(root, KEY, '00000001.seg');
        const text = readFileSync(file, 'utf8');
        // A flipped digit in the first line, and half a line torn by a crash.
        writeFileSync(file, text.replace('"n":1', '"n":7'));
        appendFileSync(file, encodeLine({ t: 'e', s: 'x', n: 3 }).slice(0, 12));

        const warn = vi.fn();
        const again = createOutboxFiles({ root, fs: fsPromises, warn });
        expect((await again.read(KEY)).segments[0]).toMatchObject({ records: [{ t: 'e', s: 'x', n: 2 }], skipped: 2 });
        await again.append(KEY, [{ t: 'e', s: 'x', n: 4 }], true);
        const { segments } = await again.read(KEY);
        expect(segments.map((segment) => segment.records)).toEqual([
            [{ t: 'e', s: 'x', n: 2 }],
            [{ t: 'e', s: 'x', n: 4 }]
        ]);
        // Only the damaged line before the end is reported; a torn last line is what a crash leaves.
        expect(warn.mock.calls.map(([message]) => message)).toEqual([
            `device outbox ${KEY} segment 1: line 1 is damaged and was skipped`,
            `device outbox ${KEY} segment 1: line 1 is damaged and was skipped`
        ]);
    });

    it('fsyncs a durable append before it resolves, and the rest in one batch about every 500 ms', async () => {
        const { fs, syncs } = countingFs();
        const files = createOutboxFiles({ root, fs, flushDelayMs: 40, platform: 'win32' });
        await files.read(KEY);
        await files.append(KEY, [{ t: 'e', s: 'x', n: 1 }], true);
        expect(syncs.count).toBe(1);
        await files.append(KEY, [{ t: 'e', s: 'x', n: 2 }], false);
        await files.append(KEY, [{ t: 'e', s: 'x', n: 3 }], false);
        expect(syncs.count).toBe(1);
        await vi.waitFor(() => expect(syncs.count).toBe(2));
        // A durable append with a batch pending syncs both at once.
        await files.append(KEY, [{ t: 'e', s: 'x', n: 4 }], false);
        await files.append(KEY, [{ t: 'e', s: 'x', n: 5 }], true);
        expect(syncs.count).toBe(3);
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(syncs.count).toBe(3);
        await files.close();
    });

    it('starts a new segment when one is full', async () => {
        const files = createOutboxFiles({ root, fs: fsPromises, segmentMaxBytes: 200 });
        await files.read(KEY);
        const seqs = [];
        for (let n = 1; n <= 8; n++) {
            seqs.push((await files.append(KEY, [{ t: 'e', s: 'x', n, pad: 'x'.repeat(40) }], false)).seq);
        }
        expect(new Set(seqs).size).toBeGreaterThan(1);
        expect(seqs).toEqual(seqs.toSorted((a, b) => a - b));
        await files.close();
        const { segments } = await createOutboxFiles({ root, fs: fsPromises }).read(KEY);
        expect(segments.flatMap((segment) => segment.records).map((record) => record.n)).toEqual([
            1, 2, 3, 4, 5, 6, 7, 8
        ]);
    });

    it('deletes whole segments, closing this run’s first so the next append starts another', async () => {
        const files = createOutboxFiles({ root, fs: fsPromises });
        await files.read(KEY);
        await files.append(KEY, [{ t: 'e', s: 'x', n: 1 }], true);
        await files.close();
        const again = createOutboxFiles({ root, fs: fsPromises });
        await again.read(KEY);
        await again.append(KEY, [{ t: 'e', s: 'x', n: 2 }], true);
        await again.trim(KEY, [1, 2]);
        expect(segmentFiles()).toEqual([]);
        expect(await again.append(KEY, [{ t: 'e', s: 'x', n: 3 }], true)).toMatchObject({ seq: 3 });
        expect(segmentFiles()).toEqual(['00000003.seg']);
        await again.close();
    });

    it('fsyncs the folder after creating it, starting a segment and deleting segments, except on Windows', async () => {
        const synced: string[] = [];
        const fs = {
            ...fsPromises,
            open: async (file: string, flags: string) => {
                if (flags === 'r') {
                    return {
                        sync: async () => void synced.push(path.relative(root, file.replace(/^\\\\\?\\/, '')) || '.'),
                        close: async () => undefined
                    };
                }
                return fsPromises.open(file, flags);
            }
        } as unknown as typeof fsPromises;
        const nested = createOutboxFiles({ root: path.join(root, 'deeper'), fs, platform: 'linux' });
        await nested.read(KEY);
        await nested.append(KEY, [{ t: 'e', s: 'x', n: 1 }], true);
        expect(synced).toEqual(['.', 'deeper', path.join('deeper', KEY)]);
        synced.length = 0;
        await nested.trim(KEY, [1]);
        expect(synced).toEqual([path.join('deeper', KEY)]);
        await nested.close();

        synced.length = 0;
        const windows = createOutboxFiles({ root, fs, platform: 'win32' });
        await windows.read(KEY);
        await windows.append(KEY, [{ t: 'e', s: 'x', n: 1 }], true);
        await windows.trim(KEY, [1]);
        expect(synced).toEqual([]);
        await windows.close();
    });

    it('moves to a new segment after a failed or short write, so no line joins torn bytes', async () => {
        let failure: 'throw' | 'short' | null = null;
        const fs = {
            ...fsPromises,
            open: async (...args: Parameters<typeof fsPromises.open>) => {
                const handle = await fsPromises.open(...args);
                const write = handle.write.bind(handle);
                handle.write = (async (buffer: Buffer) => {
                    if (failure === 'throw') {
                        failure = null;
                        await write(buffer.subarray(0, 7));
                        throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
                    }
                    if (failure === 'short') {
                        failure = null;
                        return write(buffer.subarray(0, 9));
                    }
                    return write(buffer);
                }) as typeof handle.write;
                return handle;
            }
        } as typeof fsPromises;
        const files = createOutboxFiles({ root, fs, platform: 'win32' });
        await files.read(KEY);
        await files.append(KEY, [{ t: 'e', s: 'x', n: 1 }], true);
        failure = 'throw';
        await expect(files.append(KEY, [{ t: 'e', s: 'x', n: 2 }], true)).rejects.toThrow('no space');
        expect(await files.append(KEY, [{ t: 'e', s: 'x', n: 3 }], true)).toMatchObject({ seq: 2 });
        failure = 'short';
        await expect(files.append(KEY, [{ t: 'e', s: 'x', n: 4 }], true)).rejects.toThrow('Short write');
        expect(await files.append(KEY, [{ t: 'e', s: 'x', n: 5 }], true)).toMatchObject({ seq: 3 });
        await files.close();

        const { segments } = await createOutboxFiles({ root, fs: fsPromises, warn: () => undefined }).read(KEY);
        expect(segments.map((segment) => segment.records.map((record) => record.n))).toEqual([[1], [3], [5]]);
        expect(segments.map((segment) => segment.skipped)).toEqual([1, 1, 0]);
    });

    it('takes only outbox records, and not too many at once', async () => {
        const files = createOutboxFiles({ root, fs: fsPromises });
        await files.read(KEY);
        await expect(files.append(KEY, [{ n: 1 }], true)).rejects.toThrow('Not an outbox record');
        await expect(files.append(KEY, [null], true)).rejects.toThrow('Not an outbox record');
        await expect(files.append(KEY, [[]], true)).rejects.toThrow('Not an outbox record');
        await expect(files.append(KEY, [{ t: 'e', s: 1 }], true)).rejects.toThrow('Not an outbox record');
        await expect(files.append(KEY, 'text', true)).rejects.toThrow('Nothing to append');
        const many = Array.from({ length: APPEND_MAX_RECORDS + 1 }, () => ({ t: 'e', s: 'x' }));
        await expect(files.append(KEY, many, true)).rejects.toThrow('Too many records');
        const large = [{ t: 's', s: 'x', carry: 'x'.repeat(APPEND_MAX_BYTES) }];
        await expect(files.append(KEY, large, true)).rejects.toThrow('Append too large');
        await files.close();
    });

    it('refuses an append before the outbox was read, so it cannot overwrite a segment it does not know', async () => {
        const files = createOutboxFiles({ root, fs: fsPromises });
        await expect(files.append(KEY, [{ t: 'e', s: 'x', n: 1 }], true)).rejects.toThrow(
            'Read the outbox before appending'
        );
    });
});
