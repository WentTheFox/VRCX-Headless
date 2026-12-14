/**
 * The protocol number both sides of `/api/sync` announce, the close codes the
 * server ends a sync connection with, and the MAJOR.MINOR comparison a client
 * uses to tell whether its server is older or newer than itself.
 */

/**
 * The sync channel's protocol number. Raised with every MINOR release that
 * changes a message, so a client and a server that differ can tell at once.
 */
export const PROTOCOL = 4;

/** Close codes of a sync connection, in the 4000-4999 range kept for applications. */
export const CLOSE_CODES = {
    /** The client read too slowly and its queue overflowed. */
    slowConsumer: 4001,
    /** The client speaks another protocol; the reason says which side is newer. */
    protocol: 4002,
    /** The server is stopping. */
    shuttingDown: 4003,
    /** The same client connected again, and the newer connection wins. */
    replaced: 4004,
    /** The client's session ended (signed out or revoked). */
    sessionEnded: 4005,
    /** The server changed VRChat account and rotated its sync epoch; reconnect to rebuild in the new one. */
    accountSwitched: 4006
} as const;

export type CloseCode = (typeof CLOSE_CODES)[keyof typeof CLOSE_CODES];

/**
 * The MAJOR.MINOR of a server version (`20261114.10.0` gives `20261114.10`),
 * or null for anything not shaped like one.
 */
export function parseMajorMinor(version: string): string | null {
    const match = /^(\d+)\.(\d+)(?:\.|$)/.exec(version);
    return match ? `${match[1]}.${match[2]}` : null;
}

/**
 * Orders two MAJOR.MINOR strings numerically: negative when `a` is older,
 * positive when newer, 0 when equal. A string that is not a MAJOR.MINOR sorts
 * before every one that is, so an unknown version is treated as the oldest.
 */
export function compareMajorMinor(a: string, b: string): number {
    const left = splitMajorMinor(a);
    const right = splitMajorMinor(b);
    if (!left || !right) {
        return (left ? 1 : 0) - (right ? 1 : 0);
    }
    return left[0] - right[0] || left[1] - right[1];
}

function splitMajorMinor(value: string): [number, number] | null {
    const match = /^(\d+)\.(\d+)$/.exec(value);
    return match ? [Number(match[1]), Number(match[2])] : null;
}
