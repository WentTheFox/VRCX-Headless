/**
 * Guards the web and desktop clients against drifting apart on `/api/stream`.
 *
 * Both read the same stream through different transports, and both must apply
 * the server's synthetic frames themselves and keep them from `handlePipeline`
 * (which logs each as an error). That lives in one shared module,
 * `client-web/shims/stream-frames.ts`; these tests fail when the server starts
 * emitting a frame type the module does not claim, or when either client stops
 * going through it.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
    GROUP_INSTANCES_TYPE,
    INTERNAL_FRAME_TYPES,
    isInternalFrame,
    tapInternalFrame
} from '../../client-web/shims/stream-frames.ts';

const groupCoordinator = vi.hoisted(() => ({ handleGroupUserInstances: vi.fn() }));
vi.mock('../../vrcx/src/coordinators/groupCoordinator.js', () => groupCoordinator);

const repoRoot = resolve(import.meta.dirname, '..', '..');
const read = (relative) => readFileSync(join(repoRoot, relative), 'utf8');

function serverFrameTypes() {
    const dir = join(repoRoot, 'server', 'src');
    const found = new Set<string>();
    for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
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
        expect(read('client-web/bootstrap.ts')).toContain('tapInternalFrame');
        expect(read('client-web/bootstrap.ts')).toContain('isInternalFrame');
        expect(read('client-desktop/shims/pipeline-relay.ts')).toContain('tapInternalFrame');
    });
});

describe('group instances frame', () => {
    it('hands the relayed group instances to the group coordinator', async () => {
        const content = { instances: [{ instanceId: 'wrld_1:123' }] };
        expect(tapInternalFrame(JSON.stringify({ type: GROUP_INSTANCES_TYPE, content: JSON.stringify(content) }))).toBe(
            true
        );
        await vi.waitFor(() =>
            expect(groupCoordinator.handleGroupUserInstances).toHaveBeenCalledWith({ json: content })
        );
    });

    it('logs a group coordinator failure instead of leaving it unhandled', async () => {
        const failure = new Error('store not ready');
        groupCoordinator.handleGroupUserInstances.mockImplementationOnce(() => {
            throw failure;
        });
        const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
        tapInternalFrame(JSON.stringify({ type: GROUP_INSTANCES_TYPE, content: '{}' }));
        await vi.waitFor(() => expect(errorLog).toHaveBeenCalledWith(expect.any(String), failure));
        errorLog.mockRestore();
    });

    it('drops a frame whose content is not JSON', () => {
        groupCoordinator.handleGroupUserInstances.mockClear();
        expect(tapInternalFrame(JSON.stringify({ type: GROUP_INSTANCES_TYPE, content: '{not json' }))).toBe(true);
        expect(groupCoordinator.handleGroupUserInstances).not.toHaveBeenCalled();
    });
});

describe('stream reconnect wiring', () => {
    it('arms the reconnector on close in both clients, not only on open', () => {
        for (const file of ['client-web/bootstrap.ts', 'client-desktop/shims/pipeline-relay.ts']) {
            const source = read(file);
            expect(source, file).toContain('reconnector.onOpen()');
            expect(source, file).toContain('reconnector.onClose()');
        }
    });
});
