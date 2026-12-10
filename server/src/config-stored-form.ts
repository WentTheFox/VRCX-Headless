/**
 * What each `configRepository` setter leaves stored. Kept free of imports so
 * the RPC access checks and the config versions can both use it.
 */

/** The string each setter stores, as `src/services/config.js` converts it. */
const STORED_FORM: Readonly<Record<string, (value: unknown) => string>> = {
    setString: (value) => String(value),
    setBool: (value) => (value ? 'true' : 'false'),
    setInt: (value) => String(value),
    setFloat: (value) => String(value),
    setObject: (value) => String(JSON.stringify(value)),
    setArray: (value) => String(JSON.stringify(value))
};

export const CONFIG_SETTER_METHODS: readonly string[] = Object.keys(STORED_FORM);

/** Whether `method` is a `configRepository` write: a setter or `remove`. */
export function isConfigWrite(method: unknown): boolean {
    return method === 'remove' || (typeof method === 'string' && Object.hasOwn(STORED_FORM, method));
}

/**
 * The string a write leaves stored, or null for a `remove`.
 *
 * @param method A setter, or `remove`
 */
export function storedFormOf(method: string, value: unknown): string | null {
    return method === 'remove' ? null : STORED_FORM[method](value);
}
