/**
 * Write-ahead log checkpoints on a timer, for the long-running server.
 *
 * SQLite already checkpoints inside the writer every 1,000 pages
 * (`wal_autocheckpoint`), so these matter for a quiet server, whose last
 * writes would otherwise sit in the log until the next busy spell:
 *
 * - `PASSIVE` every few minutes copies what it can without waiting for anyone.
 * - `TRUNCATE` every hour also empties the log file. It needs every other connection out of the way, so it waits only
 *   briefly for them, and is skipped while a transaction is open: a busy database means "not this time".
 *
 * Both run in the background lane, as statements of their own, under the
 * gateway's rules, and stop once the gateway stops accepting statements.
 */
import { clearInterval, setInterval } from 'node:timers';

import { log } from '../log.ts';
import { ShutdownError, type Gateway } from './gateway.ts';
import { runAsSeparateCaller } from './scopes.ts';

export const CHECKPOINT_PASSIVE_MS = 5 * 60_000;
export const CHECKPOINT_TRUNCATE_MS = 60 * 60_000;
/** How long a `TRUNCATE` checkpoint waits for other connections, instead of the usual 5 s. */
export const CHECKPOINT_TRUNCATE_BUSY_TIMEOUT_MS = 1000;

/** What one checkpoint did: `skipped` when a transaction was open, `busy` when others were in its way. */
export type CheckpointOutcome = 'done' | 'busy' | 'skipped' | 'stopped' | 'failed';

export type Checkpoints = {
    /** Runs a `PASSIVE` checkpoint now; the timer calls this. */
    passive(): Promise<CheckpointOutcome>;
    /** Runs a `TRUNCATE` checkpoint now; the timer calls this. */
    truncate(): Promise<CheckpointOutcome>;
    stop(): void;
};

export function startCheckpoints(
    gateway: Gateway,
    {
        passiveMs = CHECKPOINT_PASSIVE_MS,
        truncateMs = CHECKPOINT_TRUNCATE_MS,
        truncateBusyTimeoutMs = CHECKPOINT_TRUNCATE_BUSY_TIMEOUT_MS
    }: { passiveMs?: number; truncateMs?: number; truncateBusyTimeoutMs?: number } = {}
): Checkpoints {
    const timers: ReturnType<typeof setInterval>[] = [];
    let stopped = false;
    /** One at a time: the same kind still waiting is joined, not repeated. */
    let running: Promise<CheckpointOutcome> | null = null;
    let runningMode: 'PASSIVE' | 'TRUNCATE' | null = null;

    const stop = () => {
        stopped = true;
        for (const timer of timers) {
            clearInterval(timer);
        }
        timers.length = 0;
    };

    const run = (mode: 'PASSIVE' | 'TRUNCATE'): Promise<CheckpointOutcome> => {
        if (stopped || !gateway.accepting) {
            stop();
            return Promise.resolve('stopped');
        }
        if (running !== null) {
            // A TRUNCATE also empties the log, which a PASSIVE does not: it runs after, not instead.
            return mode === runningMode || mode === 'PASSIVE' ? running : running.then(() => run(mode));
        }
        if (mode === 'TRUNCATE' && gateway.inTransaction) {
            log.debug('Skipped a TRUNCATE checkpoint: a transaction is open');
            return Promise.resolve('skipped');
        }
        const options = mode === 'TRUNCATE' ? { busyTimeoutMs: truncateBusyTimeoutMs } : {};
        running = runAsSeparateCaller(() => gateway.checkpoint(mode, options), { lane: 'background' }).then(
            ({ busy }): CheckpointOutcome => {
                if (busy) {
                    log.debug(`Skipped a ${mode} checkpoint this time: other connections were in its way`);
                    return 'busy';
                }
                return 'done';
            },
            (err): CheckpointOutcome => {
                if (err instanceof ShutdownError) {
                    stop();
                    return 'stopped';
                }
                const message = err instanceof Error ? err.message : String(err);
                // A lock held elsewhere is the same "not this time" as a busy result.
                if (/database is locked|SQLITE_BUSY/i.test(message)) {
                    log.debug(`Skipped a ${mode} checkpoint this time`, { message });
                    return 'busy';
                }
                log.warn(`A ${mode} checkpoint failed`, { message });
                return 'failed';
            }
        );
        runningMode = mode;
        const current = running;
        void current.finally(() => {
            if (running === current) {
                running = null;
                runningMode = null;
            }
        });
        return current;
    };

    timers.push(setInterval(() => void run('PASSIVE'), passiveMs).unref());
    timers.push(setInterval(() => void run('TRUNCATE'), truncateMs).unref());

    return { passive: () => run('PASSIVE'), truncate: () => run('TRUNCATE'), stop };
}
