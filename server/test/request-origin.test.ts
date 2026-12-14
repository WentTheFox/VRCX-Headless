/**
 * The Origin and content-type rule for cookie requests, without sockets.
 * `http-server.test.ts` checks it on the real routes.
 */
import { describe, expect, it } from 'vitest';

import { expectedOrigin, publicOriginFromEnv, refuseCookieRequest } from '../src/request-origin.ts';

function request(method: string, headers: Record<string, string | undefined>): any {
    return {
        method,
        headers: Object.fromEntries(
            Object.entries(headers)
                .filter(([, value]) => value !== undefined)
                .map(([name, value]) => [name.toLowerCase(), value])
        )
    };
}

const plain = { secure: false, trustProxy: false };
const COOKIE = 'vrcx_session=abc';

describe('expectedOrigin', () => {
    const proxied = {
        host: '127.0.0.1:9000',
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'vrcx.example.org'
    };

    it.each([
        [
            'the public origin first',
            proxied,
            { ...plain, trustProxy: true, publicOrigin: 'https://pub.test' },
            'https://pub.test'
        ],
        ['the forwarded headers under trustProxy', proxied, { ...plain, trustProxy: true }, 'https://vrcx.example.org'],
        [
            'the first forwarded entry of a list',
            { ...proxied, 'x-forwarded-host': 'a.test, b.test' },
            { ...plain, trustProxy: true },
            'https://a.test'
        ],
        ['Host without trustProxy', proxied, plain, 'http://127.0.0.1:9000'],
        [
            'Host when a forwarded header is missing',
            { host: 'lan.test:9000', 'x-forwarded-host': 'x.test' },
            { ...plain, trustProxy: true },
            'http://lan.test:9000'
        ],
        ['https for a secure request', { host: 'lan.test' }, { ...plain, secure: true }, 'https://lan.test'],
        ['Host with the default port dropped and lowercased', { host: 'LAN.test:80' }, plain, 'http://lan.test'],
        ['null for a Host that is not a host', { host: 'evil.test/path' }, plain, null],
        ['null with no Host', {}, plain, null]
    ])('%s', (_name, headers, ctx, expected) => {
        expect(expectedOrigin(request('POST', headers), ctx)).toBe(expected);
    });
});

describe('publicOriginFromEnv', () => {
    it('normalises the value to an origin', () => {
        expect(publicOriginFromEnv({ VRCX_PUBLIC_ORIGIN: 'https://VRCX.example.org:443/app/' })).toBe(
            'https://vrcx.example.org'
        );
        expect(publicOriginFromEnv({})).toBeNull();
        expect(publicOriginFromEnv({ VRCX_PUBLIC_ORIGIN: ' ' })).toBeNull();
    });

    it('throws on a value that is not an http or https URL', () => {
        expect(() => publicOriginFromEnv({ VRCX_PUBLIC_ORIGIN: 'vrcx.example.org' })).toThrow(/VRCX_PUBLIC_ORIGIN/);
        expect(() => publicOriginFromEnv({ VRCX_PUBLIC_ORIGIN: 'ftp://vrcx.example.org' })).toThrow(
            /VRCX_PUBLIC_ORIGIN/
        );
    });
});

