/**
 * The sync hub: the one place the server publishes what clients must see,
 * and the fan-out of `/api/sync` (docs/architecture/sync-channel.md).
 *
 * Each replicated message gets the next `seq`, is serialised once and sent
 * as the same text to every session, and is kept in a replay buffer. A
 * client that reconnects with the hub's `epoch` and the last `seq` it saw is
 * sent exactly what it missed, or, if the buffer no longer holds all of it or
 * the replay would be too large, told to rebuild (`resumed: false`). Recovery
 * is whole or refused, never partial.
 */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

import { CLOSE_CODES, PROTOCOL } from '../../../shared/protocol/version.ts';
import { ClientSession, type SessionLimits, type SyncSocket } from './client-session.ts';
import { ReplayBuffer, type ReplayEntry, type ReplayLimits } from './replay-buffer.ts';

/** Message types that carry a `seq` and are kept for replay; `hb` is neither. */
const REPLICATED = new Set(['vrc', 'observed', 'row', 'changed', 'notification', 'notice', 'config']);

export type HubLimits = {
    buffer: Partial<ReplayLimits>;
    session: Partial<SessionLimits>;
    /** A resume whose replay is larger than this is refused: half the slow-consumer limit, so a resume cannot trip it. */
    maxResumeBytes: number;
};

/** A message without its `seq`; the hub assigns it. */
export type PublishMessage = { t: string; [key: string]: unknown };

export type ResumePlan = { kind: 'resume'; entries: ReplayEntry[] } | { kind: 'resync' };

export type SyncHub = ReturnType<typeof createSyncHub>;

export function createSyncHub({
    now = Date.now,
    randomEpoch = () => randomUUID().replaceAll('-', ''),
    limits = {},
    serverVersion = '0.0',
    serverName = hostname()
}: {
    now?: () => number;
    randomEpoch?: () => string;
    limits?: Partial<HubLimits>;
    /** The server's MAJOR.MINOR, sent in every `hello`. */
    serverVersion?: string;
    serverName?: string;
} = {}) {
    let epoch = randomEpoch().slice(0, 64);
    const maxResumeBytes = limits.maxResumeBytes ?? 4 * 1024 * 1024;
    const buffer = new ReplayBuffer({ limits: limits.buffer, now });
    const sessions = new Set<ClientSession>();
    let lastSeq = 0;
    /** Resumes answered with a rebuild because the replay was over `maxResumeBytes`. */
    let resumesRefusedForSize = 0;
    /** When the server's VRChat pipeline last sent a frame (`now()`), or null before the first. */
    let lastPipelineFrameAt: number | null = null;

    function resumePlan(clientEpoch: string | undefined, after: number | undefined): ResumePlan {
        if (clientEpoch !== epoch || after === undefined) {
            return { kind: 'resync' };
        }
        const entries = buffer.slice(after);
        if (entries === null) {
            return { kind: 'resync' };
        }
        let bytes = 0;
        for (const entry of entries) {
            bytes += entry.bytes;
        }
        if (bytes > maxResumeBytes) {
            resumesRefusedForSize += 1;
            return { kind: 'resync' };
        }
        return { kind: 'resume', entries };
    }

    /**
     * Sends to every session. A replicated message gets the next `seq` and is kept for replay.
     *
     * @returns The `seq` given, or null for an unsequenced message
     */
    function publish(message: PublishMessage): number | null {
        if (!REPLICATED.has(message.t)) {
            const text = JSON.stringify(message);
            for (const session of sessions) {
                session.send(text);
            }
            return null;
        }
        const seq = lastSeq + 1;
        lastSeq = seq;
        const text = JSON.stringify({ ...message, seq });
        const entry = { seq, text, bytes: Buffer.byteLength(text), at: now() };
        buffer.append(entry);
        for (const session of sessions) {
            session.send(entry.text, entry.bytes);
        }
        return seq;
    }

    /**
     * Starts a session on an accepted socket: replaces an older connection
     * with the same client id, sends `hello` and, when the client can resume,
     * what it missed.
     */
    function connect(
        socket: SyncSocket,
        query: { client: string; epoch?: string; after?: number },
        session: { jti?: string | null } = {}
    ): ClientSession {
        for (const existing of sessions) {
            if (existing.clientId === query.client) {
                existing.close(CLOSE_CODES.replaced, 'Replaced by a newer connection');
            }
        }
        const plan = resumePlan(query.epoch, query.after);
        const hello = JSON.stringify({
            t: 'hello',
            protocol: PROTOCOL,
            serverVersion,
            epoch,
            seq: lastSeq,
            resumed: plan.kind === 'resume',
            server: serverName
        });
        const clientSession = new ClientSession({
            socket,
            clientId: query.client,
            jti: session.jti ?? null,
            hello,
            replay: plan.kind === 'resume' ? plan.entries : [],
            lastSeq: () => lastSeq,
            limits: limits.session,
            onClose: (closed) => sessions.delete(closed)
        });
        if (!clientSession.closed) {
            sessions.add(clientSession);
        }
        return clientSession;
    }

    /** Closes the sessions `matches` picks, such as those of a session that ended. */
    function closeWhere(matches: (session: ClientSession) => boolean, code: number, reason = '') {
        for (const session of sessions) {
            if (matches(session)) {
                session.close(code, reason);
            }
        }
    }

    function closeAll(code: number, reason = '') {
        for (const session of sessions) {
            session.close(code, reason);
        }
    }

    /**
     * Starts a new epoch after the server's VRChat account changed without a restart: every replayable
     * message so far belongs to the old account, so it is dropped, numbering starts again, and every
     * connected client is closed to reconnect and rebuild in the new epoch.
     */
    function rotateEpoch(reason = 'Account changed'): string {
        epoch = randomEpoch().slice(0, 64);
        lastSeq = 0;
        buffer.clear();
        closeAll(CLOSE_CODES.accountSwitched, reason);
        return epoch;
    }

    /** Called by the pipeline tap for every frame, relayed or not, so health can tell a quiet pipeline from a dead one. */
    function notePipelineFrame() {
        lastPipelineFrameAt = now();
    }

    function stats() {
        const byJti = new Map<string, number>();
        const clients: { clientId: string; jti: string | null; bufferedAmount: number; lastPongAt: number | null }[] =
            [];
        for (const session of sessions) {
            // A refresh moves a socket to the new session's id (http-server.ts), so the socket's tag wins.
            const jti: string | null = (session.socket as any).sessionJti ?? session.jti;
            if (jti) {
                byJti.set(jti, (byJti.get(jti) ?? 0) + 1);
            }
            clients.push({
                clientId: session.clientId,
                jti,
                bufferedAmount: session.socket.bufferedAmount,
                lastPongAt: session.lastPongAt
            });
        }
        return {
            epoch,
            seq: lastSeq,
            sessions: sessions.size,
            byJti,
            clients,
            buffer: { size: buffer.size, bytes: buffer.bytes, firstSeq: buffer.firstSeq },
            resumesRefusedForSize,
            lastPipelineFrameAt
        };
    }

    return {
        get epoch() {
            return epoch;
        },
        publish,
        connect,
        resumePlan,
        rotateEpoch,
        closeAll,
        closeWhere,
        stats,
        notePipelineFrame
    };
}
