/**
 * The web client as a person uses it: the real `serve` (against the fake
 * VRChat) serves the built bundle (`pnpm run prod-web`) to a real browser,
 * which signs in with a TOTP code and loads the app.
 *
 * Nothing else loads the built bundle in a browser, and two bugs only showed
 * there. A server built from unreleased code (which keeps the last release's
 * version) served that release's bundle, left on its data volume, over its
 * own: that older client read every setting as the server's `{value, version}`
 * reply, so Settings showed the language as "[object Object]" and the app
 * stopped at start with "Something went wrong: JSON.parse: unexpected
 * character at line 1 column 2". It also wrote those objects back, so the
 * database kept "[object Object]" after the right bundle was served again.
 *
 * The database here is what such a server leaves: settings of every stored
 * type a real install writes (strings, booleans, numbers, JSON arrays and
 * objects, a table layout), two keys the old client wrote back as
 * "[object Object]", and the old release's bundle installed at the server's
 * own version. Passing proves the server serves the bundle it was built
 * with, the app loads with no page error, console error, failed request or
 * "Something went wrong" toast, and Settings names a real language.
 */
import { INSECURE_HOST } from '../../../playwright.config.ts';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { expect, test, type ConsoleMessage, type Page, type Request, type Response } from '@playwright/test';

import { generateTotpCode } from '../../src/totp.ts';
import {
    fakeFriend,
    prepareTemplateDatabase,
    repoRoot,
    startFakeVRChat,
    startServer,
    type FakeVRChat,
    type ServerUnderTest,
    type Template
} from '../harness/index.ts';

const FRIEND = fakeFriend(1);

/** What a stale client leaves in a key it read and wrote back. */
const OBJECT_STRING = '[object Object]';

/** Settings as a real install stores them, one or more of each type the getters read. */
const STORED_SETTINGS: Record<string, string> = {
    // Seen once on the first start: a real install has dismissed it.
    VRCX_onboarding_welcome_seen: 'true',
    VRCX_ThemeMode: 'dark',
    VRCX_autoAcceptInviteRequests: 'Off',
    VRCX_bioLanguage: 'en',
    VRCX_hideNicknames: 'true',
    VRCX_sidebarGroupByInstance: 'false',
    VRCX_dtHour12: 'true',
    VRCX_tablePageSize: '50',
    VRCX_navPanelWidth: '260',
    VRCX_weekStartsOn: '0',
    VRCX_profileBackgroundOpacity: '0.7',
    VRCX_notificationTTSVoice: '0',
    VRCX_sidebarSortMethods: JSON.stringify(['Sort by Status', 'Sort Private to Bottom', 'Sort by Last Active']),
    VRCX_sidebarFavoriteGroups: '[]',
    VRCX_autoStateChangeInstanceTypes: JSON.stringify(['invite', 'private']),
    VRCX_feedTableFilters: JSON.stringify(['GPS', 'Online', 'Offline']),
    VRCX_trustColor: JSON.stringify({
        untrusted: '#CCCCCC',
        basic: '#1778FF',
        known: '#2BCF5C',
        trusted: '#FF7B42',
        veteran: '#B18FFF',
        vip: '#FF2626',
        troll: '#782F2F'
    }),
    sharedFeedFilters: JSON.stringify({
        noty: { Location: 'Off', OnPlayerJoined: 'VIP', Online: 'VIP' },
        wrist: { Location: 'On', OnPlayerJoined: 'Everyone', Online: 'Friends' },
        alarm: { Location: 'Off', OnPlayerJoined: 'Off', Online: 'Off' }
    }),
    'vrcx:table:friendLog': JSON.stringify({ sorting: [{ id: 'created_at', desc: true }], updatedAt: 1733800000000 }),
    // Written back by the stale client: the language (bug 2) and a JSON setting parsed at start (bug 1).
    VRCX_appLanguage: OBJECT_STRING,
    VRCX_tablePageSizes: OBJECT_STRING
};

/** The requests the sign-in page makes whose refusal is its answer: no session yet, and TOTP already set up. */
const SIGN_IN_PROBES: Record<string, number> = { '/api/web/session/refresh': 401, '/api/totp/setup': 403 };

/**
 * Hosts upstream reaches through the server's `webapi` target that are not VRChat's API, answered as they would
 * be: the harness keeps every request on loopback, and a refused one is an upstream unhandled rejection.
 */
const OFF_LOOPBACK_REPLIES: Record<string, string> = {
    'status.vrchat.com': JSON.stringify({
        page: { updated_at: '2026-12-01T00:00:00.000Z' },
        status: { description: 'All Systems Operational', indicator: 'none' }
    }),
    // Upstream's own release check (the fork's updater asks the server): no release named, so it offers nothing.
    'api0.vrcx.app': '{}'
};

function serverVersion(): string {
    const vrcx = readFileSync(path.join(repoRoot, 'vrcx-patched', 'Version'), 'utf8').trim();
    const fork = readFileSync(path.join(repoRoot, 'server', 'VERSION'), 'utf8').trim();
    return `${vrcx.replaceAll('.', '')}.${fork}`;
}

