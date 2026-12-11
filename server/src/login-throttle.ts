/**
 * Bounds how fast the TOTP sign-in can be guessed. A code is 6 digits and
 * `checkTotpCode` accepts the 5 around now (±2 steps), so unlimited tries find
 * one in hours. After `maxFailures` wrong codes within `windowMs`, every
 * sign-in is refused until the oldest of them is older than the window: about
 * 2,900 guesses a day at the defaults, months on average for one code.
 *
 * Counted for the whole server, not per address: one person signs in to it,
 * and behind a reverse proxy every request can come from the same address.
 * Someone guessing can therefore keep the owner out while they guess; a
 * correct code is still refused then, and is answered with when to try again.
 */

export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_FAILURE_WINDOW_MS = 5 * 60_000;

export class LoginThrottle {
    #failures: number[] = [];
    readonly #maxFailures: number;
    readonly #windowMs: number;
    readonly #now: () => number;

    constructor({
        maxFailures = LOGIN_MAX_FAILURES,
        windowMs = LOGIN_FAILURE_WINDOW_MS,
        now = Date.now
    }: { maxFailures?: number; windowMs?: number; now?: () => number } = {}) {
        this.#maxFailures = maxFailures;
        this.#windowMs = windowMs;
        this.#now = now;
    }

    /** Milliseconds until a sign-in may be tried again, or 0 when one may be tried now. */
    retryAfterMs(): number {
        const now = this.#now();
        this.#failures = this.#failures.filter((at) => now - at < this.#windowMs);
        if (this.#failures.length < this.#maxFailures) {
            return 0;
        }
        return this.#failures[0] + this.#windowMs - now;
    }

    noteFailure() {
        this.#failures.push(this.#now());
    }
}
