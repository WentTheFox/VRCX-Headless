/**
 * Settings sync between clients. A write to the shared config store
 * (`/api/rpc`, `config` target) is relayed on `/api/stream` to every *other*
 * connected client, so a second browser tab or desktop app sees that settings
 * changed. The writer is identified by the `X-Vrcx-Client` header on the RPC
 * call and the `?client=` query on its stream socket; both carry the same
 * per-instance id the client generated, so the writer is skipped.
 *
 * Only writes that went through `/api/rpc` are relayed; the server's own
 * writes are not settings changes. A frame never carries what a client could
 * not read: server-only keys and writes the server ignored send none, and a
 * saved-login change is sent without its value, so clients re-read it.
 */

import { checkConfigWrite, isServerOnlyKey, normalizeConfigKey, readConfigForClient } from './rpc-access.ts';
import { decodeRpcValue } from '../../shared/protocol/codec.ts';

/** The `/api/stream` frame's type; `/api/sync` carries `config` messages instead. */
export const CONFIG_CHANGED_TYPE = 'vrcx-headless-config-changed';

const WRITE_METHODS = new Set(['setString', 'setBool', 'setInt', 'setFloat', 'setObject', 'setArray', 'remove']);

/**
 * Keys every client rewrites on its own, as a cache derived from VRChat data
 * (the user's group list, saved after each refresh). Relaying them would make
 * every other window ask for a reload over a value it is about to compute itself.
 */
const DERIVED_KEY_PREFIXES = ['VRCX_currentUserGroups_'];

/** Its value holds passwords, so clients re-read it rather than receive it. */
const SAVED_CREDENTIALS_KEY = normalizeConfigKey('savedCredentials');

/** Past this size the value is left out and clients re-read the key instead. */
const MAX_INLINE_VALUE_BYTES = 64 * 1024;

/**
 * @param value A raw header or query value
 * @returns The client id, or null if absent or malformed
 */
export function normalizeClientId(value: unknown): string | null {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : null;
}

/**
 * @param request A _successful_ RPC request, as it came off the wire: its arguments still carry the
 *   `shared/protocol/codec.ts` tags, and are decoded here as `dispatchRpc` decodes them, so the frame holds the value
 *   the method was called with. An `undefined` value is left out, as a too-large one is: `config.js` stores it as the
 *   string `'undefined'` (`String(value)`), which no inline value would match, so other clients drop their cached copy
 *   and read back what the server actually stored
 * @returns The frame to broadcast, or null when the call was not a config write
 */
export function configChangeFrame(
    request: { target?: unknown; method?: unknown; args?: unknown } | null | undefined
): string | null {
    if (request?.target !== 'config' || typeof request.method !== 'string' || !WRITE_METHODS.has(request.method)) {
        return null;
    }
    const [key, value] = Array.isArray(request.args) ? decodeRpcValue(request.args) : [];
    if (typeof key !== 'string') {
        return null;
    }
    if (DERIVED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        return null;
    }
    if (isServerOnlyKey(key) || checkConfigWrite(request.method, key) !== 'allow') {
        return null;
    }
    const frame: { type: string; key: string; method: string; value?: unknown } = {
        type: CONFIG_CHANGED_TYPE,
        key,
        method: request.method
    };
    if (request.method !== 'remove' && value !== undefined && normalizeConfigKey(key) !== SAVED_CREDENTIALS_KEY) {
        const serialized = JSON.stringify(value);
        if (serialized !== undefined && Buffer.byteLength(serialized) <= MAX_INLINE_VALUE_BYTES) {
            frame.value = value;
        }
    }
    return JSON.stringify(frame);
}

/** The read that matches each write, so a published value is what a client's own read would return. */
const READ_FOR_WRITE: Record<string, string> = {
    setString: 'getString',
    setBool: 'getBool',
    setInt: 'getInt',
    setFloat: 'getFloat',
    setObject: 'getObject',
    setArray: 'getArray'
};

/** The body of a `config` message for the sync hub, before it is given its `seq`. */
export type ConfigMessageBody = {
    t: 'config';
    key: string;
    value?: unknown;
    removed: boolean;
    version: 0;
    by: string | null;
};

/**
 * The `config` message a client's successful config write publishes on
 * `/api/sync`, or null when it publishes none. The rules are those of the
 * stream frame above; the value is read back through the same function
 * that answers a client's read, so it is what was stored, with what
 * clients may not see already left out. Settings carry no version yet:
 * `version: 0` means "apply in order".
 *
 * @param request A successful RPC request, as it came off the wire
 * @param by The writer's client id, so it can skip its own write. It is the
 *   `X-Vrcx-Client` header the client sets, not an identity the server
 *   checked: sessions are per sign-in, not per client, so there is none to
 *   use yet. A client that lies only hides the change from itself.
 */
export async function configMessage(
    request: { target?: unknown; method?: unknown; args?: unknown } | null | undefined,
    by: string | null,
    configRepository: Record<string, any>
): Promise<ConfigMessageBody | null> {
    if (request?.target !== 'config' || typeof request.method !== 'string' || !WRITE_METHODS.has(request.method)) {
        return null;
    }
    const [key] = Array.isArray(request.args) ? decodeRpcValue(request.args) : [];
    if (typeof key !== 'string') {
        return null;
    }
    if (DERIVED_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        return null;
    }
    if (isServerOnlyKey(key) || checkConfigWrite(request.method, key) !== 'allow') {
        return null;
    }
    const removed = request.method === 'remove';
    const message: ConfigMessageBody = { t: 'config', key, removed, version: 0, by };
    if (removed || normalizeConfigKey(key) === SAVED_CREDENTIALS_KEY) {
        return message;
    }
    const value = await readConfigForClient(configRepository, READ_FOR_WRITE[request.method], key, null);
    if (value === undefined || value === null) {
        return message;
    }
    const serialized = JSON.stringify(value);
    if (serialized !== undefined && Buffer.byteLength(serialized) <= MAX_INLINE_VALUE_BYTES) {
        message.value = value;
    }
    return message;
}
