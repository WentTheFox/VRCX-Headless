/**
 * The commit gate on a scratch database with the writer worker: a stored row
 * is published once as `row`, a write a row cannot carry as `changed`, and
 * nothing is published for a write that was not stored, including a client's
 * write whose request record or `COMMIT` fails after the method returned.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { encodeRpcValue } from '../../shared/protocol/codec.ts';
import { createChangedPublisher } from '../src/commit/changed.ts';
import { changedBy, currentIngestContext, type GateMessage } from '../src/commit/gate.ts';
import { migrate, openDatabase, type DatabaseHandle } from '../src/db/database.ts';
import type { WriterClient } from '../src/db/writer-client.ts';
import { runAsRpcClient } from '../src/rpc-caller.ts';
import { dispatchRpc } from '../src/rpc.ts';

/** The worker the database opens, so a test can hold back its replies. */
const opened: { writer?: WriterClient } = {};

vi.mock('../src/db/writer-client.ts', async (importOriginal) => {
    const original = await importOriginal<typeof import('../src/db/writer-client.ts')>();
    return {
        ...original,
        startWriterWorker: async (...args: Parameters<typeof original.startWriterWorker>) => {
            const writer = await original.startWriterWorker(...args);
            opened.writer = writer;
            return writer;
        }
    };
});

const USER_ID = 'usr_12345678-1234-1234-1234-123456789abc';
const CLIENT = 'client-aaaaaaaa';

let dir: string;
let handle: DatabaseHandle;
const published: GateMessage[] = [];

const rows = () => published.filter((message) => message.t === 'row');
const changes = () => published.filter((message) => message.t === 'changed');

let stamp = 0;
/** A distinct `created_at`, so `INSERT OR IGNORE` never collapses two tests' rows. */
const createdAt = () => new Date(Date.UTC(2026, 0, 1, 0, 0, stamp++)).toJSON();

function eventEntry(data = 'fixture') {
    return { created_at: createdAt(), data };
}

function gpsEntry(location: string) {
    return {
        created_at: createdAt(),
        userId: USER_ID,
        displayName: 'Gate',
        location,
        previousLocation: '',
        worldName: 'World',
        groupName: '',
        time: 0
    };
}

const count = async (sql: string) => (await handle.sql.Execute(sql))[0][0];

/** A client's call over RPC, recording the request in the write's transaction as the HTTP layer does. */
function rpc(method: string, args: unknown[], record: (reply: unknown) => Promise<void> = async () => {}) {
    return runAsRpcClient(CLIENT, () =>
        dispatchRpc(
            handle,
            { target: 'db', method, args: encodeRpcValue(args) },
            { getCurrentUser: () => ({ id: USER_ID }), recordInTransaction: record }
        )
    );
}

beforeAll(async () => {
    dir = mkdtempSync(path.join(tmpdir(), 'vrcx-commit-gate-'));
    handle = await openDatabase({
        databasePath: path.join(dir, 'VRCX.sqlite3'),
        create: true,
        connection: 'worker',
        publish: (message) => published.push(message)
    });
    await migrate(handle, { userId: USER_ID });
});

afterEach(() => {
    vi.restoreAllMocks();
    published.length = 0;
});

