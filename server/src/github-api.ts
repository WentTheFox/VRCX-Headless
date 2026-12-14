/**
 * Shared GitHub REST API helper — extracted from `update-check.ts` so
 * `update-release.ts` (server-driven desktop updater) doesn't duplicate it.
 */
import https from 'node:https';

const GITHUB_API = 'https://api.github.com';

/**
 * How long a request may sit with no bytes moving, connecting included.
 * Without it a hung connection never settles, and `/api/update-info` (which
 * desktop clients call on every launch) waits on it indefinitely.
 */
export const GITHUB_TIMEOUT_MS = 15_000;

/**
 * Optional bearer token. Unauthenticated requests are capped at 60/hour *per
 * IP*, and GitHub-hosted runners share those IPs, so the daily Upstream Sync
 * Check intermittently got a 403 "rate limit exceeded" there and failed the
 * whole run (found live 2026-12-04). The workflow now passes `github.token`;
 * `serve`/CLI users can set either variable if they want the 5000/hour limit.
 * Still optional — every caller keeps working unauthenticated.
 */
function authHeaders(): Record<string, string> {
    const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    return token ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Plain `node:https`, deliberately not `fetch` — a CLI invocation calls
 * `process.exit()` right after this resolves, and fetch's (undici's) pooled
 * keep-alive socket still mid-close at that point crashes Node with a
 * libuv assertion on Windows (confirmed live: `info` and every other CLI
 * command are unaffected, since none of them open an outbound HTTP
 * connection at all — this is the only one that does). `serve`'s long-lived
 * process would never hit it either way, since nothing forces an exit
 * there, but there's no reason to carry two different HTTP call styles for
 * one code path.
 */
export function githubGet(path: string): Promise<any> {
    return new Promise((resolve, reject) => {
        const req = https.get(
            `${GITHUB_API}${path}`,
            {
                headers: {
                    Accept: 'application/vnd.github+json',
                    'User-Agent': 'vrcx-headless-update-check',
                    ...authHeaders()
                },
                timeout: GITHUB_TIMEOUT_MS
            },
            (res) => {
                let data = '';
                res.on('data', (chunk) => {
                    data += chunk;
                });
                res.on('end', () => {
                    if (res.statusCode < 200 || res.statusCode >= 300) {
                        // GitHub puts the actionable text in the body
                        // (`{"message":"API rate limit exceeded ..."}`); the
                        // status line alone just says "Forbidden".
                        let reason = res.statusMessage;
                        try {
                            reason = JSON.parse(data)?.message || reason;
                        } catch {
                            // Not JSON — keep the status line.
                        }
                        reject(new Error(`GitHub API ${path} returned ${res.statusCode} ${reason}`));
                        return;
                    }
                    try {
                        resolve(JSON.parse(data));
                    } catch (err) {
                        reject(err);
                    }
                });
            }
        );
        req.on('timeout', () => {
            req.destroy(new Error(`GitHub API ${path} timed out after ${GITHUB_TIMEOUT_MS} ms`));
        });
        req.on('error', reject);
    });
}
