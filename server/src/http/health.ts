/**
 * What `GET /api/health` reports and `serve` logs once a minute: how long the
 * event loop is held, who is on the sync channel and how far behind, the
 * database gateway's queue, whether the server is signed in to VRChat and
 * hearing from it, and the warnings an operator should act on.
 */
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { clearInterval, setInterval } from 'node:timers';

import { PROTOCOL } from '../../../shared/protocol/version.ts';
import type { GatewayFigures } from '../db/gateway-stats.ts';
import type { DeviceHealth, SeatHealth } from '../device/channel.ts';
import type { DryRunCounts } from '../ingest/dry-run.ts';
import { log } from '../log.ts';
import { isPrimaryPasswordStored } from '../rpc-access.ts';
import type { SyncHub } from '../sync/hub.ts';
import { ignoredUpdateRepo } from '../update-release.ts';

/** How often the event-loop figures start afresh, so a block an hour ago does not hide today's. */
const RESET_MS = 60_000;

const nsToMs = (ns: number) => Math.round(ns / 1e4) / 100;

type Histogram = Pick<
    ReturnType<typeof monitorEventLoopDelay>,
    'enable' | 'disable' | 'reset' | 'count' | 'max' | 'percentile'
>;

/**
 * Event-loop delay over the current minute, in milliseconds, and the longest
 * block since the log last asked. The histogram resets on its own minute, out
 * of step with the log, so what it held at a reset is carried over for the log.
 */
export class EventLoopDelay {
    #histogram: Histogram | null = null;
    #resetTimer: ReturnType<typeof setInterval> | null = null;
    #createHistogram: () => Histogram;
    /** The longest block from histograms reset since the log last asked, in nanoseconds. */
    #carriedMaxNs = 0;
    /** The histogram's maximum the log has already seen; only a larger one is a new block. */
    #loggedMaxNs = 0;

    constructor({
        createHistogram = () => monitorEventLoopDelay({ resolution: 10 })
    }: { createHistogram?: () => Histogram } = {}) {
        this.#createHistogram = createHistogram;
    }

    /** Starts measuring; the timer does not keep the process alive. */
    start() {
        if (this.#histogram !== null) {
            return;
        }
        this.#histogram = this.#createHistogram();
        this.#histogram.enable();
        this.#resetTimer = setInterval(() => this.reset(), RESET_MS);
        this.#resetTimer.unref();
    }

    /** Starts the minute afresh, keeping a block the log has not seen. Public for tests; runs every minute once started. */
    reset() {
        const histogram = this.#histogram;
        if (histogram === null) {
            return;
        }
        const max = histogram.count > 0 ? histogram.max : 0;
        if (max > this.#loggedMaxNs) {
            this.#carriedMaxNs = Math.max(this.#carriedMaxNs, max);
        }
        this.#loggedMaxNs = 0;
        histogram.reset();
    }

