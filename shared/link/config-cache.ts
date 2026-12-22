/**
 * The clients' config cache: every setting this client may read, as the
 * stored string with its version, loaded from the server's settings snapshot
 * (`config.snapshot`) and kept current by `config` messages and this client's
 * own writes. Both clients' config shims answer `configRepository` reads from
 * it, so a store initialiser reading hundreds of keys waits for one call.
 *
 * Values are kept as the string `src/services/config.js` stores, and each
 * typed read converts it by that file's own rules, so `getString` after
 * `setBool` reads `'true'`, and a key written as `VRCX_X` is read back as
 * `vrcx_x`. A read the cache cannot answer (a value over the inline limit,
 * the saved logins, anything before a snapshot has loaded) is a miss, and
 * the shim asks the server.
 *
 * Every change obeys one version rule: an entry is replaced only by one at
 * the same or a newer version. A key this client is writing is not touched
 * by a snapshot until the write's reply arrives. The one exception is a
 * resync's snapshot, which replaces everything (see {@link ConfigCache.loadSnapshot}).
 */
import { MAX_SNAPSHOT_KEY_LENGTH, type ConfigSnapshotType } from '../protocol/messages.ts';
import { asText } from '../protocol/text.ts';

/** The form `configRepository` stores a key in. */
export function normalizeConfigKey(key: unknown): string {
    return asText(key).toLowerCase();
}

/**
 * Never answered from a cache: the saved logins are read redacted, and a
 * client's write is merged into the server's copy, so only the server knows
 * what a read returns.
 */
const NEVER_CACHED = new Set(['savedcredentials']);

/**
 * What a key holds here: its stored string, that it is not stored, or that
 * the server holds a value this cache does not (over the inline limit, or
 * known only by its version).
 */
type Entry = { kind: 'present' | 'missing' | 'remote'; stored: string | null; version: number };

export type ConfigRead = { hit: true; value: unknown } | { hit: false };

const MISS: ConfigRead = { hit: false };

/** A key whose value a snapshot changed: its stored string, or none when removed or held only by the server. */
export type ConfigChange = { key: string; removed: boolean; value?: string };

/** The string a `config` message's value was stored as: the inverse of the getter it was read with. */
export function storedFormOfValue(value: unknown): string | null {
    if (value === null || value === undefined) {
        return null;
    }
    if (typeof value === 'string') {
        return value;
    }
    if (typeof value === 'boolean') {
        return value ? 'true' : 'false';
    }
    if (typeof value === 'number') {
        return String(value);
    }
    return JSON.stringify(value);
}

/** `getString`'s answer for a stored string (`config.js`), the base of every other getter. */
function readString(stored: string | null, defaultValue: unknown): unknown {
    return stored === null || stored === 'undefined' ? defaultValue : stored;
}

function readObject(stored: string | null, defaultValue: unknown): unknown {
    let value: unknown = readString(stored, null);
    if (value === null) {
        return defaultValue;
    }
    try {
        value = JSON.parse(value as string);
    } catch {
        // `config.js` keeps the raw string, which then fails the object test below.
    }
    return value !== Object(value) ? defaultValue : value;
}

/** The typed getters of `config.js`, each from the stored string. */
export const TYPED_READS: Readonly<Record<string, (stored: string | null, defaultValue: unknown) => unknown>> = {
    getString: readString,
    getBool(stored, defaultValue) {
        const value = readString(stored, null);
        return value === null ? defaultValue : value === 'true';
    },
    getInt(stored, defaultValue) {
        const value = readString(stored, null);
        if (value === null) {
            return defaultValue;
        }
        const parsed = parseInt(value as string, 10);
        return isNaN(parsed) ? defaultValue : parsed;
    },
    getFloat(stored, defaultValue) {
        const value = readString(stored, null);
        if (value === null) {
            return defaultValue;
        }
        const parsed = parseFloat(value as string);
        return isNaN(parsed) ? defaultValue : parsed;
    },
    getObject: readObject,
    getArray(stored, defaultValue) {
        const value = readObject(stored, null);
        return Array.isArray(value) ? value : defaultValue;
    }
};

const MISSING: Entry = { kind: 'missing', stored: null, version: 0 };

function sameValue(a: Entry, b: Entry): boolean {
    return a.kind === b.kind && a.stored === b.stored && (a.kind !== 'remote' || a.version === b.version);
}

export class ConfigCache {
    #entries = new Map<string, Entry>();
    /** Writes this client has sent and not yet heard back about, per key. */
    #inFlight = new Map<string, number>();
    /**
     * Per snapshot on its way, the keys written since it was asked for, or still being written then: it may have
     * been read before their write was stored, so it says nothing about them. One set each, as the first read's
     * snapshot and a resync's can be on their way at once.
     */
    #pendingSnapshots = new Set<Set<string>>();
    /** Set once a snapshot has loaded: a key it did not list is then known not to be stored. */
    #complete = false;

