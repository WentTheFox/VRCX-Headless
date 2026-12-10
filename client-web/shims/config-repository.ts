/**
 * The client config repository both clients alias in for
 * `src/services/config.js` (`client-web/shims/config.ts`, and the desktop
 * twin, which differ only in the RPC transport). Same 13 method names as the
 * real `ConfigRepository` (invariant 4: byte-identical signatures, ~540 call
 * sites): `init`, `remove`, and `get`/`set` for `String`/`Bool`/`Int`/
 * `Float`/`Object`/`Array`. Each is an RPC call against the `config` target
 * (the real, unmodified `configRepository` running server-side), with a
 * write-through cache so a `getX` right after a `setX` in the same session
 * doesn't round-trip.
 *
 * Every read reply and write reply carries the key's version; the cache keeps
 * it beside the value and the getters return only the value. A write of a
 * whole-value key (`shared/protocol/settings-keys.ts`) sends the version it
 * was based on as `base`; one the server refuses as stale (`staleBase`) puts
 * the server's value in the cache and hands it to the stale-write handler,
 * which shows it, instead of failing the setter.
 *
 * `init()` is a no-op here: the real method just runs
 * `CREATE TABLE IF NOT EXISTS configs`, which the server did long before any
 * client connects.
 */
import { SETTINGS_KEYS_BY_KEY } from '../../shared/protocol/settings-keys.ts';

/** How a repository reaches the server: the client's `rpcCall` for the `config` target. */
export type ConfigRpc = (method: string, args: any[], extra?: { base?: number }) => Promise<any>;

/**
 * Keys whose stored value the server may not take from a write (it ignores
 * writes to them, or merges saved logins into its own copy), compared
 * lowercased as the server stores keys. They are never cached, so a read
 * after a write returns what the server kept.
 */
const UNCACHED_KEYS = new Set(['vrcx_databaseversion', 'enableprimarypassword', 'savedcredentials']);

function isUncached(key: unknown): boolean {
    return UNCACHED_KEYS.has(normalize(key));
}

function normalize(key: unknown): string {
    return String(key).toLowerCase();
}

/** Lowercased keys being applied from another device, each with how many applies hold it. */
const mutedKeys = new Map<string, number>();

/**
 * Runs `fn` with this client's writes of `key` kept local: a store field set
 * while applying another device's change to `key` cannot echo it back to the
 * server. Only that key: a change the person makes to any other setting
 * meanwhile is sent as usual.
 */
export async function withConfigWritesMuted<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    const muted = normalize(key);
    mutedKeys.set(muted, (mutedKeys.get(muted) ?? 0) + 1);
    try {
        return await fn();
    } finally {
        const left = (mutedKeys.get(muted) ?? 1) - 1;
        if (left === 0) {
            mutedKeys.delete(muted);
        } else {
            mutedKeys.set(muted, left);
        }
    }
}

/** Reads of a key whose replies keep arriving older than its known version, before the server's answer is taken. */
const MAX_READ_ATTEMPTS = 3;

function isWholeValue(key: unknown): boolean {
    return SETTINGS_KEYS_BY_KEY.get(normalize(key))?.wholeValue === true;
}

/** A read reply: `{value, version}`. A bare value is taken as it is, as from a server that sends no versions. */
function unwrapRead(reply: any): { value: any; version: number | null } {
    if (
        reply !== null &&
        typeof reply === 'object' &&
        !Array.isArray(reply) &&
        typeof reply.version === 'number' &&
        'value' in reply
    ) {
        return { value: reply.value, version: reply.version };
    }
    return { value: reply, version: null };
}

function versionOf(reply: any): number | null {
    return reply !== null && typeof reply === 'object' && typeof reply.version === 'number' ? reply.version : null;
}

/** The server's value of a key a stale write was refused for. */
export type StaleBaseCurrent = { value: any; version: number };

/** Shows the server's value after a stale write; installed by settings sync (`config-sync.ts`). */
export type StaleBaseHandler = (key: string, current: StaleBaseCurrent) => void;

let staleBaseHandler: StaleBaseHandler | null = null;

export function setStaleBaseHandler(handler: StaleBaseHandler | null) {
    staleBaseHandler = handler;
}

