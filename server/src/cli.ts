#!/usr/bin/env node
/**
 * Database maintenance plus the VRChat session commands. The VRChat-session
 * commands (`login`, `whoami`, `logout`, `pipeline`) drive the real reactive
 * stores (`src/stores/auth.js`, `src/services/websocket.js`) via
 * `./session.ts`, not a bespoke scaffold — see phase 2b step 7 in CLAUDE.md
 * for why that's worth calling out. The HTTP `serve` command arrives in
 * phase 3.
 *
 * Always run through the loader:
 * node --import ./server/register-hooks.mts server/src/cli.ts <command>
 * or, from the repo root:  npm run server -- <command>
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { clearActivityCache, resetActivityCacheIfRulesChanged } from './activity-cache.ts';
import { removeObjectStrings } from './config-repair.ts';
import { repairEarlyLeaves } from './early-leave-repair.ts';
import { mountHeadlessApp } from './app.ts';
import { attachSettingsStores } from './commit/settings-apply.ts';
import { useTrayDotSettingsStore } from '../../vrcx-patched/src/stores/settings/trayDot.js';
import {
    clampTempAutoAcceptHours,
    useTempAutoAcceptSettingsStore
} from '../../vrcx-patched/src/stores/settings/tempAutoAccept.js';
import {
    setTempAutoAcceptEnabled,
    setTempAutoAcceptUserIds
} from '../../vrcx-patched/src/shared/utils/tempAutoAccept.js';
import { setNoticePublisher, watchDialogNotices } from './commit/notices.ts';
import { createTempAutoAccept, installTempAutoAccept } from './features/temp-auto-accept.ts';
import { installNotificationRelay } from './sync/notification-relay.ts';
import { backupDatabaseBeforeStartup, resolveBackupCount } from './db/backup.ts';
import { applyPendingImport, hasPendingImport, ImportError, IMPORT_EXIT_CODE, stageImportFile } from './db/import.ts';
import {
    migrate,
    openDatabase,
    closeAfterFailedStart,
    quietShutdownErrors,
    readTargetDatabaseVersion,
    settleWrites,
    shutdownDatabase
} from './db/database.ts';
import { assertSqliteVersion } from './db/sqlite-version.ts';
import { startDevicePruning } from './device/store.ts';
import { buildServerVersion, buildUserAgent, readForkVersion, readVersion } from './globals.ts';
import {
    createFavouritesRefresh,
    installFavouritesRefresh,
    loadFavouritesLoaders
} from './ingest/favourites-refresh.ts';
import { loadRestApplyFunctions } from './ingest/rest-apply.ts';
import { startDeviceIngest } from './ingest/serve-ingest.ts';
import { installRestObserver } from './ingest/rest-observer.ts';
import { setServerTotp } from './http-auth.ts';
import { createHttpServer } from './http-server.ts';
import { loadOidcConfig } from './oidc.ts';
import { createPublicApiServer, isApiEnabled } from './public-api.ts';
import { acquireLock, installLockReleaseOnExit, isLocked, releaseLock, waitForForeignLock } from './lock.ts';
import { log } from './log.ts';
import { resolveDatabasePath } from './paths.ts';
import { ask, askHidden } from './prompt.ts';
import { warnPrimaryPasswordStored } from './rpc-access.ts';
import {
    accountReady,
    isSignedIn,
    loginWithCredentials,
    logoutSession,
    restoreNow,
    restoreSession,
    scheduleSessionRestoreRetries,
    startUpdateLoopOnce,
    superviseSession,
    waitForPipelineConnected,
    whenAccountInitialised,
    wsState
} from './session.ts';
import { onClientSignedIn } from './shims/webapi.ts';
import { createSyncHub } from './sync/hub.ts';
import { installPipelineTap, isPipelineUrl } from './sync/pipeline-tap.ts';
import { startPresence } from './presence-watch.ts';
import type { PresenceFeed } from './presence.ts';
import { parseMajorMinor } from '../../shared/protocol/version.ts';
import { fenceSQLite } from './db/connection.ts';
import { FENCE_MESSAGE, fenceFlag } from './db/fence.ts';
import { generateTotpSecret, totpProvisioningUri, verifyTotpCode } from './totp.ts';
import { checkForUpdate } from './update-check.ts';
import { publicOriginFromEnv } from './request-origin.ts';
import { assertUpdateRepoEnv, warnIgnoredUpdateRepo } from './update-release.ts';
import { checkForWebBundleUpdate } from './web-bundle.ts';
import { flushCookies, installWebApi } from './webapi-init.ts';
import { userRequest } from '../../vrcx-patched/src/api';

import { AppDebug } from '../../vrcx-patched/src/services/appConfig.js';
import { watchState } from '../../vrcx-patched/src/services/watchState.js';
import { watch } from 'vue';
import { storeToRefs } from 'pinia';
import { closeWebSocket } from '../../vrcx-patched/src/services/websocket.js';

/** The minute health line goes to the info log once in this many minutes; every minute at debug. */
const HEALTH_INFO_EVERY_TICKS = 60;

const noop = () => {};

