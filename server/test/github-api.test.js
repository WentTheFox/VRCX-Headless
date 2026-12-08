/**
 * Pins `github-api.js`'s two failure-relevant behaviours: the optional bearer
 * token (anonymous calls are capped at 60/hour *per IP*, and hosted runners
 * share those IPs — the 2026-12-04 Upstream Sync Check died on a 403 rate
 * limit) and surfacing GitHub's own `message` in the error, which is the only
 * actionable text on a 403 (the status line just says "Forbidden").
 * Mocks `node:https` the same way `update-check.test.js` does, for the reasons
 * in `githubGet()`'s doc comment.
 */
import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:https', () => ({
    default: { get: vi.fn() }
}));

import https from 'node:https';

import { githubGet } from '../src/github-api.js';

/**
 * @param {number} statusCode
 * @param {string} statusMessage
 * @param {unknown} body String, or anything `JSON.stringify` can encode
 */
function respondWith(statusCode, statusMessage, body) {
    https.get.mockImplementation((_url, _options, callback) => {
        const res = new EventEmitter();
        res.statusCode = statusCode;
        res.statusMessage = statusMessage;
        callback(res);
        res.emit('data', typeof body === 'string' ? body : JSON.stringify(body));
        res.emit('end');
        return new EventEmitter();
    });
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('GITHUB_TOKEN', '');
    vi.stubEnv('GH_TOKEN', '');
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe('githubGet', () => {
    it('sends no Authorization header when no token is configured', async () => {
        respondWith(200, 'OK', { ok: true });

        await githubGet('/repos/x/y/tags');

        expect(https.get.mock.calls[0][1].headers.Authorization).toBeUndefined();
    });

    it('sends a bearer token from GITHUB_TOKEN or GH_TOKEN', async () => {
        vi.stubEnv('GH_TOKEN', 'ghs_test');
        respondWith(200, 'OK', { ok: true });

        await githubGet('/repos/x/y/tags');

        expect(https.get.mock.calls[0][1].headers.Authorization).toBe('Bearer ghs_test');
    });

    it("surfaces GitHub's own message on an error status", async () => {
        respondWith(403, 'Forbidden', {
            message: 'API rate limit exceeded for 1.2.3.4.'
        });

        await expect(githubGet('/repos/x/y/releases/latest')).rejects.toThrow(
            'returned 403 API rate limit exceeded for 1.2.3.4.'
        );
    });

    it('falls back to the status line when the error body is not JSON', async () => {
        respondWith(502, 'Bad Gateway', '<html>');

        await expect(githubGet('/repos/x/y/tags')).rejects.toThrow('returned 502 Bad Gateway');
    });
});
