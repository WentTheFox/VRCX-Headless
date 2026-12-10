/**
 * Upstream's YouTube title lookup, made for a device's `video-play` line
 * before the line's transaction opens. Upstream's handler
 * (`addGameLogVideo` in `src/stores/gameLog/mediaParsers.js`) awaits the
 * lookup, which inside the transaction would hold every other writer on the
 * network; made here first, its answer is remembered by the request layer and
 * the handler's own request is answered from that (`server/src/shims/webapi.ts`).
 *
 * The video id is read from the URL by upstream's rules, copied here. If they
 * drift, the handler asks for a request nobody made ahead, which is refused:
 * the video is stored without its title, as with no API key set.
 */
import type { ParsedLine } from './location-rule.ts';

/** Hosts that wrap the real URL in their `url` parameter. */
const WRAPPERS = new Set(['https://t-ne.x0.to', 'https://nextnex.com', 'https://r.0cm.org']);

/** The YouTube id upstream reads from a video URL, or '' for none. */
export function youTubeVideoId(videoUrl: unknown): string {
    if (typeof videoUrl !== 'string') {
        return '';
    }
    let url = URL.parse(videoUrl);
    if (url !== null && WRAPPERS.has(url.origin)) {
        url = URL.parse(url.searchParams.get('url') ?? '');
    }
    if (videoUrl.startsWith('https://u2b.cx/')) {
        url = URL.parse(videoUrl.substring(15));
    }
    if (url === null) {
        return '';
    }
    let id = '';
    const path = url.pathname;
    const v = url.searchParams.get('v');
    if (path.length === 12) {
        id = path.substring(1, 12);
    }
    if (path.length === 19) {
        id = path.substring(8, 19);
    }
    if (v !== null && v.length === 11) {
        id = v;
    }
    return id;
}

export type YouTubeSettings = {
    readonly youTubeApi: boolean;
    lookupYouTubeVideo(videoId: string): Promise<unknown>;
};

/** Looks up a `video-play` line's video, if upstream's handler will. */
export async function prefetchYouTube(settings: YouTubeSettings, gameLog: ParsedLine): Promise<void> {
    if (gameLog.type !== 'video-play' || !settings.youTubeApi) {
        return;
    }
    let videoUrl: string;
    try {
        // As upstream's coordinator does before the handler; a malformed URL throws there, and the line with it.
        videoUrl = decodeURI(String(gameLog.videoUrl ?? ''));
    } catch {
        return;
    }
    const id = youTubeVideoId(videoUrl);
    if (id !== '') {
        await settings.lookupYouTubeVideo(id);
    }
}
