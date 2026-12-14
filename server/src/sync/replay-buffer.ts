/**
 * The sync hub's memory of recent messages, so a client that reconnects
 * within a minute can be sent what it missed instead of rebuilding
 * (docs/architecture/sync-channel.md). Trimmed by age,
 * count and bytes, whichever bites first. The age limit is the one that
 * matters: a replayed frame raises its alerts as if it had just arrived, and
 * upstream itself drops alerts for events older than a minute.
 */

export type ReplayEntry = {
    seq: number;
    /** The serialised message, exactly as sent live. */
    text: string;
    bytes: number;
    /** When it was published, in `now()`'s clock. */
    at: number;
};

export type ReplayLimits = {
    maxAgeMs: number;
    maxCount: number;
    maxBytes: number;
};

export const DEFAULT_REPLAY_LIMITS: ReplayLimits = {
    maxAgeMs: 60_000,
    maxCount: 5_000,
    maxBytes: 16 * 1024 * 1024
};

export class ReplayBuffer {
    /** Slots before `#head` are emptied as they are dropped, so only the kept entries hold their text. */
    #entries: (ReplayEntry | undefined)[] = [];
    /** Index of the oldest kept entry; the array is compacted now and then rather than shifted per trim. */
    #head = 0;
    #bytes = 0;
    #lastSeq = 0;
    #limits: ReplayLimits;
    #now: () => number;

    constructor({ limits = {}, now = Date.now }: { limits?: Partial<ReplayLimits>; now?: () => number } = {}) {
        this.#limits = { ...DEFAULT_REPLAY_LIMITS, ...limits };
        this.#now = now;
    }

    get lastSeq(): number {
        return this.#lastSeq;
    }

    /** The oldest `seq` still kept, or null when empty. */
    get firstSeq(): number | null {
        return this.size > 0 ? this.#entries[this.#head].seq : null;
    }

    get size(): number {
        return this.#entries.length - this.#head;
    }

    get bytes(): number {
        return this.#bytes;
    }

    append(entry: ReplayEntry): void {
        this.#entries.push(entry);
        this.#bytes += entry.bytes;
        this.#lastSeq = entry.seq;
        this.trim();
    }

    /** Forgets everything kept, as a new epoch starts no earlier sequence to replay. */
    clear(): void {
        this.#entries = [];
        this.#head = 0;
        this.#bytes = 0;
        this.#lastSeq = 0;
    }

    /** Drops what is past any limit. */
    trim(): void {
        const oldest = this.#now() - this.#limits.maxAgeMs;
        while (this.size > 0) {
            const first = this.#entries[this.#head];
            if (this.size > this.#limits.maxCount || this.#bytes > this.#limits.maxBytes || first.at < oldest) {
                this.#bytes -= first.bytes;
                this.#entries[this.#head] = undefined;
                this.#head += 1;
                continue;
            }
            break;
        }
        if (this.#head > 1024 && this.#head * 2 > this.#entries.length) {
            this.#entries = this.#entries.slice(this.#head);
            this.#head = 0;
        }
    }

    /**
     * @returns The entries after `after`, in order, or null when the buffer no
     *   longer holds `after + 1` (or `after` is ahead of anything published)
     */
    slice(after: number): ReplayEntry[] | null {
        this.trim();
        if (after === this.#lastSeq) {
            return [];
        }
        if (after > this.#lastSeq || this.size === 0) {
            return null;
        }
        const first = this.#entries[this.#head];
        if (first.seq > after + 1) {
            return null;
        }
        return this.#entries.slice(this.#head + (after + 1 - first.seq));
    }
}