describe('refuseCookieRequest', () => {
    const same = { host: 'lan.test:9000', cookie: COOKIE };
    const json = { 'content-type': 'application/json; charset=utf-8', 'content-length': '2' };

    it.each([
        ['a cookie POST from this origin, as JSON', 'POST', { ...same, ...json, origin: 'http://lan.test:9000' }],
        ['a cookie POST with no body', 'POST', { ...same, origin: 'http://lan.test:9000', 'content-length': '0' }],
        ['a cookie DELETE from this origin', 'DELETE', { ...same, origin: 'http://lan.test:9000' }],
        [
            'a cookie POST with no Origin but Sec-Fetch-Site: same-origin',
            'POST',
            { ...same, ...json, 'sec-fetch-site': 'same-origin' }
        ],
        ['a cookie GET from another origin', 'GET', { ...same, origin: 'https://evil.test' }],
        ['a cookie HEAD from another origin', 'HEAD', { ...same, origin: 'https://evil.test' }],
        [
            'a bearer POST from another origin, not JSON',
            'POST',
            {
                ...same,
                authorization: 'Bearer t',
                origin: 'https://evil.test',
                'content-type': 'text/plain',
                'content-length': '3'
            }
        ],
        [
            'a POST with no cookie from another origin',
            'POST',
            { host: 'lan.test:9000', origin: 'https://evil.test', 'content-type': 'text/plain', 'content-length': '3' }
        ],
        [
            'a POST with only another cookie',
            'POST',
            { host: 'lan.test:9000', cookie: 'other=1', origin: 'https://evil.test' }
        ],
        ['a cookie upgrade from this origin', 'GET', { ...same, upgrade: 'websocket', origin: 'http://lan.test:9000' }],
        ['a bearer upgrade with no Origin', 'GET', { ...same, upgrade: 'websocket', authorization: 'Bearer t' }],
        [
            'a same-origin POST behind a TLS proxy that keeps Host, without trustProxy',
            'POST',
            { ...same, ...json, origin: 'https://lan.test:9000', 'sec-fetch-site': 'same-origin' }
        ],
        [
            'a same-origin POST through a dev proxy that rewrites Host',
            'POST',
            { ...same, ...json, origin: 'http://localhost:5173', 'sec-fetch-site': 'same-origin' }
        ],
        ['Sec-Fetch-Site in another case', 'POST', { ...same, ...json, 'sec-fetch-site': 'Same-Origin' }],
        [
            'a same-origin upgrade behind a TLS proxy',
            'GET',
            { ...same, upgrade: 'websocket', origin: 'https://lan.test:9000', 'sec-fetch-site': 'same-origin' }
        ]
    ])('accepts %s', (_name, method, headers) => {
        expect(refuseCookieRequest(request(method, headers), plain)).toBeNull();
    });

    it.each([
        ['a cookie POST from another origin', 'POST', { ...same, ...json, origin: 'https://evil.test' }, /Origin/],
        ['a cookie POST from another port', 'POST', { ...same, ...json, origin: 'http://lan.test:9001' }, /Origin/],
        ['a cookie POST from an opaque origin', 'POST', { ...same, ...json, origin: 'null' }, /Origin/],
        ['a cookie PUT from another origin', 'PUT', { ...same, origin: 'https://evil.test' }, /Origin/],
        ['a cookie DELETE from another origin', 'DELETE', { ...same, origin: 'https://evil.test' }, /Origin/],
        ['a cookie POST with no Origin', 'POST', { ...same, ...json }, /No Sec-Fetch-Site and no Origin/],
        [
            'a cross-site POST whose Origin matches',
            'POST',
            { ...same, ...json, origin: 'http://lan.test:9000', 'sec-fetch-site': 'cross-site' },
            /Sec-Fetch-Site cross-site/
        ],
        [
            'a same-site POST from another port whose Origin matches',
            'POST',
            { ...same, ...json, origin: 'http://lan.test:9000', 'sec-fetch-site': 'same-site' },
            /Sec-Fetch-Site same-site/
        ],
        [
            'a POST with Sec-Fetch-Site: none',
            'POST',
            { ...same, ...json, origin: 'http://lan.test:9000', 'sec-fetch-site': 'none' },
            /Sec-Fetch-Site none/
        ],
        [
            'a same-origin POST as a form',
            'POST',
            {
                ...same,
                'sec-fetch-site': 'same-origin',
                'content-type': 'application/x-www-form-urlencoded',
                'content-length': '3'
            },
            /Content-Type/
        ],
        [
            'a cookie POST with no Origin, from another site',
            'POST',
            { ...same, ...json, 'sec-fetch-site': 'cross-site' },
            /Sec-Fetch-Site/
        ],
        [
            'a cookie POST from this origin as a form',
            'POST',
            {
                ...same,
                origin: 'http://lan.test:9000',
                'content-type': 'application/x-www-form-urlencoded',
                'content-length': '3'
            },
            /Content-Type/
        ],
        [
            'a cookie POST from this origin as text',
            'POST',
            { ...same, origin: 'http://lan.test:9000', 'content-type': 'text/plain', 'transfer-encoding': 'chunked' },
            /Content-Type/
        ],
        [
            'a cookie POST from this origin with a body and no type',
            'POST',
            { ...same, origin: 'http://lan.test:9000', 'content-length': '3' },
            /Content-Type/
        ],
        [
            'a cookie upgrade from another origin',
            'GET',
            { ...same, upgrade: 'websocket', origin: 'https://evil.test' },
            /Origin/
        ],
        ['a cookie upgrade with no Origin', 'GET', { ...same, upgrade: 'websocket' }, /Sec-Fetch-Site/],
        [
            'a POST with a non-bearer Authorization and the cookie',
            'POST',
            { ...same, ...json, authorization: 'Basic x', origin: 'https://evil.test' },
            /Origin/
        ]
    ])('refuses %s', (_name, method, headers, reason) => {
        expect(refuseCookieRequest(request(method, headers), plain)).toMatch(reason);
    });

    it('compares with the public origin when it is set', () => {
        const ctx = { ...plain, publicOrigin: 'https://vrcx.example.org' };
        const headers = { host: '127.0.0.1:9000', cookie: COOKIE, ...json };
        expect(
            refuseCookieRequest(request('POST', { ...headers, origin: 'https://vrcx.example.org' }), ctx)
        ).toBeNull();
        expect(refuseCookieRequest(request('POST', { ...headers, origin: 'http://127.0.0.1:9000' }), ctx)).toMatch(
            /Origin/
        );
    });
});