    /** The version this client holds for `key`, 0 for one it holds none for. */
    versionOf(key: unknown): number {
        return this.#entries.get(normalizeConfigKey(key))?.version ?? 0;
    }

    /**
     * Answers a typed read, or misses: for the saved logins, a key too long
     * for the snapshot, a value only the server holds, and any key not held
     * before a snapshot has loaded.
     */
    read(method: string, key: unknown, defaultValue: unknown): ConfigRead {
        const normalized = normalizeConfigKey(key);
        const typed = TYPED_READS[method];
        if (typed === undefined || NEVER_CACHED.has(normalized) || normalized.length > MAX_SNAPSHOT_KEY_LENGTH) {
            return MISS;
        }
        const held = this.#entries.get(normalized) ?? (this.#complete ? MISSING : undefined);
        if (held === undefined || held.kind === 'remote') {
            return MISS;
        }
        return { hit: true, value: typed(held.stored, defaultValue) };
    }

    /**
     * Call as a snapshot is asked for, and pass what it returns to {@link loadSnapshot}: keys written from now
     * until it loads are left as this client has them. Call {@link endSnapshot} with it once it has loaded or failed.
     */
    startSnapshot(): Set<string> {
        const written = new Set(this.#inFlight.keys());
        this.#pendingSnapshots.add(written);
        return written;
    }

    endSnapshot(written: Set<string>) {
        this.#pendingSnapshots.delete(written);
    }

    /**
     * Applies a snapshot. A key in `written` (from {@link startSnapshot}) is
     * left alone. Otherwise, by default, an entry replaces the held one only at the
     * same or a newer version, since `config` messages applied while the
     * snapshot was on its way can be newer; and a held key the snapshot does not
     * list is not stored on the server, unless this client holds a version for
     * it (from a newer change than the snapshot read).
     *
     * With `replace`, the snapshot is taken whole, held versions and all: for a
     * resync, which holds back every `config` message until the snapshot has
     * loaded and then applies them under the version rule. After a database
     * import or a restored backup the server's versions start again lower than
     * the ones held, and only this brings the client to the new database.
     *
     * @returns The keys whose value changed from what this client held
     */
    loadSnapshot(
        snapshot: ConfigSnapshotType,
        { replace = false, written = new Set<string>() }: { replace?: boolean; written?: Set<string> } = {}
    ): ConfigChange[] {
        const changes: ConfigChange[] = [];
        const listed = new Set<string>();
        const offer = (key: string, next: Entry) => {
            if (this.#inFlight.has(key) || written.has(key)) {
                return;
            }
            const held = this.#entries.get(key);
            if (!replace && held !== undefined && held.version > next.version) {
                return;
            }
            this.#set(key, next, changes);
        };
        for (const [key, entry] of Object.entries(snapshot.keys)) {
            const normalized = normalizeConfigKey(key);
            listed.add(normalized);
            let next: Entry;
            if ('removed' in entry) {
                next = { kind: 'missing', stored: null, version: entry.version };
            } else if (entry.value === undefined || NEVER_CACHED.has(normalized)) {
                next = { kind: 'remote', stored: null, version: entry.version };
            } else {
                next = { kind: 'present', stored: entry.value, version: entry.version };
            }
            offer(normalized, next);
        }
        for (const [key, held] of this.#entries) {
            if (!listed.has(key) && (replace || held.version === 0)) {
                offer(key, MISSING);
            }
        }
        this.#complete = true;
        return changes;
    }

    #set(key: string, next: Entry, changes: ConfigChange[]) {
        const before = this.#entries.get(key) ?? (this.#complete ? MISSING : undefined);
        this.#entries.set(key, next);
        if (before !== undefined && !sameValue(before, next)) {
            changes.push(
                next.kind === 'present'
                    ? { key, removed: false, value: next.stored ?? '' }
                    : { key, removed: next.kind === 'missing' }
            );
        }
    }

