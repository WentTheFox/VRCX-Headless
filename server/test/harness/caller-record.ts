/**
 * Reads what the `CALLER_RECORDER` preload (`caller-recorder.mts`) wrote: one
 * entry per request the server sent to VRChat, with the caller it ran for.
 */
export const CALLER_RECORDER = './server/test/harness/caller-recorder.mts';

export type CallerRecord = { caller: string; method: string; url: string };

/** The entries in a server's output, in order. */
export function readCallerRecord(logs: string): CallerRecord[] {
    return [...logs.matchAll(/^caller-record (\{.*\})$/gm)].map((match) => JSON.parse(match[1]) as CallerRecord);
}
