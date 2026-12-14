/**
 * The server's catch-up is tagged on the requests it makes: those from the
 * pipeline's `onopen` handler and from a sign-in after the session ended, and
 * not those a timer started outside it makes later.
 */
import { describe, expect, it } from 'vitest';

import { CATCH_UP_WINDOW_MS, isCatchUp, runAsCatchUp } from '../src/ingest/catch-up-scope.ts';

describe('catch-up scope', () => {
    it("tags work started from the pipeline socket's onopen handler, however deep", async () => {
        const { installWebSocketUserAgentPolyfill } = await import('../src/globals.ts');
        const Native = globalThis.WebSocket;
        // As a real WebSocket: `onopen` is an accessor on the prototype, not a field of the instance.
        class FakeNative extends EventTarget {
            #handler: ((event: Event) => unknown) | null = null;
            constructor(_url: string, _options?: unknown) {
                super();
            }
            get onopen() {
                return this.#handler;
            }
            set onopen(handler: ((event: Event) => unknown) | null) {
                this.#handler = handler;
            }
            open() {
                this.#handler?.(new Event('open'));
            }
        }
        globalThis.WebSocket = FakeNative as any;
        try {
            installWebSocketUserAgentPolyfill();
            const socket = new globalThis.WebSocket('wss://pipeline') as any;
            const seen: boolean[] = [];
            // oxlint-disable-next-line unicorn/prefer-add-event-listener -- upstream assigns onopen; the wrapper is the setter
            socket.onopen = () => {
                seen.push(isCatchUp());
                void Promise.resolve().then(() => seen.push(isCatchUp()));
            };
            expect(typeof socket.onopen).toBe('function');
            socket.open();
            await Promise.resolve();
            await Promise.resolve();
            expect(seen).toEqual([true, true]);
        } finally {
            globalThis.WebSocket = Native;
        }
    });

    it('tags a sign-in after the session ended, as the session supervisor runs it', async () => {
        const { asCatchUp } = await import('../src/session.ts');
        let tagged: boolean | null = null;
        await asCatchUp(async () => {
            // The sign-in's fetches run after awaits of their own.
            await new Promise((resolve) => setTimeout(resolve, 0));
            tagged = isCatchUp();
            return null;
        })({} as any);
        expect(tagged).toBe(true);
        expect(isCatchUp()).toBe(false);
    });

    it('does not tag work a timer started outside the scope does later, nor work after the window', async () => {
        expect(isCatchUp()).toBe(false);
        let later: boolean | null = null;
        const timer = setTimeout(() => {
            later = isCatchUp();
        }, 0);
        runAsCatchUp(() => {});
        await new Promise((resolve) => setTimeout(resolve, 5));
        clearTimeout(timer);
        expect(later).toBe(false);

        let start = 1_000;
        const now = () => start;
        runAsCatchUp(() => {
            expect(isCatchUp(now)).toBe(true);
            start += CATCH_UP_WINDOW_MS;
            expect(isCatchUp(now)).toBe(false);
        }, now);
    });
});