const USAGE = `vrcx-headless server

Usage: cli.js <command> [options]

Database:
  info                 Show where the database lives and what version it is
  migrate [--user=ID] [--force]
                        Run the JS migration layer against the database.
                        Refuses if \`serve\`/\`pipeline\` currently hold the
                        database's write lock, unless --force is given.
  tables               Print row counts for the main tables
  query <sql>          Run a read-only SQL query and print positional rows
  reset-activity-cache Wipe the cached Activity/Overlap tables (they rebuild
                        automatically from gamelog/feed data). Use this once
                        after upgrading to a build with the desktop-agent-
                        bounded overlap fix, to clear out any "100% overlap"
                        numbers computed by the old, unbounded logic — see
                        CLAUDE.md's activity.js/clock.js patch entry. Refuses
                        while \`serve\`/\`pipeline\` hold the write lock, same
                        as \`migrate\`, since \`serve\` also caches these
                        tables in memory and won't see the reset until it
                        restarts anyway.
  dedupe-group-changes [--apply] [--force]
                        Remove duplicate \`groupChange\` notifications (same
                        group + message within 10s, written once per connected
                        client before the feed-dedup fix). Dry run unless
                        --apply is given; --apply first writes a
                        \`.pre-dedupe-<timestamp>.bak\` copy next to the
                        database. Refuses while \`serve\`/\`pipeline\` hold the
                        write lock, unless --force is given.
  import <file>         Replace this server's database with a VRCX.sqlite3 from
                        a desktop client (a closed database or a VACUUM INTO
                        snapshot). The current database is backed up first and
                        the server's TOTP/session secrets and API keys are
                        kept. While \`serve\` runs the file is only staged and
                        applied when it next starts; otherwise it is applied
                        at once. The desktop client's "Switch to headless
                        server" does the same over HTTP.
  check-update [--force] [--json]
                        Check GitHub for a newer upstream VRCX release and
                        whether this fork already has a matching release.
                        Exits 1 specifically when a sync is needed and no
                        fork release exists for it yet (not an error) —
                        --force bypasses the 6h cache
  update-web-bundle [--force]
                        Download the newest PATCH release's web client bundle
                        into the data directory and serve it from there. No
                        restart needed: \`serve\` picks it up on the next page
                        load. Normally happens automatically on a client's
                        update check; --force bypasses the 30-minute cache

VRChat session:
  login                Log in to VRChat (prompts for credentials and 2FA)
  whoami               Show the currently logged-in VRChat account
  logout               Clear the stored session (keeps saved credentials)
  pipeline             Connect to the VRChat event pipeline and stream events

Transport:
  setup-totp           Set up the TOTP secret that protects the HTTP/WS
                        server (scan/enter it in a 2FA app, e.g. Bitwarden)
  serve                Start the HTTP/WS server (TOTP auth, /api/rpc,
                        /api/sync) and the updateLoop daemon

Options:
  --db=PATH            Use this database file instead of the resolved one
  --db-backups=N       Keep N gzip-compressed startup safety copies of the
                        database, in a \`backups/\` folder next to it (default 5;
                        0 disables). The copy is taken by \`serve\` before the
                        app opens the database, so a bad migration or write
                        cannot destroy the previous state
  --user=ID            VRChat user id, for per-user table creation
  --create             Allow creating the database if it does not exist
  --force              For \`migrate\`/\`reset-activity-cache\`: run even if
                        the write lock is held
  --username=NAME      Skip the username prompt
  --endpoint=URL       Custom API endpoint
  --websocket=URL      Custom pipeline endpoint
  --tls-cert=PATH      PEM certificate file, for \`serve\` over HTTPS
  --tls-key=PATH       PEM private key file, for \`serve\` over HTTPS
  --trust-proxy        Trust X-Forwarded-Proto from a reverse proxy that
                        terminates TLS in front of \`serve\` (nginx, Caddy, …)
                        — without it, the session cookie never gets the
                        \`Secure\` flag in that deployment, since \`serve\`'s
                        own listener genuinely is plain HTTP. Also trusts
                        X-Forwarded-Host for the browser Origin check

Environment:
  VRCX_DATABASE        Absolute path to VRCX.sqlite3
  VRCX_DATA_DIR        VRCX app data directory
  VRCX_DB_BACKUPS      Gzip-compressed startup safety copies of the database
                       to keep (default 5; 0 disables) - see \`backups/\` next
                       to it
  VRCX_LOG_LEVEL       debug | info | warn | error   (default: info)
  VRCHAT_PASSWORD      Password for a non-interactive login
  VRCHAT_2FA_CODE      Two-factor code for a non-interactive login
  VRCHAT_2FA_SECRET    Base32 TOTP secret from the VRChat account's own
                       authenticator enrollment — generates a fresh code on
                       every login/re-login, unlike VRCHAT_2FA_CODE (which is
                       one code, good for one login). Needed for auto-login
                       retries to survive a full re-login unattended.
  VRCX_SERVER_TOTP_SECRET
                       Base32 TOTP secret for \`serve\`, instead of \`setup-totp\`
  VRCX_SERVER_HOST     HTTP/WS bind address                (default: 0.0.0.0)
  VRCX_SERVER_PORT     HTTP/WS bind port                   (default: 9000)
  VRCX_UPDATE_REPO     GitHub repo clients update from (default: this fork)
  VRCX_ALLOW_CLIENT_UPDATE_REPO
                       1 lets clients choose the update repo in Settings
  VRCX_WEB_BUNDLE_UPDATE
                       0 disables the automatic web client bundle update
                       (default: on); \`update-web-bundle\` still works
  VRCX_SERVER_TLS_CERT PEM certificate file, instead of --tls-cert
  VRCX_SERVER_TLS_KEY  PEM private key file, instead of --tls-key
  VRCX_SERVER_TRUST_PROXY
                       1 to trust X-Forwarded-Proto, instead of --trust-proxy
  VRCX_PUBLIC_ORIGIN   The URL browsers use to reach \`serve\` (e.g.
                       https://vrcx.example.org). Browsers send no
                       Sec-Fetch-Site over plain HTTP except to localhost;
                       there, set it when a reverse proxy rewrites Host
  VRCX_OIDC_ISSUER     OpenID Connect provider URL (e.g. https://id.example.com);
                       turns on "Sign in with ...", which REPLACES the TOTP code
  VRCX_OIDC_CLIENT_ID  Its public (PKCE) client's ID
  VRCX_OIDC_REDIRECT_BASE
                       This server's public URL; the provider client's callback
                       is <it>/api/web/oidc/callback
  VRCX_OIDC_GROUP      Only members of this provider group may sign in
                       (default: anyone the provider client allows)
  VRCX_OIDC_NAME       Label for the button, "Sign in with <name>"
                       (default: single sign-on)

  Both a cert and a key are required to serve over HTTPS; \`serve\` refuses
  to start on a partial pair rather than silently falling back to HTTP.
  Without either, \`serve\` stays plain HTTP — put a reverse proxy in front
  for TLS instead, or provide both here directly.
`;

function parseArgs(argv: string[]) {
    const flags: Record<string, string | true> = {};
    const positional: string[] = [];
    for (const arg of argv) {
        if (arg.startsWith('--')) {
            const [key, value] = arg.slice(2).split('=');
            flags[key] = value ?? true;
        } else {
            positional.push(arg);
        }
    }
    return { flags, positional };
}

