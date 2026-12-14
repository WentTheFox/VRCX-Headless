/**
 * A silent `speechSynthesis` for a browser that has none. Upstream reads it
 * as a bare global (`src/stores/settings/notifications.js`), once when the
 * store is set up, so without it the app fails to start: Android's in-app
 * WebViews (a link opened from a chat app) have no speech API, and nor does
 * the WebKit build the phone browser test runs. Found by that test.
 *
 * With the stand-in, notifications that would be read aloud are not, and the
 * voice list in Settings is empty; nothing else changes. A browser that has
 * the API keeps its own.
 */
type SpeechTarget = Pick<SpeechSynthesis, 'getVoices' | 'speak' | 'cancel' | 'pause' | 'resume'> & {
    speaking: boolean;
    pending: boolean;
    paused: boolean;
    onvoiceschanged: null;
    addEventListener: () => void;
    removeEventListener: () => void;
};

export const silentSpeechSynthesis: SpeechTarget = {
    speaking: false,
    pending: false,
    paused: false,
    onvoiceschanged: null,
    getVoices: () => [],
    speak: () => {},
    cancel: () => {},
    pause: () => {},
    resume: () => {},
    addEventListener: () => {},
    removeEventListener: () => {}
};

/** Installs the stand-in where the browser has no speech API. Returns whether it did. */
export function installSpeechSynthesisFallback(target: Record<string, unknown> = globalThis): boolean {
    if (target.speechSynthesis) {
        return false;
    }
    target.speechSynthesis = silentSpeechSynthesis;
    return true;
}
