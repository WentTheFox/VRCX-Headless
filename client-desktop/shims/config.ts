/**
 * Client-side replacement for `src/services/config.js` aliased
 * in for the Electron/Linux build. Same shape as `client-web/shims/config.ts`
 * — same 13 method names (invariant 4), same write-through cache — only the
 * RPC transport differs (`./agent-rpc.ts`).
 */
import { rpcCall } from './agent-rpc.ts';

/**
 * Keys whose stored value the server may not take from a write (it ignores
 * writes to them, or merges saved logins into its own copy), compared
 * lowercased as the server stores keys. They are never cached, so a read
 * after a write returns what the server kept.
 */
const UNCACHED_KEYS = new Set(['vrcx_databaseversion', 'enableprimarypassword', 'savedcredentials']);

function isUncached(key: unknown): boolean {
    return UNCACHED_KEYS.has(String(key).toLowerCase());
}

/** A value the cache held: the read that produced it, and what it answered. */
export type CachedConfigRead = { method: string; key: string; defaultValue: any; value: any };

class ClientConfigRepository {
    // Same fix as client-web/shims/config.ts — see its comment for the live
    // bug this closes (a key-only cache serving one call site's default to
    // a different call site's request for the same key).
    #variants: Map<string, Map<string, any>> = new Map();
    #written: Map<string, any> = new Map();
    /** The getter that reads back each written key: `setBool`'s is `getBool`. */
    #writtenWith: Map<string, string> = new Map();

    async init() {}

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
     */
    applyRemote(key: string, removed: boolean, hasValue: boolean, value: any) {
        this.#variants.delete(key);
        if (removed || !hasValue || isUncached(key)) {
            this.#written.delete(key);
            return;
        }
        this.#written.set(key, value);
    }

    async remove(key) {
        this.#variants.delete(key);
        this.#written.delete(key);
        await rpcCall('config', 'remove', [key]);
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

    async #get(method: string, key: string, defaultValue: any) {
        if (isUncached(key)) return rpcCall('config', method, [key, defaultValue]);
        if (this.#written.has(key)) return this.#written.get(key);
        const variant = `${method}:${JSON.stringify(defaultValue)}`;
        let variants = this.#variants.get(key);
        if (variants?.has(variant)) return variants.get(variant);
        const value = await rpcCall('config', method, [key, defaultValue]);
        if (!variants) {
            variants = new Map();
            this.#variants.set(key, variants);
        }
        variants.set(variant, value);
        return value;
    }

    async #set(method: string, key: string, value: any) {
        if (isUncached(key)) {
            this.#variants.delete(key);
            this.#written.delete(key);
            await rpcCall('config', method, [key, value]);
            return;
        }
        this.#written.set(key, value);
        this.#writtenWith.set(key, method.replace(/^set/, 'get'));
        this.#variants.delete(key);
        try {
            await rpcCall('config', method, [key, value]);
        } catch (err) {
            // A refused write (a key only the server may set) must not stay
            // cached as if it had been stored: the next read asks the server.
            this.#written.delete(key);
            throw err;
        }
    }
}

const configRepository = new ClientConfigRepository();
export default configRepository;
export { ClientConfigRepository };