/**
 * Everything the VRChat-session commands need: `window.SQLite` (via
 * `openDatabase`, already done by the caller), `window.WebApi`, and the
 * mounted app so `login()`/`autoLoginAfterMounted()`/etc. can actually run.
 */
async function bootstrapSession(
    handle: import('./db/database.ts').DatabaseHandle
): Promise<Awaited<ReturnType<typeof mountHeadlessApp>>> {
    await installWebApi(handle, { userAgent: buildUserAgent(readVersion()) });
    return mountHeadlessApp();
}

/**
 * Lets the server apply what clients fetch through it to its own stores, and
 * reload its favourites when a client changes them.
 */
async function installRestObservation(
    stores: Awaited<ReturnType<typeof mountHeadlessApp>>['stores'],
    publish: (message: { t: string; [key: string]: unknown }) => void
) {
    installRestObserver({
        publish,
        currentUserId: () => (watchState.isLoggedIn ? (stores.user.currentUser?.id ?? null) : null),
        apply: await loadRestApplyFunctions()
    });
    installFavouritesRefresh(createFavouritesRefresh(await loadFavouritesLoaders()));
}

/**
 * What the server does on the user's behalf, and tells every client about:
 * the automatic replies to pipeline notifications (clients receive each
 * notification once the server has handled it), the temporary auto-accept
 * list those replies read, and the toasts and dialogs that say what it did.
 */
async function installAutomaticActions(
    stores: Awaited<ReturnType<typeof mountHeadlessApp>>['stores'],
    handle: import('./db/database.ts').DatabaseHandle,
    publish: (message: { t: string; [key: string]: unknown }) => void
) {
    setNoticePublisher(publish);
    const { inventoryBundleDialog, freeStoreItemDialog } = storeToRefs(stores.notification);
    watchDialogNotices({ inventoryBundleDialog, freeStoreItemDialog });
    const settings = useTempAutoAcceptSettingsStore();
    const list = createTempAutoAccept({
        config: handle.configRepository,
        publish,
        setEnabled: setTempAutoAcceptEnabled,
        setUserIds: setTempAutoAcceptUserIds,
        hours: () => clampTempAutoAcceptHours(settings.hours)
    });
    await list.load();
    watch(
        () => settings.hours,
        () => list.hoursChanged()
    );
    installTempAutoAccept(list);
    // An automatic reply never reads a list whose time is up, even if its timer is late.
    installNotificationRelay(stores.notification, publish, () => list.settleNow());
}

/**
 * Reads `--tls-cert`/`--tls-key` (or their env var equivalents) into PEM
 * file contents for `createHttpServer`'s `tls` option. A cert with no key
 * (or vice versa) is a config mistake, not a fallback-to-HTTP situation —
 * `serve` should refuse to start rather than silently serve plaintext when
 * the operator clearly intended HTTPS.
 */
function resolveTlsOptions(flags: Record<string, any>): { cert: Buffer; key: Buffer } | undefined {
    const certPath = typeof flags['tls-cert'] === 'string' ? flags['tls-cert'] : process.env.VRCX_SERVER_TLS_CERT;
    const keyPath = typeof flags['tls-key'] === 'string' ? flags['tls-key'] : process.env.VRCX_SERVER_TLS_KEY;

    if (!certPath && !keyPath) {
        return undefined;
    }
    if (!certPath || !keyPath) {
        throw new Error(
            'Both a TLS certificate and key are required for HTTPS (--tls-cert/--tls-key or VRCX_SERVER_TLS_CERT/VRCX_SERVER_TLS_KEY) — only one was given.'
        );
    }
    return { cert: readFileSync(certPath), key: readFileSync(keyPath) };
}

function resolveTrustProxy(flags: Record<string, any>): boolean {
    if (flags['trust-proxy'] === true) {
        return true;
    }
    return process.env.VRCX_SERVER_TRUST_PROXY === '1';
}

async function runLogin(handle: import('./db/database.ts').DatabaseHandle, flags: Record<string, any>) {
    const username = typeof flags.username === 'string' ? flags.username : await ask('VRChat username or email: ');
    const password = process.env.VRCHAT_PASSWORD ?? (await askHidden('VRChat password: '));

    if (!username || !password) {
        throw new Error('A username and password are required');
    }

    const { stores } = await bootstrapSession(handle);
    const user = await loginWithCredentials(stores, {
        username,
        password,
        endpoint: typeof flags.endpoint === 'string' ? flags.endpoint : '',
        websocket: typeof flags.websocket === 'string' ? flags.websocket : ''
    });

    console.log(`Logged in as ${user.displayName} (${user.id})`);
    return 0;
}

/**
 * `acquireLock`'s `onLost`, as a promise: resolves if another process takes
 * the write lock over while this one runs (see `lock.ts`). Reporting the loss
 * also fences the database at once (`fenceSQLite`): from then on every
 * statement fails, queued ones and startup's included, so nothing this
 * process still has running (the update loop, the pipeline, a migration)
 * writes alongside the new holder while it shuts down.
 */
function lockLossSignal(): { lost: Promise<void>; report: () => void } {
    let report: () => void = noop;
    const lost = new Promise<void>((resolve) => {
        report = () => {
            fenceSQLite(new Error(FENCE_MESSAGE));
            resolve(undefined);
        };
    });
    return { lost, report };
}

/**
 * The writer worker's death, as a promise. It is logged here; the process
 * then shuts down and exits non-zero, as on a lost lock, since a writer
 * started again in this process could resume inside a transaction.
 */
function writerExitSignal(): { exited: Promise<void>; report: (err: Error) => void } {
    let report: (err: Error) => void = noop;
    const exited = new Promise<void>((resolve) => {
        report = (err) => {
            log.error('The database writer stopped unexpectedly; shutting down', { message: err.message });
            resolve(undefined);
        };
    });
    return { exited, report };
}

/**
 * Waits for Ctrl-C/SIGTERM, or for the write lock to be lost (`lock.ts` has
 * already logged that), or for the database writer to die.
 *
 * @param [importStaged] Resolves once a database import is staged: a clean stop, so it is applied on
 *   restart
 * @returns Whether it was the lock: the process must then exit non-zero, with nothing to flush
 */
