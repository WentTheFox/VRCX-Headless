/**
 * The client config repository both clients alias in for
 * `src/services/config.js` (`client-web/shims/config.ts`, and the desktop
 * twin, which differ only in the RPC transport). Same 13 method names as the
 * real `ConfigRepository` (invariant 4: byte-identical signatures, ~540 call
 * sites): `init`, `remove`, and `get`/`set` for `String`/`Bool`/`Int`/
 * `Float`/`Object`/`Array`, against the `config` target (the real,
 * unmodified `configRepository` running server-side).
 *
 * Reads are answered from the settings snapshot (`shared/link/config-cache.ts`):
 * the first read takes it with one `config.snapshot` call, which every read
 * waits for, and `config` messages and this client's writes keep it current.
 * A value over 64 KiB and the saved logins are read over RPC every time. If
 * the snapshot cannot be taken, the reads waiting for it fail as any RPC does,
 * and the next read asks for it again. The first resync after the server
 * restarts takes its snapshot whole, so a client left open across a database
 * import shows the new database's settings.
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
import { ConfigCache, normalizeConfigKey, type ConfigChange } from '../../shared/link/config-cache.ts';
import { isIgnoredConfigWrite } from '../../shared/protocol/access.ts';
import { storedFormOf } from '../../shared/protocol/config-stored-form.ts';
import { SETTINGS_KEYS_BY_KEY } from '../../shared/protocol/settings-keys.ts';

/** How a repository reaches the server: the client's `rpcCall` for the `config` target. */
export type ConfigRpc = (method: string, args: any[], extra?: { base?: number }) => Promise<any>;

/**
 * Whether the server does not take a client's write of `key` as sent: it
 * ignores it (the server's own rule, shared with it), or merges saved logins
 * into its own copy. A write to one leaves the cache as it was, so a read
 * returns what the server kept.
 */
function isServerKept(key: string): boolean {
    return isIgnoredConfigWrite(key) || key === 'savedcredentials';
}

const normalize = normalizeConfigKey;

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

