import { describe, expect, it } from 'vitest';

import { installSpeechSynthesisFallback, silentSpeechSynthesis } from '../../client-web/shims/speech-synthesis.ts';

describe('the web client speechSynthesis fallback', () => {
    it('installs a silent stand-in where the browser has no speech API', () => {
        const target: Record<string, unknown> = {};
        expect(installSpeechSynthesisFallback(target)).toBe(true);
        expect(target.speechSynthesis).toBe(silentSpeechSynthesis);
        // What upstream's notification settings call when it starts and when it speaks.
        expect(silentSpeechSynthesis.getVoices()).toEqual([]);
        expect(() => {
            silentSpeechSynthesis.cancel();
            silentSpeechSynthesis.speak({} as SpeechSynthesisUtterance);
        }).not.toThrow();
    });

    it("keeps the browser's own speech API", () => {
        const own = { getVoices: () => ['a voice'] };
        const target: Record<string, unknown> = { speechSynthesis: own };
        expect(installSpeechSynthesisFallback(target)).toBe(false);
        expect(target.speechSynthesis).toBe(own);
    });
});