/** A value the cache held: the read that produced it, and what it answered. */
export type CachedConfigRead = { method: string; key: string; defaultValue: any; value: any };

export class SharedClientConfigRepository {
    // Found live: a naive single-value-per-key cache is wrong whenever the
    // same key is read with two different `defaultValue`s (real case:
    // src/stores/auth.js reads `lastUserLoggedIn` with default `''` at store
    // setup, then autoLoginAfterMounted() reads the *same* key with the
    // implicit default `null` to ask "does this key exist at all?"). A
    // key-only cache serves the second call the first call's `''`, so
    // `!== null` is wrongly true on a database that has never had a user log
    // in. `#variants` caches per (method, key, defaultValue) tuple; `#written`
    // short-circuits that once a real setX() has run for a key, since the
    // value is then definitive regardless of what default another call asks for.
    #variants: Map<string, Map<string, any>> = new Map();
    #written: Map<string, any> = new Map();
    /** The getter that reads back each written key: `setBool`'s is `getBool`. */
    #writtenWith: Map<string, string> = new Map();
    /** Each key's version as last heard from the server, by lowercased key. */
    #versions: Map<string, number> = new Map();
    #rpc: ConfigRpc;

    constructor(rpc: ConfigRpc) {
        this.#rpc = rpc;
    }

    async init() {}

    /** The version this client holds for `key`, or undefined when it has heard none. */
    versionOf(key: string): number | undefined {
        return this.#versions.get(normalize(key));
    }

    #noteVersion(key: string, version: number | null) {
        if (version === null) {
            return;
        }
        const normalized = normalize(key);
        // Replies to two calls can arrive out of order: a version never goes back.
        if ((this.#versions.get(normalized) ?? -1) < version) {
            this.#versions.set(normalized, version);
        }
    }