function replyVersion(reply: any): number | null {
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

/** Whether a snapshot reply has the shape the cache reads. */
function isSnapshot(reply: any): boolean {
    return reply !== null && typeof reply === 'object' && reply.keys !== null && typeof reply.keys === 'object';
}

export type { ConfigChange };

export class SharedClientConfigRepository {
    #cache = new ConfigCache();
    /** The first snapshot, which every read waits for; started by the first read, and again after one failed. */
    #ready: Promise<void> | null = null;
    /** The sync hub's epoch the last resync's snapshot was taken in; unknown for the first snapshot. */
    #snapshotEpoch: string | null | undefined = undefined;
    #rpc: ConfigRpc;

    constructor(rpc: ConfigRpc) {
        this.#rpc = rpc;
    }

    async init() {}

    /** The version this client holds for `key`, 0 for one it holds none for. */
    versionOf(key: string): number {
        return this.#cache.versionOf(key);
    }

    #whenReady(): Promise<void> {
        if (this.#ready === null) {
            const ready = (async () => {
                try {
                    await this.#takeSnapshot(false);
                } catch (err) {
                    // The next read asks again.
                    if (this.#ready === ready) {
                        this.#ready = null;
                    }
                    throw err;
                }
            })();
            this.#ready = ready;
        }
        return this.#ready;
    }

    async #takeSnapshot(replace: boolean): Promise<ConfigChange[]> {
        const written = this.#cache.startSnapshot();
        try {
            const reply = await this.#rpc('snapshot', []);
            if (!isSnapshot(reply)) {
                throw new Error('The server answered config.snapshot with no keys');
            }
            return this.#cache.loadSnapshot(reply, { replace, written });
        } finally {
            this.#cache.endSnapshot(written);
        }
    }

    /**
     * Takes the snapshot again after a gap in the sync channel, when other
     * clients' writes may have been missed. In a new epoch the server has
     * restarted, perhaps on an imported or restored database whose versions
     * start again lower than the ones held: the snapshot then replaces what
     * this client holds. The resync holds `config` messages meanwhile, so none
     * newer is lost.
     *
     * @param epoch The sync hub's epoch the resync runs in
     * @returns Each key whose value changed from what this client held
     * @throws When the snapshot cannot be taken; the cache is left as it was
     */
    async refreshSnapshot(epoch: string | null = null): Promise<ConfigChange[]> {
        const changes = await this.#takeSnapshot(epoch !== this.#snapshotEpoch);
        this.#snapshotEpoch = epoch;
        this.#ready = Promise.resolve();
        return changes;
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
        return this.#cache.applyConfigMessage(key, removed, hasValue, value, version ?? 0);
    }

    async remove(key) {
        await this.#write('remove', [key]);
    }

    async getString(key, defaultValue = null) {
        return this.#get('getString', key, defaultValue);
    }

    async setString(key, value) {
        return this.#write('setString', [key, value]);
    }

    async getBool(key, defaultValue = null) {
        return this.#get('getBool', key, defaultValue);
    }

    async setBool(key, value) {
        return this.#write('setBool', [key, value]);
    }

    async getInt(key, defaultValue = null) {
        return this.#get('getInt', key, defaultValue);
    }

    async setInt(key, value) {
        return this.#write('setInt', [key, value]);
    }

    async getFloat(key, defaultValue = null) {
        return this.#get('getFloat', key, defaultValue);
    }

    async setFloat(key, value) {
        return this.#write('setFloat', [key, value]);
    }

    async getObject(key, defaultValue = null) {
        return this.#get('getObject', key, defaultValue);
    }

    async setObject(key, value) {
        return this.#write('setObject', [key, value]);
    }

    async getArray(key, defaultValue = null) {
        return this.#get('getArray', key, defaultValue);
    }

    async setArray(key, value) {
        return this.#write('setArray', [key, value]);
    }

    async #get(method: string, key: string, defaultValue: any) {
        await this.#whenReady();
        const cached = this.#cache.read(method, key, defaultValue);
        return cached.hit ? cached.value : this.#read(method, key, defaultValue);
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
            if (version === null || version >= this.#cache.versionOf(key)) {
                if (version !== null) {
                    this.#cache.noteVersion(key, version);
                }
                return value;
            }
            const cached = this.#cache.read(method, key, defaultValue);
            if (cached.hit) {
                return cached.value;
            }
            if (attempt >= MAX_READ_ATTEMPTS) {
                // The server keeps answering an older version (its database was replaced): it is the authority.
                this.#cache.takeServerVersion(key, version);
                return value;
            }
        }
    }

    /**
     * Sends a write, with `base` for a whole-value key. The cache answers the
     * new value from the moment it is sent; a refused write leaves the key to
     * be read from the server again, and a stale one leaves the server's value.
     */
    async #write(method: string, args: any[]): Promise<void> {
        const key = args[0];
        const normalized = normalize(key);
        const stored = storedFormOf(method, args[1]);
        if (mutedKeys.has(normalized)) {
            // Applying another device's change to this key: the cache follows, and nothing is sent back.
            this.#cache.setLocal(key, stored);
            return;
        }
        if (isWholeValue(key)) {
            // Its `base` is the version the snapshot gives.
            await this.#whenReady();
        }
        const base = isWholeValue(key) ? this.#cache.versionOf(key) : undefined;
        const send = () => this.#rpc(method, args, base === undefined ? undefined : { base });
        if (isServerKept(normalized)) {
            const version = replyVersion(await send());
            if (version !== null) {
                this.#cache.noteVersion(key, version);
            }
            return;
        }
        this.#cache.beginWrite(key, stored);
        let reply: any;
        try {
            reply = await send();
        } catch (err) {
            const { code, current } = (err ?? {}) as { code?: unknown; current?: StaleBaseCurrent };
            if (code !== 'staleBase' || current === undefined) {
                // A refused write (a key only the server may set) must not stay cached as if it had been stored.
                this.#cache.abandonWrite(key);
                throw err;
            }
            // Another client changed it first: this client now shows that value, and the person can redo theirs.
            console.warn(`A change to ${String(key)} was refused: it was changed elsewhere first`);
            this.#cache.takeServerValue(key, current.value, current.version);
            staleBaseHandler?.(String(key), current);
            return;
        }
        this.#cache.recordWrite(key, stored, replyVersion(reply));
    }
}
