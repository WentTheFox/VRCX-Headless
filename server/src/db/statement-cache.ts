/**
 * Prepared statements kept by SQL text, least recently used evicted first.
 *
 * Only statements with parameters are cached. Upstream inlines values into
 * the SQL in places (`saveMutualGraphSnapshot`, `addFriendLogHistoryArray`),
 * so their text is new on every call and caching them would only churn.
 * Statements whose bound parameter list grows with their input (a multi-row
 * `INSERT` with `@u0` ... `@n1999`) do enter the cache, one entry per length;
 * the bound keeps that in check.
 */
import type { DatabaseSync, StatementSync } from 'node:sqlite';

export const DEFAULT_STATEMENT_CACHE_SIZE = 256;

export class StatementCache {
    #db: DatabaseSync;
    #limit: number;
    /** `Map` keeps insertion order: the first key is the least recently used. */
    #entries: Map<string, StatementSync> = new Map();

    constructor(db: DatabaseSync, limit: number = DEFAULT_STATEMENT_CACHE_SIZE) {
        this.#db = db;
        this.#limit = Math.max(0, limit);
    }

    get size() {
        return this.#entries.size;
    }

    has(sql: string) {
        return this.#entries.has(sql);
    }

    /**
     * A prepared statement for `sql`, from the cache when `hasParams`.
     * Preparation errors (a syntax error, a missing table) are thrown as the
     * driver throws them, and nothing is cached.
     */
    prepare(sql: string, hasParams: boolean): StatementSync {
        if (!hasParams || this.#limit === 0) {
            return this.#db.prepare(sql);
        }
        const cached = this.#entries.get(sql);
        if (cached !== undefined) {
            this.#entries.delete(sql);
            this.#entries.set(sql, cached);
            return cached;
        }
        const statement = this.#db.prepare(sql);
        this.#entries.set(sql, statement);
        if (this.#entries.size > this.#limit) {
            this.#entries.delete(this.#entries.keys().next().value);
        }
        return statement;
    }

    clear() {
        this.#entries.clear();
    }
}
