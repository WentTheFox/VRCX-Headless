/**
 * The four routes of the device channel: `POST /api/device/hello`, `events`,
 * `release-seat` and `forget`.
 *
 * Desktop sessions only. They read the session from `Authorization: Bearer`
 * and never from the cookie, and a request that carries the session cookie
 * without that header is refused with 403 before its body is read. A web page
 * can then neither register a device, take or release the seat, forget a
 * device, nor inject game-log lines; it sees the devices in `/api/health`.
 * This holds because `/api/session/refresh`, which hands out a bearer token,
 * also takes only the header, so a browser cannot trade its cookie for one.
 */
import type http from 'node:http';

import type { z } from 'zod/v4';

import { DeviceBatch, DeviceHello, ForgetDevice, ReleaseSeat } from '../../../shared/protocol/device.ts';
import { readBearerToken, readSessionCookie, validateSession } from '../http-auth.ts';
import type { DeviceChannel } from './channel.ts';

export const DEVICE_ROUTE_PREFIX = '/api/device/';

export type RouteReply = { status: number; body: unknown };

export type DeviceRouteDeps = {
    handle: import('../db/database.ts').DatabaseHandle;
    channel: DeviceChannel;
    /** Reads the request's JSON body; throws for one that is too large or not JSON. */
    readBody: () => Promise<unknown>;
};

export function isDeviceRoute(pathname: string): boolean {
    return pathname.startsWith(DEVICE_ROUTE_PREFIX);
}

const ROUTES: Record<string, { schema: z.ZodType; run: (channel: DeviceChannel, body: any) => Promise<RouteReply> }> = {
    hello: { schema: DeviceHello, run: (channel, body) => channel.hello(body) },
    events: { schema: DeviceBatch, run: (channel, body) => channel.events(body) },
    'release-seat': {
        schema: ReleaseSeat,
        run: async (channel, body) => ({ status: 200, body: await channel.releaseSeat(body.deviceId) })
    },
    forget: {
        schema: ForgetDevice,
        run: async (channel, body) => ({ status: 200, body: await channel.forget(body.deviceId) })
    }
};

/** A short account of why a body does not match its schema. */
function describeIssues(error: z.ZodError): string {
    return error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '(body)'}: ${issue.message}`)
        .join('; ');
}

/**
 * Answers a request under `/api/device/`.
 *
 * A route takes the device id from its body, and is not bound to the session
 * that sent it: any desktop session may post `events`, `forget` or
 * `release-seat` for any device. That holds because every session on a server
 * is its one owner's (TOTP sign-in), and a browser's cookie session is
 * refused here. A server with several users would need each device bound to
 * the session that first said hello for it.
 */
export async function handleDeviceRoute(
    req: http.IncomingMessage,
    url: URL,
    deps: DeviceRouteDeps
): Promise<RouteReply> {
    const route = Object.hasOwn(ROUTES, url.pathname.slice(DEVICE_ROUTE_PREFIX.length))
        ? ROUTES[url.pathname.slice(DEVICE_ROUTE_PREFIX.length)]
        : undefined;
    if (route === undefined || req.method !== 'POST') {
        return { status: 404, body: { ok: false, error: 'Not found' } };
    }
    const token = readBearerToken(req);
    if (token === undefined && readSessionCookie(req.headers.cookie) !== undefined) {
        return { status: 403, body: { ok: false, error: 'The device channel takes a desktop session only' } };
    }
    if (!(await validateSession(deps.handle, token))) {
        return { status: 401, body: { ok: false, error: 'Not authenticated' } };
    }
    let raw: unknown;
    try {
        raw = await deps.readBody();
    } catch (err) {
        // Too large is answered by the server's own handler.
        if ((err as { statusCode?: number }).statusCode === 413) {
            throw err;
        }
        return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : 'Invalid body' } };
    }
    const parsed = route.schema.safeParse(raw);
    if (!parsed.success) {
        return { status: 400, body: { ok: false, error: describeIssues(parsed.error) } };
    }
    return route.run(deps.channel, parsed.data);
}
