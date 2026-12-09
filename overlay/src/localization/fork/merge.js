/**
 * Deep merge of vue-i18n message trees: `overlay`'s strings replace or extend
 * `base`'s. Separate from `./index.js`, which imports `./en.json`, so the
 * headless server (plain Node, no JSON imports) can use it too.
 *
 * @param {Record<string, any>} base
 * @param {Record<string, any>} overlay
 * @returns {Record<string, any>} A new object; neither argument is changed
 */
export function mergeMessages(base, overlay) {
    const out = { ...base };
    for (const [key, value] of Object.entries(overlay)) {
        const current = out[key];
        out[key] =
            value && typeof value === 'object' && current && typeof current === 'object'
                ? mergeMessages(current, value)
                : value;
    }
    return out;
}