/** A web bundle installed from the release whose version the server still carries, as the updater leaves it. */
function installStaleBundle(dataDir: string) {
    const root = path.join(dataDir, 'web-client');
    mkdirSync(path.join(root, 'current'), { recursive: true });
    writeFileSync(
        path.join(root, 'current', 'index.html'),
        '<!doctype html><title>Stale web client</title><p id="stale-web-client">An older release</p>'
    );
    writeFileSync(
        path.join(root, 'current.json'),
        JSON.stringify({
            tag: `v${serverVersion()}`,
            digest: 'sha256:0',
            asset: 'VRCX-Headless-Web.tar.gz',
            installedAt: new Date(0).toISOString()
        })
    );
}

function seedSettings(databasePath: string) {
    const db = new DatabaseSync(databasePath);
    try {
        const insert = db.prepare('INSERT OR REPLACE INTO configs (key, value) VALUES (?, ?)');
        for (const [key, value] of Object.entries(STORED_SETTINGS)) {
            insert.run(`config:${key.toLowerCase()}`, value);
        }
    } finally {
        db.close();
    }
}

/** Everything that went wrong on the page, collected as it happens. */
function watchForProblems(page: Page, origin: string) {
    const problems: string[] = [];
    let signedIn = false;
    const isProbe = (url: string, status?: number) => {
        const { origin: from, pathname } = new URL(url);
        return !signedIn && from === origin && (status === undefined || SIGN_IN_PROBES[pathname] === status);
    };
    page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    page.on('console', (message: ConsoleMessage) => {
        if (message.type() !== 'error') {
            return;
        }
        // The browser's own line for a probe's refusal, which it logs as an error.
        const { url } = message.location();
        if (url && isProbe(url) && /status of (401|403)/.test(message.text())) {
            return;
        }
        problems.push(`console error: ${message.text()}`);
    });
    page.on('response', (response: Response) => {
        if (response.status() >= 400 && !isProbe(response.url(), response.status())) {
            problems.push(`${response.status()} ${response.request().method()} ${response.url()}`);
        }
    });
    page.on('requestfailed', (request: Request) =>
        problems.push(`failed ${request.method()} ${request.url()}: ${request.failure()?.errorText}`)
    );
    return {
        problems,
        signedIn: () => {
            signedIn = true;
        }
    };
}

/** Answers `webapi.Execute` calls to the hosts above in the page, before they reach the server. */
async function answerOffLoopbackRequests(page: Page, unexpected: string[]) {
    await page.route('**/api/rpc', async (route) => {
        const body = route.request().postDataJSON();
        const url = body?.target === 'webapi' && body.method === 'Execute' ? body.args?.[0]?.url : undefined;
        const host = typeof url === 'string' ? new URL(url).hostname : null;
        if (host === null || host === '127.0.0.1' || host === 'localhost' || host === INSECURE_HOST) {
            await route.continue();
            return;
        }
        if (!(host in OFF_LOOPBACK_REPLIES)) {
            unexpected.push(url);
            await route.continue();
            return;
        }
        await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ ok: true, result: { Item1: 200, Item2: OFF_LOOPBACK_REPLIES[host] } })
        });
    });
}

let fake: FakeVRChat;
let template: Template;
let server: ServerUnderTest;

test.beforeAll(async () => {
    test.setTimeout(240_000);
    fake = await startFakeVRChat({ friends: [FRIEND] });
    template = await prepareTemplateDatabase(fake);
    seedSettings(template.scratch.databasePath);
    installStaleBundle(template.scratch.dataDir);
    server = await startServer({ template });
});

test.afterAll(async () => {
    await server?.stop();
    server?.scratch.remove();
    template?.scratch.remove();
    await fake?.close();
});

test('signs in, loads the app with no error, and shows a real language in Settings', async ({ page }) => {
    // The server as an owner opens it on their network: plain HTTP on a name that is not
    // localhost, so the page is not a secure context and lacks APIs such as crypto.randomUUID.
    const origin = server.origin.replace('127.0.0.1', INSECURE_HOST);
    const watch = watchForProblems(page, origin);
    const unexpectedHosts: string[] = [];
    await answerOffLoopbackRequests(page, unexpectedHosts);

    await page.goto(origin);
    expect(await page.evaluate(() => window.isSecureContext)).toBe(false);
    // The sign-in form of the bundle built with this server, not the stale one installed beside it.
    const code = page.locator('input[autocomplete="one-time-code"]');
    await expect(code).toBeVisible();
    await code.fill(generateTotpCode(server.totpSecret));
    const signedIn = page.waitForResponse((response) => response.url().endsWith('/api/web/login') && response.ok());
    await page.getByRole('button', { name: 'Connect' }).click();
    await signedIn;
    watch.signedIn();

    // Loaded: signed in to VRChat through the server, with the friend list read.
    await expect(page.getByText(FRIEND.displayName).first()).toBeVisible({ timeout: 30_000 });
    await page.waitForLoadState('networkidle');

    await page.goto(`${origin}/#/settings`);
    await page.getByRole('tab', { name: 'Interface' }).click();
    const language = page.getByRole('combobox').first();
    await expect.soft(language).toHaveText(/^English \(en\)$/);
    await page.waitForLoadState('networkidle');

    // The toast fades, so an unhandled rejection is also caught as a page error below.
    await expect.soft(page.getByText('Something went wrong')).toHaveCount(0);
    expect(watch.problems).toEqual([]);
    expect(unexpectedHosts).toEqual([]);
});
