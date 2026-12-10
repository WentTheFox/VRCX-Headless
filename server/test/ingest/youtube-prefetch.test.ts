/**
 * A device's video line looks its YouTube video up before the line's
 * transaction opens, by the rules upstream's handler reads the id with.
 */
import { describe, expect, it } from 'vitest';

import { prefetchYouTube, youTubeVideoId } from '../../src/ingest/youtube-prefetch.ts';

describe('YouTube lookups ahead of a video line', () => {
    it('reads the video id as upstream does', () => {
        expect(youTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(youTubeVideoId('https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=x')).toBe('dQw4w9WgXcQ');
        expect(youTubeVideoId('https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(youTubeVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(youTubeVideoId('https://u2b.cx/https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
        expect(youTubeVideoId(`https://t-ne.x0.to/?url=${encodeURIComponent('https://youtu.be/dQw4w9WgXcQ')}`)).toBe(
            'dQw4w9WgXcQ'
        );
        expect(youTubeVideoId('https://example.invalid/video.mp4')).toBe('');
        expect(youTubeVideoId('not a url')).toBe('');
    });

    it('looks up only a video line’s YouTube video, and only with the API on', async () => {
        const asked: string[] = [];
        const settings = (youTubeApi: boolean) => ({
            youTubeApi,
            lookupYouTubeVideo: async (id: string) => {
                asked.push(id);
            }
        });
        const video = { type: 'video-play', videoUrl: 'https://youtu.be/dQw4w9WgXcQ' };
        await prefetchYouTube(settings(true), video);
        await prefetchYouTube(settings(false), video);
        await prefetchYouTube(settings(true), { type: 'event', videoUrl: video.videoUrl });
        await prefetchYouTube(settings(true), { type: 'video-play', videoUrl: 'https://example.invalid/%E0%A4%A' });
        expect(asked).toEqual(['dQw4w9WgXcQ']);
    });
});
