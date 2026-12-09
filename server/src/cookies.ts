/**
 * Cookie jar with .NET-compatible persistence.
 *
 * `Dotnet/WebApi.cs` stores the whole jar as one row in the `cookies` table:
 *
 *     key = 'default';
 *     value = base64(JSON.stringify(List<System.Net.Cookie>));
 *
 * With System.Text.Json's default (PascalCase) property names. Nothing in
 * `src/**` ever parses that blob — `src/stores/auth.js` only moves it between
 * `WebApi.GetCookies()` and the `savedCredentials` config entry — so the format
 * is ours to choose. We deliberately keep .NET's, so the same database file
 * stays usable by the desktop app while the split is in progress.
 *
 * Note the `cookies` table is created by the C# side, *not* by the JS migration
 * layer, so this module creates it too.
 */
import { Cookie, CookieJar } from 'tough-cookie';

import { log } from './log.ts';

/**
 * .NET's `DateTime.MaxValue` as System.Text.Json renders it.
 *
 * `GetAllCookies()` (Dotnet/WebApi.cs:204) forces every cookie's expiry to this
 * before saving, so that session cookies survive a restart. Reproduce it or
 * logins do not persist.
 */
const DOTNET_MAX_DATE = '9999-12-31T23:59:59.9999999';

const COOKIE_ROW_KEY = 'default';

/**
 * @returns A System.Net.Cookie-shaped object
 */
function toDotNetCookie(cookie: import('tough-cookie').Cookie): Record<string, unknown> {
    return {
        Comment: '',
        CommentUri: null,
        HttpOnly: Boolean(cookie.httpOnly),
        Discard: false,
        // .NET writes domain cookies with a leading dot; tough-cookie tracks the
        // same distinction in `hostOnly` instead.
        Domain: cookie.hostOnly ? cookie.domain : `.${cookie.domain}`,
        Expired: false,
        Expires: DOTNET_MAX_DATE,
        Name: cookie.key,
        Path: cookie.path ?? '/',
        Port: '',
        Secure: Boolean(cookie.secure),
        TimeStamp: (cookie.creation instanceof Date ? cookie.creation : new Date()).toISOString(),
        Value: cookie.value,
        Version: 0
    };
}

/** A host as it appears in a URL: an IPv6 address needs brackets. */
function urlHost(domain: string): string {
    return domain.includes(':') && !domain.startsWith('[') ? `[${domain}]` : domain;
}

/**
 * @param entry A System.Net.Cookie-shaped object
 * @returns What to give `setCookieSync`: a cookie, or for a host-only one a
 *   `Set-Cookie` string, with the URL it came from
 */
function fromDotNetCookie(entry: Record<string, any>): { cookie: Cookie | string; url: string } | null {
    const name = entry.Name ?? entry.name;
    const value = entry.Value ?? entry.value;
    const rawDomain = entry.Domain ?? entry.domain ?? '';
    if (!name || !rawDomain) {
        return null;
    }

    const hostOnly = !rawDomain.startsWith('.');
    const domain = hostOnly ? rawDomain : rawDomain.slice(1);
    const path = entry.Path ?? entry.path ?? '/';
    const secure = Boolean(entry.Secure ?? entry.secure);
    const httpOnly = Boolean(entry.HttpOnly ?? entry.httpOnly);
    const url = `${secure ? 'https' : 'http'}://${urlHost(domain)}${path}`;

    if (hostOnly) {
        // As the server first received it: a Set-Cookie with no Domain,
        // against its host. A Cookie object naming an IP address as its
        // domain is refused as a public suffix, which lost every session
        // saved against an IP-addressed endpoint on restart. No Expires: the
        // cookie stays non-expiring, as below.
        const attributes = [`Path=${path}`, secure ? 'Secure' : '', httpOnly ? 'HttpOnly' : ''].filter(Boolean);
        return { cookie: [`${name}=${String(value ?? '')}`, ...attributes].join('; '), url };
    }

    const cookie = new Cookie({
        key: name,
        value: String(value ?? ''),
        domain,
        hostOnly,
        path,
        secure,
        httpOnly,
        // Session cookies were flattened to DateTime.MaxValue on save; keep them
        // non-expiring rather than trying to round-trip an unrepresentable date.
        expires: 'Infinity'
    });

    return { cookie, url };
}

export class CookieStore {
    #jar: CookieJar = new CookieJar();
    #sql: import('./db/database.ts').SQLiteContract | null = null;
    #dirty = false;
    /**
     * Counts every change to the jar. A save is asynchronous, so a cookie set
     * while it is in flight must keep the jar dirty: the save only clears the
     * flag if nothing changed after it took its copy.
     */
    #changes = 0;
    /** The latest save; the next one starts after it. Never rejects. */
    #saving: Promise<void> = Promise.resolve();

