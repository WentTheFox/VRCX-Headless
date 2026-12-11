/**
 * The wire encoding of `/api/rpc` arguments and results, shared by the
 * server (`server/src/http-server.ts`, `rpc.ts`, `config-sync.ts`) and both
 * client transports (`client-web/shims/rpc-client.ts`,
 * `client-desktop/shims/agent-rpc.ts`). It has no imports, so either client
 * build bundles it, and changing it changes the wire: a client and a server
 * of different MINOR releases must still read each other's tags.
 *
 * Upstream calls `database.*` and `configRepository.*` in-process, so a
 * `Map`, a `Set` or an `undefined` argument reaches the method as itself.
 * Plain JSON loses all three:
 *
 * - A `Map` or `Set` becomes `{}`. `saveMutualGraphSnapshot(map)` then saved an empty snapshot, deleting the stored
 *   graph, and `bulkUpsertMutualGraphMeta(map)` threw `entries.forEach is not a function`;
 * - An `undefined` in an argument list becomes `null`, so a defaulted parameter no longer gets its default. Upstream's
 *   `lookupFeedDatabase(filter, vipList, undefined, excludedUserIds)` then bound `null` as the row limit and SQLite
 *   answered "datatype mismatch".
 *
 * Both directions use the same tags. An `undefined` inside an object is still
 * dropped, as JSON does: a missing property and an `undefined` one read the
 * same to every caller.
 */

/**
 * `JSON.stringify` replacer. A plain `function`, because it reads `this` (the
 * holder) to tell an array slot, which JSON would turn into `null`, from an
 * object property, which JSON drops.
 */
export function rpcReplacer(this: unknown, _key: string, value: any): any {
    if (value instanceof Map) {
        return { __rpcType: 'Map', entries: Array.from(value.entries()) };
    }
    if (value instanceof Set) {
        return { __rpcType: 'Set', values: Array.from(value.values()) };
    }
    // A JSON replacer's `this` is the object or array holding the value.
    // oxlint-disable-next-line oxc/no-this-in-exported-function
    if (value === undefined && Array.isArray(this)) {
        return { __rpcType: 'undefined' };
    }
    return value;
}

/**
 * Turns a value into plain JSON data with the tags in place: what
 * `JSON.parse(JSON.stringify(value, rpcReplacer))` gives. Also strips Vue
 * reactivity, which the desktop client's IPC hop (structured clone) cannot
 * carry.
 */
export function encodeRpcValue(value: any): any {
    if (value === undefined) {
        return { __rpcType: 'undefined' };
    }
    return JSON.parse(JSON.stringify(value, rpcReplacer));
}

/**
 * Reverses the tags, recursively, on already-parsed JSON data.
 */
export function decodeRpcValue(value: any): any {
    if (Array.isArray(value)) {
        return value.map(decodeRpcValue);
    }
    if (value && typeof value === 'object') {
        if (value.__rpcType === 'Map' && Array.isArray(value.entries)) {
            return new Map(value.entries.map(([k, v]: [unknown, unknown]) => [decodeRpcValue(k), decodeRpcValue(v)]));
        }
        if (value.__rpcType === 'Set' && Array.isArray(value.values)) {
            return new Set(value.values.map(decodeRpcValue));
        }
        if (value.__rpcType === 'undefined' && Object.keys(value).length === 1) {
            return undefined;
        }
        const result: Record<string, unknown> = {};
        for (const key of Object.keys(value)) {
            result[key] = decodeRpcValue(value[key]);
        }
        return result;
    }
    return value;
}
