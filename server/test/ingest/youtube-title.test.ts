/**
 * A device line that plays a YouTube video gets the video's title, as on a
 * desktop: upstream's handler awaits its YouTube lookup while the line runs,
 * and the server's request layer makes that request for a device line like
 * any other. A VRDancing line (`vrcx` type) reaches the same lookup as a
 * `video-play` line, so it is the case checked here, with upstream's own
 * media parsers.
 */
import { createServer } from 'node:http';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createMediaParsers } from '../../../vrcx-patched/src/stores/gameLog/mediaParsers.js';
import { CookieStore } from '../../src/cookies.ts';
import { runInIngestContext } from '../../src/ingest/context.ts';
import { WebApiShim } from '../../src/shims/webapi.ts';

let server: import('node:http').Server;
let origin: string;
const requests: string[] = [];

beforeAll(async () => {
    server = createServer((req, res) => {
        requests.push(req.url ?? '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
            JSON.stringify({
                pageInfo: { totalResults: 1 },
                items: [{ snippet: { title: 'A Song' }, contentDetails: { duration: 'PT3M32S' } }]
            })
        );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
});

afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
});

describe("a device line's YouTube title", () => {
    // Guards the VRDancing case that once lost its title: a request outside the VRChat API made while a device line
    // runs must reach the network. Passing proves upstream's parser stores the title the lookup returned.
    it('is looked up and stored for a VRDancing video', async () => {
        const api = new WebApiShim({ cookies: new CookieStore(), userAgent: 'VRCX test' });
        const stored: Record<string, unknown>[] = [];
        const parsers = createMediaParsers({
            nowPlaying: { value: { url: '' } },
            setNowPlaying: async (entry: Record<string, unknown>) => {
                stored.push(entry);
            },
            clearNowPlaying() {},
            userStore: { cachedUsers: new Map(), cachedUserIdsByDisplayName: new Map() },
            advancedSettingsStore: {
                youTubeApi: true,
                // As upstream's lookup: one GET through the request layer, read as JSON.
                async lookupYouTubeVideo(videoId: string) {
                    const reply = await api.Execute({
                        url: `${origin}/youtube/v3/videos?id=${videoId}`,
                        method: 'GET',
                        headers: { Referer: 'https://vrcx.app' }
                    });
                    return reply.Item1 === 200 ? JSON.parse(reply.Item2) : null;
                }
            }
        });
        await runInIngestContext({ deviceId: 'd', stream: 's', n: 1, replay: false }, () =>
            parsers.addGameLogVRDancing(
                {
                    dt: '2026-12-10T10:00:00.000Z',
                    data: 'VideoPlay(VRDancing) "https://youtu.be/dQw4w9WgXcQ",0,212,-1,"Player 1","Dance"'
                },
                'wrld_00000000-0000-4000-8000-000000000001:1'
            )
        );
        expect(requests).toEqual(['/youtube/v3/videos?id=dQw4w9WgXcQ']);
        expect(stored).toEqual([
            expect.objectContaining({ videoId: 'YouTube', videoName: 'A Song', videoLength: 212 })
        ]);
    });
});