    /** The longest block since the last call, in milliseconds, for the once-a-minute log. */
    takeMaxSinceLastLog(): number {
        const histogram = this.#histogram;
        const current = histogram !== null && histogram.count > 0 ? histogram.max : 0;
        const fresh = current > this.#loggedMaxNs ? current : 0;
        const max = Math.max(this.#carriedMaxNs, fresh);
        this.#carriedMaxNs = 0;
        this.#loggedMaxNs = Math.max(this.#loggedMaxNs, current);
        return nsToMs(max);
    }

    stop() {
        if (this.#resetTimer !== null) {
            clearInterval(this.#resetTimer);
            this.#resetTimer = null;
        }
        this.#histogram?.disable();
        this.#histogram = null;
    }

    figures(): { p50Ms: number; p99Ms: number; maxMs: number } {
        const histogram = this.#histogram;
        if (histogram === null || histogram.count === 0) {
            return { p50Ms: 0, p99Ms: 0, maxMs: 0 };
        }
        return {
            p50Ms: nsToMs(histogram.percentile(50)),
            p99Ms: nsToMs(histogram.percentile(99)),
            maxMs: nsToMs(histogram.max)
        };
    }
}

export type HealthDeps = {
    loop: EventLoopDelay;
    hub?: SyncHub | null;
    /** The database gateway's figures, or null when the database runs on the main thread or is not open yet. */
    gateway?: () => GatewayFigures | null;
    /** Client requests running now. */
    requestsInFlight?: () => number;
    signedIn?: () => boolean;
    configRepository?: Record<string, any> | null;
    serverVersion: string;
    /** The desktops and the game seat. */
    devices?: () => Promise<{ devices: DeviceHealth[]; seat: SeatHealth; dryRun?: DryRunCounts | null }>;
    now?: () => number;
};

export type Health = Awaited<ReturnType<typeof collectHealth>>;

/** Only the start of a session id: enough to tell sessions apart, too little to be one. */
const JTI_PREFIX_LENGTH = 8;

async function collectWarnings(configRepository: Record<string, any> | null | undefined): Promise<string[]> {
    if (!configRepository) {
        return [];
    }
    const warnings: string[] = [];
    if (await isPrimaryPasswordStored(configRepository).catch(() => false)) {
        warnings.push('enablePrimaryPassword is on in this database: saved logins are not used');
    }
    const ignored = await ignoredUpdateRepo(configRepository as any).catch(() => null);
    if (ignored) {
        warnings.push(
            `The update repository stored in Settings (${ignored}) is not followed; VRCX_UPDATE_REPO chooses it`
        );
    }
    return warnings;
}

/** The device section, or an empty one when it cannot be read: health still answers. */
async function collectDevices(
    deps: HealthDeps
): Promise<{ devices: DeviceHealth[]; seat: SeatHealth | null; dryRun: DryRunCounts | null }> {
    if (!deps.devices) {
        return { devices: [], seat: null, dryRun: null };
    }
    try {
        const { devices, seat, dryRun } = await deps.devices();
        return { devices, seat, dryRun: dryRun ?? null };
    } catch (err) {
        log.warn('Device health not collected', { message: err instanceof Error ? err.message : String(err) });
        return { devices: [], seat: null, dryRun: null };
    }
}

export async function collectHealth(deps: HealthDeps) {
    const now = deps.now ?? Date.now;
    const at = now();
    const hub = deps.hub?.stats() ?? null;
    const epoch = deps.hub?.epoch ?? null;
    const gateway = deps.gateway?.() ?? null;
    const memory = process.memoryUsage();
    const { devices, seat, dryRun } = await collectDevices(deps);
    return {
        protocol: PROTOCOL,
        serverVersion: deps.serverVersion,
        eventLoop: deps.loop.figures(),
        sync: {
            /** The hub's epoch: a client resumes only within it. */
            epoch,
            clients: (hub?.clients ?? []).map((client) => ({
                clientId: client.clientId,
                session: client.jti === null ? null : client.jti.slice(0, JTI_PREFIX_LENGTH),
                bufferedAmount: client.bufferedAmount,
                lastPongAgeMs: client.lastPongAt === null ? null : at - client.lastPongAt
            })),
            replay: {
                firstSeq: hub?.buffer.firstSeq ?? null,
                lastSeq: hub?.seq ?? 0,
                bytes: hub?.buffer.bytes ?? 0
            },
            resumesRefusedForSize: hub?.resumesRefusedForSize ?? 0
        },
        database:
            gateway === null
                ? null
                : {
                      queueDepth: gateway.queueDepth,
                      inFlight: gateway.inFlight,
                      longestBlockMs: {
                          interactive: gateway.lanes.interactive.maxBlockMs,
                          background: gateway.lanes.background.maxBlockMs
                      }
                  },
        requestsInFlight: deps.requestsInFlight?.() ?? 0,
        vrchat: {
            signedIn: deps.signedIn?.() ?? false,
            lastPipelineFrameAgeMs: hub?.lastPipelineFrameAt == null ? null : at - hub.lastPipelineFrameAt
        },
        // A browser sees these; only a desktop can release the seat or forget a device.
        devices,
        seat,
        /** The dry run of device ingest: rows matched with the desktop's, and the differences */
        dryRun,
        warnings: await collectWarnings(deps.configRepository),
        memory: { rss: memory.rss, heapUsed: memory.heapUsed, heapTotal: memory.heapTotal }
    };
}

/**
 * The once-a-minute log line's figures: the counts, not the per-client list.
 *
 * @param loopMaxSinceLastLogMs The longest block since the previous line, so a stall between lines is never missed
 */
export function healthLogFields(health: Health, loopMaxSinceLastLogMs: number) {
    return {
        loopP99Ms: health.eventLoop.p99Ms,
        loopMaxMs: loopMaxSinceLastLogMs,
        syncClients: health.sync.clients.length,
        seq: health.sync.replay.lastSeq,
        replayBytes: health.sync.replay.bytes,
        resumesRefusedForSize: health.sync.resumesRefusedForSize,
        dbQueue: health.database?.queueDepth ?? null,
        dbInFlight: health.database?.inFlight ?? null,
        requestsInFlight: health.requestsInFlight,
        signedIn: health.vrchat.signedIn,
        lastPipelineFrameAgeMs: health.vrchat.lastPipelineFrameAgeMs,
        rssMb: Math.round(health.memory.rss / 1024 / 1024),
        warnings: health.warnings.length
    };
}
