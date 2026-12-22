/**
 * What each `configRepository` setter leaves stored. Kept free of imports so
 * the server's access checks and config versions, and the clients' config
 * cache, all use it.
 */

import { asText } from './text.ts';

/** The string each setter stores, as `src/services/config.js` converts it. */
const STORED_FORM: Readonly<Record<string, (value: unknown) => string>> = {
    setString: (value) => asText(value),
    setBool: (value) => (value ? 'true' : 'false'),
    setInt: (value) => asText(value),
    setFloat: (value) => asText(value),
    setObject: (value) => String(JSON.stringify(value)),
    setArray: (value) => String(JSON.stringify(value))
};

export const CONFIG_SETTER_METHODS: readonly string[] = Object.keys(STORED_FORM);

/** Whether `method` is a `configRepository` write: a setter or `remove`. */
export function isConfigWrite(method: unknown): boolean {
    return method === 'remove' || (typeof method === 'string' && Object.hasOwn(STORED_FORM, method));
}

/**
 * The string a write leaves stored, or null for a `remove` (or a name that is not a setter).
 *
 * @param method A setter, or `remove`
 */
export function storedFormOf(method: string, value: unknown): string | null {
    const form = STORED_FORM[method];
    if (method === 'remove' || form === undefined) {
        return null;
    }
    return form(value);
}