    /**
     * Forgets every cached value, as after a gap in the sync channel when
     * other clients' writes may have been missed, and returns what was
     * cached so the caller can read it again and see what changed.
     */
    clearCache(): CachedConfigRead[] {
        const reads: CachedConfigRead[] = [];
        for (const [key, variants] of this.#variants) {
            for (const [variant, value] of variants) {
                const split = variant.indexOf(':');
                let defaultValue = null;
                try {
                    defaultValue = JSON.parse(variant.slice(split + 1));
                } catch {
                    // `undefined` does not survive JSON; it reads as no default.
                }
                reads.push({ method: variant.slice(0, split), key, defaultValue, value });
            }
        }
        for (const [key, value] of this.#written) {
            reads.push({ method: this.#writtenWith.get(key) ?? 'getString', key, defaultValue: null, value });
        }
        this.#variants.clear();
        this.#written.clear();
        this.#writtenWith.clear();
        return reads;
    }

    /**
     * Applies a change another client made (settings sync,
     * `client-web/shims/config-sync.ts`), without writing anything back.
     *
     * @param hasValue Whether `value` is the new value (it is left out for very large ones)
     * @param version The key's version after the change; 0 or none applies it in the order it came
     * @returns False when this client already holds that version or a newer one, and nothing changed
     */
    applyRemote(key: string, removed: boolean, hasValue: boolean, value: any, version?: number): boolean {
        if (typeof version === 'number' && version > 0) {
            const held = this.#versions.get(normalize(key));
            if (held !== undefined && held >= version) {
                return false;
            }
            this.#versions.set(normalize(key), version);
        }
        this.#variants.delete(key);
        if (removed || !hasValue || isUncached(key)) {
            this.#written.delete(key);
            return true;
        }
        this.#written.set(key, value);
        return true;
    }

    async remove(key) {
        this.#variants.delete(key);
        this.#written.delete(key);
        await this.#write('remove', [key]);
    }

    async getString(key, defaultValue = null) {
        return this.#get('getString', key, defaultValue);
    }

    async setString(key, value) {
        return this.#set('setString', key, value);
    }

    async getBool(key, defaultValue = null) {
        return this.#get('getBool', key, defaultValue);
    }

    async setBool(key, value) {
        return this.#set('setBool', key, value);
    }

    async getInt(key, defaultValue = null) {
        return this.#get('getInt', key, defaultValue);
    }

    async setInt(key, value) {
        return this.#set('setInt', key, value);
    }

    async getFloat(key, defaultValue = null) {
        return this.#get('getFloat', key, defaultValue);
    }

    async setFloat(key, value) {
        return this.#set('setFloat', key, value);
    }

    async getObject(key, defaultValue = null) {
        return this.#get('getObject', key, defaultValue);
    }

    async setObject(key, value) {
        return this.#set('setObject', key, value);
    }

    async getArray(key, defaultValue = null) {
        return this.#get('getArray', key, defaultValue);
    }

    async setArray(key, value) {
        return this.#set('setArray', key, value);
    }

    /**
     * A value never goes out with a version newer than its own: a reply older than a version
     * heard meanwhile (another device's change, applied while the read was on its way) gives way
     * to the newer value, or is read again when this client holds none. Otherwise a whole-value
     * edit made from the old value would be sent with the newer `base` and overwrite that change.
     */
    async #read(method: string, key: string, defaultValue: any) {
        for (let attempt = 1; ; attempt += 1) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- each read follows an outdated reply
            const { value, version } = unwrapRead(await this.#rpc(method, [key, defaultValue]));
            const held = this.#versions.get(normalize(key));
            if (version === null || held === undefined || version >= held) {
                this.#noteVersion(key, version);
                return value;
            }
            if (!isUncached(key) && this.#written.has(key)) {
                return this.#written.get(key);
            }
            if (attempt >= MAX_READ_ATTEMPTS) {
                // The server keeps answering an older version (its database was replaced): it is the authority.
                this.#versions.set(normalize(key), version);
                return value;
            }
        }
    }

    async #get(method: string, key: string, defaultValue: any) {
        if (isUncached(key)) return this.#read(method, key, defaultValue);
        if (this.#written.has(key)) return this.#written.get(key);
        const variant = `${method}:${JSON.stringify(defaultValue)}`;
        let variants = this.#variants.get(key);
        if (variants?.has(variant)) return variants.get(variant);
        const value = await this.#read(method, key, defaultValue);
        if (!variants) {
            variants = new Map();
            this.#variants.set(key, variants);
        }
        variants.set(variant, value);
        return value;
    }

    /**
     * Sends a write, with `base` for a whole-value key.
     *
     * @returns False when the server refused it as stale; the cache then holds the server's value
     */
    async #write(method: string, args: any[]): Promise<boolean> {
        const key = args[0];
        if (mutedKeys.has(normalize(key))) {
            // Applying another device's change to this key: the cache follows, and nothing is sent back.
            return true;
        }
        const base = isWholeValue(key) ? this.#versions.get(normalize(key)) : undefined;
        try {
            const reply = await this.#rpc(method, args, base === undefined ? undefined : { base });
            this.#noteVersion(key, versionOf(reply));
            return true;
        } catch (err) {
            const { code, current } = (err ?? {}) as { code?: unknown; current?: StaleBaseCurrent };
            if (code !== 'staleBase' || current === undefined) {
                throw err;
            }
            // Another client changed it first: this client now shows that value, and the person can redo theirs.
            console.warn(`A change to ${String(key)} was refused: it was changed elsewhere first`);
            this.#versions.set(normalize(key), current.version);
            this.#variants.delete(key);
            this.#written.set(key, current.value);
            // `current.value` was read with the row's getter, so a later revalidation reads it the same way.
            this.#writtenWith.set(key, SETTINGS_KEYS_BY_KEY.get(normalize(key))?.parse.getter ?? 'getString');
            staleBaseHandler?.(String(key), current);
            return false;
        }
    }

    async #set(method: string, key: string, value: any) {
        if (isUncached(key)) {
            this.#variants.delete(key);
            this.#written.delete(key);
            await this.#write(method, [key, value]);
            return;
        }
        this.#written.set(key, value);
        this.#writtenWith.set(key, method.replace(/^set/, 'get'));
        // Stale defaulted misses under the old value are no longer valid: the
        // key definitely exists now, so #get's #written check above takes over.
        this.#variants.delete(key);
        try {
            await this.#write(method, [key, value]);
        } catch (err) {
            // A refused write (a key only the server may set) must not stay
            // cached as if it had been stored: the next read asks the server.
            this.#written.delete(key);
            throw err;
        }
    }
}
