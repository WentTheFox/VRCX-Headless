/**
 * The browser test (`pnpm run test:browser`, `server/test/browser/`): the built
 * web client in Chromium and Firefox against the real `serve`. One worker, as
 * each file boots a server; the first boot on a runner can take two minutes.
 */
import { defineConfig, devices } from '@playwright/test';

/** A name for the test server that is not localhost, so the page is not a secure context. */
export const INSECURE_HOST = 'vrcx-headless.test';

export default defineConfig({
    testDir: 'server/test/browser',
    testMatch: '**/*.browser.ts',
    fullyParallel: false,
    workers: 1,
    retries: 0,
    forbidOnly: !!process.env.CI,
    timeout: 120_000,
    reporter: process.env.CI ? [['list'], ['github']] : 'list',
    use: { trace: 'retain-on-failure' },
    // The test opens the server as http://vrcx-headless.test, not 127.0.0.1: a browser treats
    // localhost as a secure page and a LAN address over plain HTTP as not, and an owner opens a
    // server on its LAN address. Each browser resolves the name to loopback itself.
    projects: [
        {
            name: 'chromium',
            use: {
                ...devices['Desktop Chrome'],
                launchOptions: { args: [`--host-resolver-rules=MAP ${INSECURE_HOST} 127.0.0.1`] }
            }
        },
        {
            name: 'firefox',
            use: {
                ...devices['Desktop Firefox'],
                launchOptions: { firefoxUserPrefs: { 'network.dns.localDomains': INSECURE_HOST } }
            }
        }
    ]
});