function waitForShutdown(
    lockLost: Promise<void>,
    writerExited: Promise<void>,
    importStaged: Promise<void> = new Promise(() => {})
): Promise<boolean> {
    return new Promise((resolve) => {
        process.on('SIGINT', () => resolve(false));
        process.on('SIGTERM', () => resolve(false));
        void lockLost.then(() => resolve(true));
        void writerExited.then(() => resolve(true));
        void importStaged.then(() => resolve(false));
    });
}

/** The file `openDatabase` would open for `--db`, so a command can check its lock before opening it. */
function targetDatabasePath(databasePath: string | undefined): string {
    return databasePath ? path.resolve(databasePath) : resolveDatabasePath().databasePath;
}

/** How long shutdown waits for the cookie jar's last save. */
const COOKIE_FLUSH_MS = 1000;

async function main() {
    const { flags, positional } = parseArgs(process.argv.slice(2));
    const command = positional[0];

    if (!command || flags.help) {
        console.log(USAGE);
        return 0;
    }

    // Before anything opens the file, so `serve` refuses before its backup,
    // the import and the database. `check-update` never opens it.
    if (command !== 'check-update') {
        assertSqliteVersion();
    }

    const openOptions = {
        databasePath: typeof flags.db === 'string' ? flags.db : undefined,
        create: flags.create === true || command === 'migrate',
        readOnly: command === 'query' || command === 'tables'
    };

    if (command === 'info') {
        const resolved = resolveDatabasePath();
        const handle = await openDatabase({ ...openOptions, create: false });
        await handle.configRepository.init();
        const version = await handle.configRepository.getInt('VRCX_databaseVersion', 0);
        const tables = handle.sqlite.Execute("SELECT COUNT(*) FROM sqlite_schema WHERE type = 'table'");
        const lastUser = await handle.configRepository.getString('lastUserLoggedIn', '');
        console.log(`app data directory : ${resolved.appDataDirectory}`);
        console.log(`database           : ${handle.databasePath}`);
        console.log(`resolved via       : ${openOptions.databasePath ? '--db argument' : resolved.source}`);
        console.log(`schema version     : ${version} (target ${readTargetDatabaseVersion()})`);
        console.log(`tables             : ${tables[0]?.[0] ?? 0}`);
        console.log(`logged in as       : ${lastUser || '(nobody)'}`);
        console.log(`user agent         : ${buildUserAgent(readVersion())}`);
        console.log(
            `server version     : ${buildServerVersion(readForkVersion(), readVersion())} (vrcx ${readVersion()})`
        );
        await handle.close();
        return 0;
    }

    if (command === 'migrate') {
        // Before the database opens: opening it runs DDL of its own (the server's tables), a second writer beside a
        // live one on the first run after an upgrade.
        const databasePath = targetDatabasePath(openOptions.databasePath);
        const lockState = isLocked(databasePath);
        if (lockState.locked && flags.force !== true) {
            throw new Error(
                `${databasePath} is currently held by pid ${lockState.pid} (serve/pipeline). ` +
                    'Migrating a live database is the riskiest way to corrupt it — stop that process first, ' +
                    'or pass --force if you are certain it is safe.'
            );
        }
        const handle = await openDatabase(openOptions);
        const result = await migrate(handle, {
            userId: typeof flags.user === 'string' ? flags.user : undefined
        });
        await handle.close();
        console.log(
            result.migrated
                ? `Migrated ${result.fromVersion} -> ${result.toVersion}`
                : `Already at version ${result.fromVersion}`
        );
        return 0;
    }

    if (command === 'tables') {
        const handle = await openDatabase({ ...openOptions, create: false });
        const names = handle.sqlite
            .Execute("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .map((row) => String(row[0]));
        for (const name of names) {
            const count = handle.sqlite.Execute(`SELECT COUNT(*) FROM "${name.replaceAll('"', '""')}"`);
            console.log(`${String(count[0]?.[0] ?? 0).padStart(9)}  ${name}`);
        }
        await handle.close();
        return 0;
    }

    if (command === 'reset-activity-cache') {
        const databasePath = targetDatabasePath(openOptions.databasePath);
        const lockState = isLocked(databasePath);
        if (lockState.locked && flags.force !== true) {
            throw new Error(
                `${databasePath} is currently held by pid ${lockState.pid} (serve/pipeline). ` +
                    'That process caches these tables in memory and would just overwrite the reset on its next write — ' +
                    'stop it first (it will rebuild correctly on restart), or pass --force to reset anyway.'
            );
        }
        const handle = await openDatabase({ ...openOptions, create: false });
        const cleared = await clearActivityCache(handle.sql);
        for (const { name, cleared: count } of cleared) {
            console.log(`cleared ${String(count).padStart(9)} row(s) from ${name}`);
        }
        if (cleared.length === 0) {
            console.log('No activity cache tables found (nothing to reset).');
        } else {
            console.log(
                '\nDone. These tables rebuild automatically from gamelog_location/feed_online_offline ' +
                    'the next time each dialog is opened.'
            );
        }
        await handle.close();
        return 0;
    }

    if (command === 'dedupe-group-changes') {
        const databasePath = targetDatabasePath(openOptions.databasePath);
        const lockState = isLocked(databasePath);
        if (lockState.locked && flags.force !== true) {
            throw new Error(
                `${databasePath} is currently held by pid ${lockState.pid} (serve/pipeline) — ` +
                    'stop it first, or pass --force to run anyway.'
            );
        }
        const handle = await openDatabase({ ...openOptions, create: false });
        const windowMs = 10_000;
        const tableNames = handle.sqlite
            .Execute(
                "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE '%\\_notifications' ESCAPE '\\'"
            )
            .map((row) => String(row[0]));
        const plan: [string, string[]][] = [];
        for (const name of tableNames) {
            const quoted = `"${name.replaceAll('"', '""')}"`;
            const rows = handle.sqlite.Execute(
                `SELECT id, created_at, sender_user_id, message FROM ${quoted} WHERE type = 'groupChange' ORDER BY created_at, id`
            );
            const lastKept = new Map();
            const doomed: string[] = [];
            for (const [id, createdAt, sender, message] of rows) {
                const key = `${sender}\u0000${message}`;
                const time = Date.parse(createdAt);
                const prev = lastKept.get(key);
                if (prev !== undefined && Math.abs(time - prev) <= windowMs) {
                    doomed.push(String(id));
                } else {
                    lastKept.set(key, time);
                }
            }
            console.log(`${name}: ${rows.length} groupChange row(s), ${doomed.length} duplicate(s)`);
            plan.push([quoted, doomed]);
        }
        const total = plan.reduce((sum, [, ids]) => sum + ids.length, 0);
        if (flags.apply !== true) {
            console.log(`\nDry run: ${total} row(s) would be deleted. Re-run with --apply to delete them.`);
        } else if (total > 0) {
            const backup = `${handle.databasePath}.pre-dedupe-${new Date().toISOString().replaceAll(/[:.]/g, '-')}.bak`;
            handle.sqlite.ExecuteNonQuery(`VACUUM INTO '${backup.replaceAll("'", "''")}'`);
            console.log(`\nBackup written to ${backup}`);
            for (const [quoted, ids] of plan) {
                for (const id of ids) {
                    handle.sqlite.ExecuteNonQuery(`DELETE FROM ${quoted} WHERE id = @id`, { '@id': id });
                }
            }
            console.log(`Deleted ${total} duplicate row(s).`);
        } else {
            console.log('\nNothing to delete.');
        }
        await handle.close();
        return 0;
    }

    if (command === 'query') {
        const sql = positional.slice(1).join(' ');
        if (!sql) {
            console.error('query requires a SQL statement');
            return 2;
        }
        const handle = await openDatabase({ ...openOptions, create: false });
        for (const row of handle.sqlite.Execute(sql)) {
            console.log(JSON.stringify(row));
        }
        await handle.close();
        return 0;
    }

    if (command === 'check-update') {
        const result = await checkForUpdate({ force: flags.force === true });
        if (flags.json === true) {
            console.log(JSON.stringify(result));
        } else {
            console.log(`current VRCX version : ${result.currentVrcxVersion}`);
            console.log(`latest VRCX version  : ${result.latestVrcxVersion}`);
            if (!result.vrcxUpdateAvailable) {
                console.log('Up to date with upstream.');
            } else if (result.forkReleaseAvailable) {
                console.log(`Upstream update available — fork release already exists: ${result.forkReleaseTag}`);
            } else {
                console.log('Upstream update available — no matching fork release yet.');
                console.log(`Open an issue: ${result.issueUrl}`);
            }
        }
        // Non-zero specifically means "a sync is needed and nobody's cut a
        // release for it yet" — not an error — so the scheduled CI workflow
        // (task: daily check) can key off the exit code directly, the same
        // way `git diff --exit-code` uses its own exit code as a signal.
        return result.vrcxUpdateAvailable && !result.forkReleaseAvailable ? 1 : 0;
    }

    if (command === 'update-web-bundle') {
        // Same config path as `serve`'s automatic check (with
        // VRCX_ALLOW_CLIENT_UPDATE_REPO=1 it reads the shared
        // VRCX_forkUpdateRepo setting), so the database has to be open.
        const handle = await openDatabase({ ...openOptions, create: false });
        try {
            const result = await checkForWebBundleUpdate({
                force: flags.force === true,
                manual: true
            });
            console.log(JSON.stringify(result, null, 4));
            return 0;
        } finally {
            await handle.close();
        }
    }

    if (command === 'login') {
        // On the writer worker like the long-running commands, but without
        // the write lock: a login beside a running `serve` is allowed.
        const handle = await openDatabase({ ...openOptions, create: false, connection: 'worker' });
        try {
            return await runLogin(handle, flags);
        } finally {
            // Upstream saves the credentials after a read it does not await:
            // let that land, then write whatever is still queued.
            await settleWrites(handle);
            await handle.close();
        }
    }

    if (command === 'whoami') {
        const handle = await openDatabase({ ...openOptions, create: false });
        try {
            const { stores } = await bootstrapSession(handle);
            const user = await restoreSession(stores);
            if (!user?.id) {
                throw new Error('Not logged in, or the stored session is no longer valid. Run `login`.');
            }
            console.log(`${user.displayName} (${user.id})`);
            console.log(`status   : ${user.status ?? 'unknown'}`);
            console.log(`friends  : ${user.friends?.length ?? 0}`);
            console.log(`endpoint : ${AppDebug.endpointDomain}`);
            return 0;
        } finally {
            await handle.close();
        }
    }

    if (command === 'logout') {
        const handle = await openDatabase({ ...openOptions, create: false });
        try {
            const { stores } = await bootstrapSession(handle);
            await logoutSession(stores);
            console.log('Logged out; saved credentials kept.');
            return 0;
        } finally {
            await handle.close();
        }
    }

    if (command === 'pipeline') {
        const databasePath = openOptions.databasePath
            ? path.resolve(openOptions.databasePath)
            : resolveDatabasePath().databasePath;
        if (!existsSync(databasePath)) {
            // Its usual "No VRCX database at ..." error, before the lock.
            await openDatabase({ ...openOptions, create: false });
        }
        // The lock before the writer opens the file, as `serve` does.
        await waitForForeignLock(databasePath);
        const lockLoss = lockLossSignal();
        const writerExit = writerExitSignal();
        acquireLock(databasePath, { onLost: lockLoss.report, fence: fenceFlag });
        installLockReleaseOnExit(databasePath);
        let handle: import('./db/database.ts').DatabaseHandle;
        try {
            handle = await openDatabase({
                ...openOptions,
                create: false,
                connection: 'worker',
                onWriterExit: writerExit.report
            });
        } catch (err) {
            releaseLock(databasePath);
            throw err;
        }
        let stores: Awaited<ReturnType<typeof bootstrapSession>>['stores'];
        try {
            ({ stores } = await bootstrapSession(handle));
            const user = await restoreSession(stores);
            if (!user?.id) {
                throw new Error('Not logged in, or the stored session is no longer valid. Run `login`.');
            }
            await waitForPipelineConnected();
        } catch (err) {
            // As `serve` does: what is queued is written before the lock goes.
            await closeAfterFailedStart(handle, databasePath);
            throw err;
        }
        // Real self-rescheduling daemon loop (phase 2b step 8): friend/group
        // refresh, DB optimize, etc. Started here rather than in
        // bootstrapSession/mountHeadlessApp, since one-shot commands
        // (login/whoami/logout) have no use for a recurring timer that
        // outlives them by one tick before the process exits anyway.
        startUpdateLoopOnce(stores);
        console.log('Streaming pipeline events. Press Ctrl-C to stop.');
        let lastMessageCount = wsState.messageCount;
        const interval = setInterval(() => {
            if (wsState.messageCount === lastMessageCount) return;
            lastMessageCount = wsState.messageCount;
            console.log(`pipeline messages received: ${wsState.messageCount}`);
        }, 1000);
        const lostLock = await waitForShutdown(lockLoss.lost, writerExit.exited);
        clearInterval(interval);
        // Same order as `serve`: producers stop, the database drains and closes, then the lock goes.
        closeWebSocket();
        quietShutdownErrors();
        await shutdownDatabase(handle, { lostLock });
        releaseLock(handle.databasePath);
        console.log(`\nReceived ${wsState.messageCount} events (${wsState.bytesReceived} bytes)`);
        return lostLock ? 1 : 0;
    }

    if (command === 'setup-totp') {
        const handle = await openDatabase({ ...openOptions, create: false });
        try {
            const secret = generateTotpSecret();
            const uri = totpProvisioningUri(secret, 'serve');
            console.log('Scan or paste this into your 2FA app:\n');
            console.log(`  Secret: ${secret}`);
            console.log(`  URI:    ${uri}\n`);
            console.log(
                'Nothing is saved yet — enter the current code from your app below to confirm it was set up correctly.'
            );
            for (;;) {
                // oxlint-disable-next-line eslint/no-await-in-loop -- each prompt waits for the answer to the last
                const code = await ask('6-digit code (blank to cancel): ');
                if (!code) {
                    console.log('Cancelled — no secret was saved.');
                    return 1;
                }
                if (verifyTotpCode(secret, code.trim())) {
                    // oxlint-disable-next-line eslint/no-await-in-loop -- runs once, then returns
                    await setServerTotp(handle, secret);
                    console.log('TOTP secret saved.');
                    return 0;
                }
                console.log("That code didn't match — try again.");
            }
        } finally {
            await handle.close();
        }
    }

    if (command === 'import') {
        const file = positional[1];
        if (!file) {
            console.error('Usage: import <file>\n');
            return 2;
        }
        const databasePath = openOptions.databasePath
            ? path.resolve(openOptions.databasePath)
            : resolveDatabasePath().databasePath;
        try {
            const staged = stageImportFile(path.resolve(file), databasePath);
            console.log(`Staged ${staged.bytes} bytes (schema version ${staged.version}).`);
        } catch (err) {
            // `main()` prints a plain message for an Error; the status code is for HTTP.
            throw err instanceof ImportError ? new Error(err.message) : err;
        }
        if (isLocked(databasePath).locked) {
            console.log('serve/pipeline is running: the import is applied the next time serve starts.');
            return 0;
        }
        mkdirSync(path.dirname(databasePath), { recursive: true });
        acquireLock(databasePath);
        try {
            await applyPendingImport(databasePath, { keep: resolveBackupCount({ flags }) });
        } finally {
            releaseLock(databasePath);
        }
        console.log(`Imported into ${databasePath}.`);
        return 0;
    }

    if (command === 'serve') {
        const tls = resolveTlsOptions(flags);
        const trustProxy = resolveTrustProxy(flags);
        const oidc = loadOidcConfig(); // throws on a half-configured setup
        const publicOrigin = publicOriginFromEnv(); // throws on a value that is not a URL
        const databasePath = openOptions.databasePath
            ? path.resolve(openOptions.databasePath)
            : resolveDatabasePath().databasePath;

        // `serve` never creates a database, and the lockfile can't be written
        // into a directory that does not exist either. Let `openDatabase()`
        // produce its usual "No VRCX database at ..." error first, so a fresh
        // install still gets that instead of an ENOENT from the lock.
        if (!existsSync(databasePath) && !hasPendingImport(databasePath)) {
            await openDatabase({ ...openOptions, create: false });
        }

        // Hold the write lock before the backup *and* before the listener:
        // no other `serve`/`pipeline` can write while the snapshot is taken,
        // and a second instance fails here instead of after binding the port.
        // A lock left by a hard-killed container is waited out first.
        await waitForForeignLock(databasePath);
        const lockLoss = lockLossSignal();
        const writerExit = writerExitSignal();
        acquireLock(databasePath, { onLost: lockLoss.report, fence: fenceFlag });
        installLockReleaseOnExit(databasePath);

        // Filled in by `openDatabase()` below. The HTTP listener starts
        // before that (and before the startup backup) so a client connecting
        // during the backup waits for the database instead of getting
        // ECONNREFUSED; the gate in `createHttpServer` holds its requests
        // until `markReady()`.
        const handle: import('./db/database.ts').DatabaseHandle = {
            databasePath,
            sqlite: null,
            sql: null,
            database: null,
            dbVars: null,
            configRepository: null as any,
            close: () => Promise.resolve()
        };
        let stores: Awaited<ReturnType<typeof bootstrapSession>>['stores'] = null;
        // What keeps writing on its own, stopped before the database closes.
        let stopSupervisor: () => void = noop;
        let stopDevicePruning: () => void = noop;
        let stoppingRetries: Promise<() => void> = Promise.resolve(noop);
        // `PUT /api/import` (db/import.ts) stages a database and stops the
        // server so the next start swaps it in.
        let importWasStaged = false;
        let markImportStaged: () => void = noop;
        const importStaged = new Promise<void>((resolve) => {
            markImportStaged = () => {
                importWasStaged = true;
                resolve(undefined);
            };
        });

        let markReady: (value?: any) => void;
        let markFailed: (reason?: any) => void;
        const ready = new Promise<void>((resolve, reject) => {
            markReady = resolve;
            markFailed = reject;
        });
        // `main()`'s catch reports startup failures; this only keeps the
        // gate's promise from also producing an unhandled rejection.
        ready.catch(() => {});

        let server: import('node:http').Server;
        let syncClientCount: () => number;
        let closeSockets: (force?: boolean) => void;
        let beginShutdown: () => void;
        let logHealthFields: Awaited<ReturnType<typeof createHttpServer>>['healthLogFields'];
        let useHttps: boolean;
        /** Where the account is, for the external API; started once the stores have loaded. */
        let presence: PresenceFeed | null = null;

        const serverVersion = parseMajorMinor(buildServerVersion(readForkVersion(), readVersion())) ?? '0.0';
        const syncHub = createSyncHub({ serverVersion });
        /** The account the server's VRChat session (or a client's login) last named; used to rotate the sync epoch. */
        let syncAccountId: string | null = null;
        // Lines from desktops, whose game-log rows the server stores; their sessions drive the game state.
        const deviceIngest = startDeviceIngest(() => handle.sql, {
            sessionMinor: serverVersion,
            userRequest,
            gamelogChanged: () => handle.publishChanged?.('gamelog')
        });
        // Wraps the User-Agent polyfill's constructor, before anything opens the pipeline.
        // Only the pipeline's socket: a socket opened to anywhere else is not VRChat's event stream.
        installPipelineTap(syncHub, globalThis, (url) => isPipelineUrl(url, AppDebug.websocketDomain));
        void whenAccountInitialised();
        // A client that signs the server's cookie jar in is not left waiting for the restore loop's next try.
        onClientSignedIn((user) => {
            // The stores may name an account restored after boot, before any client sign-in set `syncAccountId`.
            // Only a login that changed the auth cookie to another account switches it; an ordinary `auth/user`
            // read can name any user (a profile lookup) while the session stays this one.
            const knownAccountId = syncAccountId ?? stores?.user.currentUser?.id ?? null;
            if (user.switched === true && knownAccountId !== null && knownAccountId !== user.id) {
                log.warn('VRChat account switched; rotating the sync epoch so clients rebuild', {
                    from: knownAccountId,
                    to: user.id
                });
                syncHub.rotateEpoch('Account changed');
            }
            if (syncAccountId === null || user.switched === true) {
                syncAccountId = user.id;
            }
            void restoreNow();
        });

        try {
            ({
                server,
                syncClientCount,
                closeSockets,
                beginShutdown,
                healthLogFields: logHealthFields,
                useHttps
            } = await createHttpServer(handle, {
                tls,
                syncHub,
                deviceChannel: deviceIngest.channel,
                accountReady,
                signedIn: isSignedIn,
                serverVersion,
                trustProxy,
                publicOrigin,
                oidc,
                apiEnabled: isApiEnabled(),
                getPresence: () => presence,
                ready,
                onImportStaged: markImportStaged,
                getCurrentUser: () => stores?.user.currentUser,
                getCachedUser: (id) => stores?.user.cachedUsers.get(id),
                fetchUser: (id) =>
                    stores?.user.currentUser?.id
                        ? userRequest.getUser({ userId: id }).then((args) => args.ref)
                        : Promise.resolve(null),
                getFriends: () => (stores ? [...stores.friend.friends.values()] : []),
                getNote: (id) => stores?.user.state.notes.get(id)
            }));
            assertUpdateRepoEnv();
            const host = process.env.VRCX_SERVER_HOST || '0.0.0.0';
            // 0 asks for any free port, so only an unset, blank or unreadable value means the default.
            const configuredPort = Number(process.env.VRCX_SERVER_PORT?.trim() || Number.NaN);
            const requestedPort = Number.isNaN(configuredPort) ? 9000 : configuredPort;

            await new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen(requestedPort, host, () => resolve());
            });
            const address = server.address();
            const port = typeof address === 'object' && address !== null ? address.port : requestedPort;
            console.log(
                `Listening on ${useHttps ? 'https' : 'http'}://${host}:${port}; requests wait for the database.`
            );

            // A database staged by `PUT /api/import` or the `import` command
            // replaces the current one before anything opens it.
            await applyPendingImport(databasePath, { keep: resolveBackupCount({ flags }) });

            // Before `openDatabase`: mounting the app below runs the migration
            // layer, so this is the last point where the database is untouched.
            try {
                await backupDatabaseBeforeStartup(databasePath, { keep: resolveBackupCount({ flags }) });
            } catch (err) {
                // A failed safety copy must not stop the server from running;
                // the operator still gets a clear warning.
                log.warn('Startup database backup failed', {
                    message: err instanceof Error ? err.message : String(err)
                });
            }

            Object.assign(
                handle,
                await openDatabase({
                    ...openOptions,
                    create: false,
                    connection: 'worker',
                    onWriterExit: writerExit.report,
                    checkpoints: true,
                    publish: syncHub.publish
                })
            );
            stopDevicePruning = startDevicePruning(handle.sql);
            await warnIgnoredUpdateRepo(handle.configRepository);
            await warnPrimaryPasswordStored(handle.configRepository);
            // Before the stores load: a change to how sessions are counted
            // must not leave old cached numbers in place (`activity-cache.ts`).
            await resetActivityCacheIfRulesChanged(handle);
            // Before the stores load, so none reads a value a misreading client stored.
            await removeObjectStrings(handle);
            // Before the stores load and any device sends a line.
            await repairEarlyLeaves(handle);
            const bootstrapped = await bootstrapSession(handle);
            stores = bootstrapped.stores;
            await installRestObservation(stores, (message) => syncHub.publish(message));
            // The close rules read the account's presence from here on.
            deviceIngest.watchAccount(stores.user);
            if (isApiEnabled()) {
                presence = await startPresence(stores.user);
            }
            await deviceIngest.publishCurrentInstance();
            // Before the session is restored: a device session left open makes the game running again, so a world
            // change the pipeline reports during start-up writes no world join of the server's own.
            await deviceIngest.restoreAtBoot();
            attachSettingsStores(
                {
                    ...bootstrapped.stores,
                    trayDotSettings: useTrayDotSettingsStore(),
                    tempAutoAcceptSettings: useTempAutoAcceptSettingsStore()
                },
                handle.configRepository
            );
            // Before the session is restored, so the first pipeline notification already meets them.
            await installAutomaticActions(stores, handle, (message) => syncHub.publish(message));

            // Must be attached *before* restoreSession(): the login can succeed
            // and the app then log itself out while we wait for the pipeline
            // below (found live 2026-11-05: a connect timeout on
            // auth/user/friends during boot). Attached after that await, the
            // supervisor saw isLoggedIn already false, remembered no user and
            // never armed, and the boot retry loop is skipped when the login
            // itself succeeded, so nothing ever retried. Watching from the start
            // sees the false -> true -> false transitions.
            stopSupervisor = superviseSession(stores, handle);

            const user = await restoreSession(stores).catch(() => null);
            if (user?.id) {
                syncAccountId = user.id;
            }
            // Device requests wait for it; it waits for the friends list when signed in.
            void deviceIngest.rebuildAfterSignIn(Boolean(user?.id));
            if (user?.id) {
                await waitForPipelineConnected().catch((err) => {
                    log.warn('Pipeline did not connect', { message: err.message });
                });
                startUpdateLoopOnce(stores);
            } else {
                log.warn('Not logged in to VRChat; serving db/config RPC only. Run `login` for the pipeline stream.');
                // A failed restoreSession() above is a one-shot attempt — this
                // keeps trying in the background so a transient boot-time
                // failure (VRChat/the network not ready yet, most likely on an
                // auto-restarting container) doesn't require a second manual
                // restart to recover from. No-ops on its own if there was
                // never a saved session to restore.
                stoppingRetries = scheduleSessionRestoreRetries(stores, handle).catch((err) => {
                    log.error('Failed to schedule session-restore retries', {
                        message: err.message
                    });
                    return () => {};
                });
            }

            markReady();
            // The figures `/api/health` answers, for an operator reading the log rather than the endpoint:
            // every minute at debug (`VRCX_LOG_LEVEL=debug`), and once an hour at info, so a default
            // log is not one line a minute.
            let healthTicks = 0;
            const healthLog = setInterval(() => {
                const atInfo = ++healthTicks % HEALTH_INFO_EVERY_TICKS === 0;
                logHealthFields().then(
                    (fields) => (atInfo ? log.info('Health', fields) : log.debug('Health', fields)),
                    (err) => log.warn('Health figures not collected', { message: err.message })
                );
            }, 60_000);
            healthLog.unref();
            server.once('close', () => clearInterval(healthLog));
            console.log(`Serving on ${useHttps ? 'https' : 'http'}://${host}:${port}. Press Ctrl-C to stop.`);

            // One check at boot; after that the desktop clients' own update
            // checks drive this (see web-bundle.ts — deliberately no timer).
            void checkForWebBundleUpdate().catch((err) => {
                log.warn('Web client bundle update failed', {
                    message: err instanceof Error ? err.message : String(err)
                });
            });
        } catch (err) {
            markFailed(err);
            await closeAfterFailedStart(handle, databasePath);
            throw err;
        }

        // Optional second listener exposing only the read-only /api/v1/* API,
        // so it can be published without exposing login/RPC/the web client.
        let publicServer = null;
        const publicPort = Number(process.env.VRCX_PUBLIC_API_PORT) || 0;
        if (publicPort && !isApiEnabled()) {
            log.warn('VRCX_PUBLIC_API_PORT is set but VRCX_API_ENABLED is not; the API stays off.');
        } else if (publicPort) {
            const publicHost = process.env.VRCX_PUBLIC_API_HOST || '0.0.0.0';
            publicServer = createPublicApiServer(handle, {
                apiEnabled: true,
                tls,
                getPresence: () => presence,
                getCurrentUser: () => stores.user.currentUser,
                getCachedUser: (id) => stores.user.cachedUsers.get(id),
                fetchUser: (id) =>
                    stores.user.currentUser?.id
                        ? userRequest.getUser({ userId: id }).then((args) => args.ref)
                        : Promise.resolve(null),
                getFriends: () => [...stores.friend.friends.values()],
                getNote: (id) => stores.user.state.notes.get(id)
            });
            await new Promise((resolve, reject) => {
                publicServer.once('error', reject);
                publicServer.listen(publicPort, publicHost, resolve);
            });
            console.log(
                `Public read-only API (/api/v1/* only) on ${tls ? 'https' : 'http'}://${publicHost}:${publicPort}.`
            );
        }

        const lostLock = await waitForShutdown(lockLoss.lost, writerExit.exited, importStaged);

        console.log(
            importWasStaged
                ? '\nA database import is staged; stopping to apply it (a supervisor must restart this process).'
                : `\nShutting down (${syncClientCount()} sync client(s) connected).`
        );
        // `close()` only resolves once every connection has ended, and browser
        // tabs hold WebSocket and keep-alive connections open indefinitely, so
        // it used to hang until the container's stop timeout SIGKILLed us.
        // Stop accepting, say goodbye to the sockets, then force whatever is
        // still open after a short grace.
        const servers = [server, publicServer].filter(Boolean);
        const closed = Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
        // A client's call arriving from here on is told nothing ran, so it retries against the next start.
        beginShutdown();
        closeSockets();
        for (const s of servers) {
            s.closeIdleConnections();
        }
        const grace = setTimeout(() => {
            closeSockets(true);
            for (const s of servers) {
                s.closeAllConnections();
            }
        }, 2000);
        await closed;
        clearTimeout(grace);
        // Then whatever writes on its own: the pipeline, the session watchers
        // (the checkpoints stop with the database). Upstream's update loop has
        // no stop; from here its statements are refused, quietly.
        closeWebSocket();
        stopSupervisor();
        stopDevicePruning();
        deviceIngest.stop();
        presence?.stop();
        installTempAutoAccept(null);
        setNoticePublisher(null);
        (await stoppingRetries)();
        quietShutdownErrors();
        // Before the database stops taking writes: the pipeline and clients are gone, so the jar changes no more.
        if (!lostLock) {
            await Promise.race([flushCookies(), delay(COOKIE_FLUSH_MS, undefined, { ref: false })]);
        }
        // Writes what is still queued, for at most a few seconds, unless the
        // lock is gone: the fence fails it all at once. The lock goes only
        // after the writer has closed or been terminated.
        await shutdownDatabase(handle, { lostLock });
        releaseLock(handle.databasePath);
        if (importWasStaged && !lostLock) {
            return IMPORT_EXIT_CODE;
        }
        return lostLock ? 1 : 0;
    }

    console.error(`Unknown command: ${command}\n`);
    console.log(USAGE);
    return 2;
}

main()
    .then((code) => process.exit(code))
    .catch((err) => {
        // The stack is noise for expected conditions like "no database here";
        // VRCX_LOG_LEVEL=debug brings it back.
        log.error(err.message);
        log.debug('stack', err.stack);
        process.exit(1);
    });
