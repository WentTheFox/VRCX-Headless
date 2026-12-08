/**
 * Guards the web and desktop clients against drifting apart on `/api/stream`.
 *
 * Both read the same stream through different transports, and both must apply
 * the server's synthetic frames themselves and keep them from `handlePipeline`
 * (which logs each as an error). That lives in one shared module,
 * `client-web/shims/stream-frames.js`; these tests fail when the server starts
 * emitting a frame type the module does not claim, or when either client stops
 * going through it.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { INTERNAL_FRAME_TYPES, isInternalFrame } from '../../client-web/shims/stream-frames.js';

const repoRoot = resolve(import.meta.dirname, '..', '..');
const read = (relative) => readFileSync(join(repoRoot, relative), 'utf8');

function serverFrameTypes() {
    const dir = join(repoRoot, 'server', 'src');
    const found = new Set();
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.js'))) {
        const text = readFileSync(join(dir, file), 'utf8');
        // `type: 'vrcx-headless-x'` (a frame literal) or `FOO_TYPE = 'vrcx-headless-x'`
        for (const match of text.matchAll(/(?:\btype:\s*|_TYPE\s*=\s*)'(vrcx-headless-[\w-]+)'/g)) {
            found.add(match[1]);
        }
    }
    return [...found];
}

describe('stream frames', () => {
    it('finds the frame types the server emits', () => {
        expect(serverFrameTypes().length).toBeGreaterThanOrEqual(2);
    });

    it('claims every synthetic frame type the server emits', () => {
        for (const type of serverFrameTypes()) {
            expect(INTERNAL_FRAME_TYPES, `${type} is sent by the server but no client handles it`).toContain(type);
        }
    });

    it('recognises its frames and leaves real pipeline events alone', () => {
        for (const type of INTERNAL_FRAME_TYPES) {
            expect(isInternalFrame(JSON.stringify({ type, content: '{}' }))).toBe(true);
        }
        expect(isInternalFrame(JSON.stringify({ type: 'friend-online', content: '{}' }))).toBe(false);
    });

    it('is the only path both clients use for synthetic frames', () => {
        expect(read('client-web/bootstrap.js')).toContain('tapInternalFrame');
        expect(read('client-web/bootstrap.js')).toContain('isInternalFrame');
        expect(read('client-desktop/shims/pipeline-relay.js')).toContain('tapInternalFrame');
    });
});

describe('stream reconnect wiring', () => {
    it('arms the reconnector on close in both clients, not only on open', () => {
        for (const file of ['client-web/bootstrap.js', 'client-desktop/shims/pipeline-relay.js']) {
            const source = read(file);
            expect(source, file).toContain('reconnector.onOpen()');
            expect(source, file).toContain('reconnector.onClose()');
        }
    });
});
