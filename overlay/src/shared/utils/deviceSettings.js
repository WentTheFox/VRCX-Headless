import { computed, ref } from 'vue';

/**
 * Fork-owned: per-device overrides of settings that are otherwise shared by
 * every device on the account (the synced settings, `configRepository`).
 *
 * An override is kept in `VRCXStorage`, which is machine-local (the desktop's
 * `VRCX.json`, the browser's `localStorage`), as one JSON object of
 * `{ <config key>: value }` under {@link DEVICE_OVERRIDES_KEY}. It never
 * reaches the server. While a key has an override its value wins on this
 * device; with none, the synced value applies, so the synced value stays what
 * every other device uses and what this device falls back to.
 *
 * Falling back is the default for anything unexpected, so a renamed or
 * retyped setting never leaves a device stuck on a stale value: a stored
 * entry counts only when its key is in {@link DEVICE_OVERRIDABLE} and its
 * value is of the type listed there. Anything else is ignored when read and
 * dropped the next time the overrides are written.
 */

export const DEVICE_OVERRIDES_KEY = 'VRCXHeadless_DeviceSettingOverrides';

/**
 * The settings a device may override, by config key, with the type of the
 * value. To make another setting overridable add it here, and read it through
 * {@link createDeviceSetting}. Changing a key or its type here orphans the
 * stored overrides for it, which then fall back to the synced value.
 *
 * @type {Record<string, { type: 'boolean' | 'string' | 'number' }>}
 */
export const DEVICE_OVERRIDABLE = {
    VRCX_StartAtWindowsStartup: { type: 'boolean' }
};

/**
 * @param {string} key
 * @param {unknown} value
 * @returns {boolean} Whether `value` is a valid override for `key`
 */
function isValidOverride(key, value) {
    return (
        Object.hasOwn(DEVICE_OVERRIDABLE, key) &&
        typeof value === DEVICE_OVERRIDABLE[key].type &&
        (typeof value !== 'number' || Number.isFinite(value))
    );
}

/**
 * @param {unknown} raw The stored text; anything but a JSON object of valid overrides gives none
 * @returns {Record<string, boolean | string | number>} The valid overrides in it
 */
export function parseDeviceOverrides(raw) {
    let parsed;
    try {
        parsed = JSON.parse(typeof raw === 'string' && raw ? raw : '{}');
    } catch {
        return {};
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {};
    }
    const overrides = {};
    for (const [key, value] of Object.entries(parsed)) {
        if (isValidOverride(key, value)) {
            overrides[key] = value;
        }
    }
    return overrides;
}

// Writes go one at a time, each reading the stored object just before it
// writes, so two settings changed together keep both.
let writes = Promise.resolve();

/**
 * @param {string} key
 * @param {boolean | string | number | undefined} value `undefined` removes the override
 * @returns {Promise<void>} Settles once stored; never rejects
 */
function storeOverride(key, value) {
    writes = writes.then(async () => {
        try {
            const overrides = parseDeviceOverrides(await VRCXStorage.Get(DEVICE_OVERRIDES_KEY));
            if (value === undefined) {
                delete overrides[key];
            } else {
                overrides[key] = value;
            }
            await VRCXStorage.Set(DEVICE_OVERRIDES_KEY, JSON.stringify(overrides));
        } catch (error) {
            console.error('Failed to store a device setting override', error);
        }
    });
    return writes;
}

/**
 * One overridable setting. `synced` is the ref holding the synced value; the
 * store keeps writing that as before.
 *
 * @template T
 * @param {string} key The setting's config key, one of {@link DEVICE_OVERRIDABLE}
 * @param {{ value: T }} synced
 * @returns {{
 *     isOverridden: import('vue').ComputedRef<boolean>;
 *     effective: import('vue').ComputedRef<T>;
 *     load: () => Promise<void>;
 *     setOverride: (value: T) => Promise<void>;
 *     clearOverride: () => Promise<void>;
 * }}
 */
export function createDeviceSetting(key, synced) {
    if (!Object.hasOwn(DEVICE_OVERRIDABLE, key)) {
        throw new Error(`${key} is not in DEVICE_OVERRIDABLE`);
    }
    const override = ref(undefined);
    const isOverridden = computed(() => override.value !== undefined);
    const effective = computed(() => (isOverridden.value ? override.value : synced.value));

    async function load() {
        try {
            override.value = parseDeviceOverrides(await VRCXStorage.Get(DEVICE_OVERRIDES_KEY))[key];
        } catch {
            override.value = undefined;
        }
    }
    function setOverride(value) {
        if (!isValidOverride(key, value)) {
            return Promise.resolve();
        }
        override.value = value;
        return storeOverride(key, value);
    }
    function clearOverride() {
        override.value = undefined;
        return storeOverride(key, undefined);
    }

    return { isOverridden, effective, load, setOverride, clearOverride };
}
