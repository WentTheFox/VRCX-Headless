/**
 * `String(value)` for a value nothing has typed: an RPC argument, a caught
 * error, parsed JSON. An object gives `[object Object]` and an array its
 * elements joined, so use this only where that is harmless or wanted; check
 * the type first where it is not.
 */
export function asText(value: unknown): string {
    // The one place the type is asserted, so that `typescript/no-base-to-string`
    // still reports a `String()` of an unknown value everywhere else.
    const text = value as string;
    return String(text);
}