afterAll(async () => {
    await handle?.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('row', () => {
    it('is published once per insert, under the set the manifest names', async () => {
        const entry = eventEntry('one row');
        const row = await handle.database.addGamelogEventToDatabase(entry);
        await vi.waitFor(() => expect(rows()).toHaveLength(1));
        expect(row).toEqual({ ...entry, rowId: expect.any(Number) });
        expect(rows()).toEqual([{ t: 'row', set: 'gamelog.event', rows: [row] }]);
    });

    it('is published for a feed write too', async () => {
        const row = await handle.database.addGPSToDatabase(gpsEntry('wrld_gate:1'));
        await vi.waitFor(() => expect(rows()).toEqual([{ t: 'row', set: 'feed.gps', rows: [row] }]));
    });

    it('is not published when the insert returns no row', async () => {
        const entry = eventEntry('twice');
        await handle.database.addGamelogEventToDatabase(entry);
        await vi.waitFor(() => expect(rows()).toHaveLength(1));
        // The same row again: `INSERT OR IGNORE` stores nothing.
        expect(await handle.database.addGamelogEventToDatabase(entry)).toBeUndefined();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(rows()).toHaveLength(1);
    });

    it('is not published when the insert throws', async () => {
        await handle.sql.ExecuteNonQuery('ALTER TABLE gamelog_event RENAME TO gamelog_event_away');
        try {
            await expect(handle.database.addGamelogEventToDatabase(eventEntry())).rejects.toThrow(/no such table/);
        } finally {
            await handle.sql.ExecuteNonQuery('ALTER TABLE gamelog_event_away RENAME TO gamelog_event');
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(rows()).toEqual([]);
    });

    it('carries the bulk join/leave write as one message, with no message per row', async () => {
        const entry = (userId: string) => ({
            created_at: createdAt(),
            type: 'OnPlayerJoined',
            displayName: userId,
            location: 'wrld_gate:2',
            userId,
            time: 0
        });
        const written = await handle.database.addGamelogJoinLeaveBulk([entry('usr_a'), entry('usr_b')]);
        expect(written).toHaveLength(2);
        await vi.waitFor(() => expect(rows()).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(rows()).toEqual([{ t: 'row', set: 'gamelog.joinLeave', rows: written }]);
    });

    it('is published once for a duplicate that feed-dedup collapses', async () => {
        const entry = gpsEntry('wrld_dedup:1');
        const first = await handle.database.addGPSToDatabase(entry);
        // The same event, reported by a client a moment later.
        const second = await runAsRpcClient(CLIENT, () =>
            handle.database.addGPSToDatabase({
                ...entry,
                created_at: new Date(Date.parse(entry.created_at) + 500).toJSON()
            })
        );
        expect(second.rowId).toBe(first.rowId);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(rows()).toEqual([{ t: 'row', set: 'feed.gps', rows: [first] }]);
    });
});

describe("a client's write over RPC", () => {
    it('publishes its row after the commit', async () => {
        const entry = eventEntry('over rpc');
        const reply = await rpc('addGamelogEventToDatabase', [entry]);
        expect(reply).toEqual({ ok: true, result: { ...entry, rowId: expect.any(Number) } });
        expect(rows()).toEqual([{ t: 'row', set: 'gamelog.event', rows: [reply.result] }]);
    });

    it('publishes only the columns the table stores, whatever else the client sent', async () => {
        const entry = { ...eventEntry('extra keys'), type: 'Event', secret: 'for this client only' };
        const reply = await rpc('addGamelogEventToDatabase', [entry]);
        expect(reply.result.secret).toBe('for this client only');
        expect(rows()).toEqual([
            {
                t: 'row',
                set: 'gamelog.event',
                rows: [{ created_at: entry.created_at, data: 'extra keys', type: 'Event', rowId: reply.result.rowId }]
            }
        ]);
    });

    it('publishes nothing, and stores nothing, when its request record fails', async () => {
        const entry = eventEntry('record fails');
        const reply = await rpc('addGamelogEventToDatabase', [entry], async () => {
            throw new Error('the request record could not be stored');
        });
        expect(reply).toEqual({ ok: false, error: 'the request record could not be stored' });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(rows()).toEqual([]);
        expect(await count(`SELECT count(*) FROM gamelog_event WHERE data = 'record fails'`)).toBe(0);
    });

    it('publishes nothing, and stores nothing, when its COMMIT fails', async () => {
        await handle.sql.ExecuteNonQuery('PRAGMA foreign_keys = ON');
        await handle.sql.ExecuteNonQuery(
            'CREATE TABLE gate_child (parent INTEGER REFERENCES gamelog_event (id) DEFERRABLE INITIALLY DEFERRED)'
        );
        // Checked only at the COMMIT: a deferred reference to a row that does not exist.
        await handle.sql.ExecuteNonQuery(
            "CREATE TRIGGER gate_commit_fails AFTER INSERT ON gamelog_event WHEN NEW.data = 'commit fails' " +
                'BEGIN INSERT INTO gate_child (parent) VALUES (-1); END'
        );
        try {
            const reply = await rpc('addGamelogEventToDatabase', [eventEntry('commit fails')]);
            expect(reply).toEqual({ ok: false, error: expect.stringMatching(/FOREIGN KEY constraint failed/) });
        } finally {
            await handle.sql.ExecuteNonQuery('DROP TRIGGER gate_commit_fails');
            await handle.sql.ExecuteNonQuery('DROP TABLE gate_child');
            await handle.sql.ExecuteNonQuery('PRAGMA foreign_keys = OFF');
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(rows()).toEqual([]);
        expect(await count(`SELECT count(*) FROM gamelog_event WHERE data = 'commit fails'`)).toBe(0);
    });

    it('publishes nothing until the worker has answered its COMMIT', async () => {
        const writer = opened.writer;
        let release: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const post = writer.post.bind(writer);
        const posted = vi.spyOn(writer, 'post').mockImplementation((call) =>
            call.kind === 'statement' && call.sql === 'COMMIT'
                ? post(call).then(async (reply) => {
                      await held;
                      return reply;
                  })
                : post(call)
        );
        const reply = rpc('addGamelogEventToDatabase', [eventEntry('held commit')]);
        await vi.waitFor(() => expect(posted).toHaveBeenCalledWith(expect.objectContaining({ sql: 'COMMIT' })));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(rows()).toEqual([]);
        release();
        expect((await reply).ok).toBe(true);
        expect(rows()).toHaveLength(1);
    });

    it('publishes no changed for a write that rolls back, and one naming the client for a write that commits', async () => {
        const row = await handle.database.addGamelogVideoPlayToDatabase({
            created_at: createdAt(),
            videoUrl: 'https://example.invalid/v',
            videoName: '',
            videoId: '',
            location: 'wrld_gate:3',
            displayName: 'Gate',
            userId: USER_ID
        });
        await vi.waitFor(() => expect(rows()).toHaveLength(1));
        published.length = 0;

        const failed = await rpc('updateGamelogVideoPlayName', [row.rowId, 'rolled back'], async () => {
            throw new Error('the request record could not be stored');
        });
        expect(failed.ok).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(changes()).toEqual([]);

        expect((await rpc('updateGamelogVideoPlayName', [row.rowId, 'stored'])).ok).toBe(true);
        await vi.waitFor(() => expect(changes()).toEqual([{ t: 'changed', set: 'gamelog', by: CLIENT }]), {
            timeout: 2000
        });
    });
});

describe('changed', () => {
    it("is published for a friend-log write, with no client for the server's own", async () => {
        await handle.database.addFriendLogHistory({
            created_at: createdAt(),
            type: 'Friend',
            userId: 'usr_friend-log',
            displayName: 'Friend'
        });
        await vi.waitFor(() => expect(changes()).toEqual([{ t: 'changed', set: 'friendLog', by: null }]), {
            timeout: 2000
        });
    });
});

describe('the changed coalescer', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    function coalescer() {
        const sent: unknown[] = [];
        return { sent, changed: createChangedPublisher((message) => sent.push(message), { windowMs: 1000 }) };
    }

    it('sends the first change at once and merges the rest of the second into one message', () => {
        vi.useFakeTimers();
        const { sent, changed } = coalescer();
        changed.publishChanged('friendLog', 'client-a');
        expect(sent).toEqual([{ t: 'changed', set: 'friendLog', by: 'client-a' }]);
        changed.publishChanged('friendLog', 'client-b');
        changed.publishChanged('friendLog', 'client-b');
        expect(sent).toHaveLength(1);
        vi.advanceTimersByTime(1000);
        expect(sent).toEqual([
            { t: 'changed', set: 'friendLog', by: 'client-a' },
            { t: 'changed', set: 'friendLog', by: 'client-b' }
        ]);
        // The trailing message opened another window: nothing more until it ends quietly.
        vi.advanceTimersByTime(1000);
        expect(sent).toHaveLength(2);
        changed.publishChanged('friendLog', null);
        expect(sent).toHaveLength(3);
        changed.stop();
    });

    it('keeps by only when every merged change came from the same client', () => {
        vi.useFakeTimers();
        const { sent, changed } = coalescer();
        changed.publishChanged('gamelog', null);
        changed.publishChanged('gamelog', 'client-a');
        changed.publishChanged('gamelog', 'client-b');
        changed.publishChanged('gamelog', 'client-a');
        vi.advanceTimersByTime(1000);
        expect(sent.at(-1)).toEqual({ t: 'changed', set: 'gamelog', by: null });
        changed.stop();
    });

    it('coalesces each set on its own', () => {
        vi.useFakeTimers();
        const { sent, changed } = coalescer();
        changed.publishChanged('gamelog', 'client-a');
        changed.publishChanged('friendLog', 'client-a');
        expect(sent).toHaveLength(2);
        changed.stop();
    });

    it('drops what is waiting once stopped', () => {
        vi.useFakeTimers();
        const { sent, changed } = coalescer();
        changed.publishChanged('gamelog', null);
        changed.publishChanged('gamelog', null);
        changed.stop();
        vi.advanceTimersByTime(5000);
        expect(sent).toHaveLength(1);
    });
});

describe('the caller a change is credited to', () => {
    it('is the client id for a client, and null for the server or an unnamed client', () => {
        expect(changedBy('client:abcdefgh')).toBe('abcdefgh');
        expect(changedBy('server')).toBeNull();
        expect(changedBy('client')).toBeNull();
        expect(runAsRpcClient(CLIENT, () => changedBy())).toBe(CLIENT);
    });

    it('has no ingest context while the server ingests no device lines', () => {
        expect(currentIngestContext()).toBeNull();
    });
});