    /** @param sql `handle.sql`: the writer worker's gateway, or the in-process connection */
    async attach(sql: import('./db/database.ts').SQLiteContract) {
        this.#sql = sql;
        await sql.ExecuteNonQuery('CREATE TABLE IF NOT EXISTS `cookies` (`key` TEXT PRIMARY KEY, `value` TEXT)');
        return this;
    }

    #changed() {
        this.#dirty = true;
        this.#changes += 1;
    }

    get jar() {
        return this.#jar;
    }

    get isDirty() {
        return this.#dirty;
    }

    markDirty() {
        this.#changed();
    }

    /**
     * @param omit Names of cookies to leave out
     * @returns Value for the `Cookie` request header
     */
    headerFor(url: string, omit: readonly string[] = []): string {
        if (omit.length === 0) {
            return this.#jar.getCookieStringSync(url);
        }
        return this.#jar
            .getCookiesSync(url)
            .filter((cookie) => !omit.includes(cookie.key))
            .map((cookie) => cookie.cookieString())
            .join('; ');
    }

    /** @returns The value the jar would send for the cookie `name` to `url`, or null */
    valueFor(url: string, name: string): string | null {
        return this.#jar.getCookiesSync(url).find((cookie) => cookie.key === name)?.value ?? null;
    }

    /**
     * @param setCookieHeaders Raw `Set-Cookie` values
     * @param url The URL they came from
     */
    store(setCookieHeaders: string[], url: string) {
        for (const header of setCookieHeaders) {
            try {
                this.#jar.setCookieSync(header, url, { ignoreError: true });
                this.#changed();
            } catch (err) {
                log.debug('Ignoring unparseable Set-Cookie', err.message);
            }
        }
    }

    /**
     * The `WebApi.GetCookies()` contract: base64 of the .NET cookie array.
     */
    serialize(): string {
        // Matches WebApi.cs:242 — reading the blob marks the jar dirty so the
        // next save definitely writes, which is what persists a fresh login.
        this.#changed();
        const cookies = this.#jar
            .serializeSync()
            .cookies.map((raw) => Cookie.fromJSON(raw))
            .filter((cookie) => cookie !== null && cookie !== undefined)
            .map((cookie) => toDotNetCookie(cookie));
        return Buffer.from(JSON.stringify(cookies), 'utf8').toString('base64');
    }

    /**
     * The `WebApi.SetCookies(blob)` contract. Adds to the existing jar rather
     * than replacing it, matching `CookieContainer.Add`.
     *
     * @param blob Base64 of the .NET cookie array
     */
    deserialize(blob: string) {
        if (!blob) {
            return;
        }
        try {
            const parsed = JSON.parse(Buffer.from(blob, 'base64').toString('utf8'));
            if (!Array.isArray(parsed)) {
                return;
            }
            for (const entry of parsed) {
                const converted = fromDotNetCookie(entry);
                if (converted) {
                    this.#jar.setCookieSync(converted.cookie, converted.url, {
                        ignoreError: true
                    });
                }
            }
            this.#changed();
        } catch (err) {
            // WebApi.cs logs and continues here too; a corrupt blob must not
            // stop the process from starting.
            log.error(`Failed to set cookies: ${err.message}`);
        }
    }

    clear(): Promise<void> {
        this.#jar = new CookieJar();
        this.#changed();
        return this.save();
    }

    /**
     * Loads the persisted jar. Mirrors WebApi.cs:150.
     */
    async load() {
        if (!this.#sql) {
            return this;
        }
        try {
            const rows = await this.#sql.Execute('SELECT `value` FROM `cookies` WHERE `key` = @key', {
                '@key': COOKIE_ROW_KEY
            });
            if (rows.length > 0 && rows[0][0]) {
                this.deserialize(String(rows[0][0]));
                this.#dirty = false;
            }
        } catch (err) {
            log.error(`Failed to load cookies: ${err.message}`);
        }
        return this;
    }

    /**
     * Persists the jar if anything changed. Mirrors WebApi.cs:213. A failed
     * write leaves the jar dirty, so the next save tries again.
     *
     * Saves run one after another: the database may run two writes out of
     * the order they were issued in (an older one in the background lane
     * after a newer interactive one), and the older copy of the jar must
     * never land last. A save that finds the jar changed while it wrote
     * writes again.
     */
    save(): Promise<void> {
        const next = this.#saving.then(() => this.#saveUntilCurrent());
        this.#saving = next;
        return next;
    }

    async #saveUntilCurrent(): Promise<void> {
        while (this.#sql && this.#dirty) {
            const value = this.serialize();
            const savedAt = this.#changes;
            try {
                // oxlint-disable-next-line eslint/no-await-in-loop -- writes again only once the last write has landed
                await this.#sql.ExecuteNonQuery(
                    'INSERT OR REPLACE INTO `cookies` (`key`, `value`) VALUES (@key, @value)',
                    { '@key': COOKIE_ROW_KEY, '@value': value }
                );
            } catch (err) {
                log.error(`Failed to save cookies: ${err.message}`);
                return;
            }
            if (this.#changes === savedAt) {
                this.#dirty = false;
            }
        }
    }
}
