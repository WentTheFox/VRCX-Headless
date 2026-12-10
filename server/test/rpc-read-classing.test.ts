/**
 * The client's link and the server decide separately whether a call only
 * reads: the server records no request for a read, and the link tells the
 * person nothing about a read that failed. If the two disagree, a failed read
 * is reported as a change that was not saved (and later asked about with
 * `request.status`, which the server answers "never received"), or a write is
 * treated as a read and its failure goes unreported. Passing proves the two
 * agree for every method a client may call on every target.
 */
import { describe, expect, it } from 'vitest';

import { isReadCall } from '../../shared/link/rpc.ts';
import { DB_MANIFEST } from '../../shared/protocol/db-manifest.ts';
import { recordKind } from '../src/http/rpc-reliability.ts';
import { CLIENT_TARGET_METHODS } from '../src/rpc-access.ts';

const handle = { sql: {} } as any;

/** Every target and method a client may send, with the argument shapes that change the classing. */
function everyCall(): { target: string; method: string; args: unknown[] }[] {
    const calls = Object.keys(DB_MANIFEST).map((method) => ({ target: 'db', method, args: [] }));
    for (const [target, methods] of Object.entries(CLIENT_TARGET_METHODS)) {
        for (const method of methods) {
            if (target === 'webapi') {
                for (const verb of ['GET', 'get', 'POST', 'PUT', 'DELETE', undefined]) {
                    calls.push({ target, method, args: [{ url: 'https://api.vrchat.cloud/api/1/x', method: verb }] });
                }
            } else {
                calls.push({ target, method, args: [] });
            }
        }
    }
    return calls;
}

describe('read classing', () => {
    it('the link treats a call as a read exactly when the server keeps no record of it', () => {
        const calls = everyCall();
        expect(calls.some((call) => call.target === 'config' && call.method === 'snapshot')).toBe(true);
        const disagreements = calls
            .filter((call) => isReadCall(call.target, call.method, call.args) !== (recordKind(handle, call) === 'none'))
            .map((call) => `${call.target}.${call.method} ${JSON.stringify(call.args)}`);
        expect(disagreements).toEqual([]);
    });
});