    /**
     * Applies a `config` message: another client's change, or the server's.
     *
     * @param version The key's version after the change; 0 applies it in the order it came
     * @returns False when this client already holds that version or a newer one, and nothing changed
     */
    applyConfigMessage(key: unknown, removed: boolean, hasValue: boolean, value: unknown, version = 0): boolean {
        const normalized = normalizeConfigKey(key);
        const held = this.#entries.get(normalized);
        if (version > 0 && held !== undefined && held.version >= version) {
            return false;
        }
        const nextVersion = version > 0 ? version : (held?.version ?? 0);
        const stored = removed || !hasValue ? null : storedFormOfValue(value);
        if (removed) {
            this.#entries.set(normalized, { kind: 'missing', stored: null, version: nextVersion });
        } else if (stored === null || NEVER_CACHED.has(normalized)) {
            this.#entries.set(normalized, { kind: 'remote', stored: null, version: nextVersion });
        } else {
            this.#entries.set(normalized, { kind: 'present', stored, version: nextVersion });
        }
        return true;
    }

    /** A write this client is sending: reads answer its value from now on, and a snapshot leaves the key alone. */
    beginWrite(key: unknown, stored: string | null) {
        const normalized = normalizeConfigKey(key);
        this.#inFlight.set(normalized, (this.#inFlight.get(normalized) ?? 0) + 1);
        for (const written of this.#pendingSnapshots) {
            written.add(normalized);
        }
        this.#setLocal(normalized, stored);
    }

    /** Whether this client has a write of `key` on its way. */
    isWriting(key: unknown): boolean {
        return this.#inFlight.has(normalizeConfigKey(key));
    }

    /**
     * The server stored a write: `stored` is what this client sent, `version`
     * the key's version after it. A newer version heard meanwhile is kept, and
     * so is the value of a later write of this client's still on its way: only
     * the version moves then, which that write's `base` is taken from.
     */
    recordWrite(key: unknown, stored: string | null, version: number | null) {
        const normalized = normalizeConfigKey(key);
        this.#endWrite(normalized);
        const held = this.#entries.get(normalized);
        if (version !== null && held !== undefined && held.version > version) {
            return;
        }
        if (this.#inFlight.has(normalized)) {
            if (version !== null && held !== undefined) {
                this.#entries.set(normalized, { ...held, version });
            }
            return;
        }
        this.#setLocal(normalized, stored, version);
    }

    /**
     * The server refused a write: what it stores now is not known here, so the
     * next read asks it, unless a later write of this client's is on its way,
     * whose value is shown meanwhile.
     */
    abandonWrite(key: unknown) {
        const normalized = normalizeConfigKey(key);
        this.#endWrite(normalized);
        if (this.#inFlight.has(normalized)) {
            return;
        }
        const version = this.#entries.get(normalized)?.version ?? 0;
        this.#entries.set(normalized, { kind: 'remote', stored: null, version });
    }

    /** A write this client began and then did not send: the value held stays as it is. */
    cancelWrite(key: unknown) {
        this.#endWrite(normalizeConfigKey(key));
    }

    /**
     * The server's own value and version, as a refusal or a read reply gives
     * them, taken over whatever this client held.
     */
    takeServerValue(key: unknown, value: unknown, version: number) {
        const normalized = normalizeConfigKey(key);
        this.#endWrite(normalized);
        const stored = storedFormOfValue(value);
        this.#entries.set(
            normalized,
            stored === null || NEVER_CACHED.has(normalized)
                ? { kind: 'remote', stored: null, version }
                : { kind: 'present', stored, version }
        );
    }

    /** A value this client set without sending it (applying another device's change): held at the version held. */
    setLocal(key: unknown, stored: string | null) {
        this.#setLocal(normalizeConfigKey(key), stored);
    }

    /**
     * The version a read reply came with. Raises the held version only, and
     * leaves the value as it was; the value of a key read over RPC is not held.
     */
    noteVersion(key: unknown, version: number) {
        const normalized = normalizeConfigKey(key);
        const held = this.#entries.get(normalized);
        if (held !== undefined && held.version < version) {
            this.#entries.set(normalized, { ...held, version });
        }
    }

    /** The server keeps answering an older version than the one held (its database was replaced): it is the authority. */
    takeServerVersion(key: unknown, version: number) {
        this.#entries.set(normalizeConfigKey(key), { kind: 'remote', stored: null, version });
    }

    #setLocal(key: string, stored: string | null, version: number | null = null) {
        const held = this.#entries.get(key);
        const nextVersion = version ?? held?.version ?? 0;
        if (NEVER_CACHED.has(key)) {
            this.#entries.set(key, { kind: 'remote', stored: null, version: nextVersion });
            return;
        }
        this.#entries.set(
            key,
            stored === null
                ? { kind: 'missing', stored: null, version: nextVersion }
                : { kind: 'present', stored, version: nextVersion }
        );
    }

    #endWrite(key: string) {
        const left = (this.#inFlight.get(key) ?? 1) - 1;
        if (left <= 0) {
            this.#inFlight.delete(key);
        } else {
            this.#inFlight.set(key, left);
        }
    }
}
