/**
 * Client side of settings sync (`server/src/config-sync.ts`): another client
 * wrote a setting, the server published it on `/api/sync`, and this module
 * applies it. Shared by the web and desktop clients.
 *
 * Upstream's settings stores read their config once at startup into Pinia
 * refs, so refreshing the config cache alone changes nothing on screen. The
 * default response is therefore a persistent "reload to apply" toast. A
 * setting that *can* apply itself live opts in with `registerLiveSetting`;
 * when every changed key was handled that way no toast is shown.
 */
import { toast } from 'vue-sonner';

import configRepository from '../../vrcx/src/services/config.js';

import { SETTINGS_KEYS_BY_KEY } from '../../shared/protocol/settings-keys.ts';

import type { ClientConfigRepository } from './config.ts';
import { setStaleBaseHandler } from './config-repository.ts';

const TOAST_ID = 'headless-config-changed';
const TOAST_DEBOUNCE_MS = 400;

const liveSettings: {
    matches: (key: string) => boolean;
    apply: (key: string, value: any, removed: boolean) => boolean | void;
}[] = [];
let toastTimer = null;
let pendingReload = false;

/**
 * Lets one setting (or a family) refresh itself when another client changes
 * it, instead of asking for a reload.
 *
 * @param keyOrPattern An exact config key, or a pattern
 * @param apply Return `false` to fall back to the
 *   reload prompt (e.g. the value was unusable)
 * @returns Unregister
 */
export function registerLiveSetting(
    keyOrPattern: string | RegExp,
    apply: (key: string, value: any, removed: boolean) => boolean | void
): () => void {
    const matches = keyOrPattern instanceof RegExp ? (key) => keyOrPattern.test(key) : (key) => key === keyOrPattern;
    const entry = { matches, apply };
    liveSettings.push(entry);
    return () => {
        const index = liveSettings.indexOf(entry);
        if (index !== -1) {
            liveSettings.splice(index, 1);
        }
    };
}

/**
 * Only a setting's change can leave a store field stale. Every other key (the
 * server's own data, such as `isGameNoVR` or the friend numbering) is read
 * where it is used, so the refreshed cache is all it needs.
 */
function isSetting(key: string): boolean {
    return SETTINGS_KEYS_BY_KEY.has(key.toLowerCase());
}

function promptReload() {
    pendingReload = true;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        if (!pendingReload) {
            return;
        }
        pendingReload = false;
        toast.info('Settings were changed in another VRCX window', {
            id: TOAST_ID,
            duration: Infinity,
            description: 'Reload to apply them here.',
            action: { label: 'Reload', onClick: () => window.location.reload() }
        });
    }, TOAST_DEBOUNCE_MS);
}

type RemoteApplier = Partial<Pick<ClientConfigRepository, 'applyRemote' | 'clearCache'>>;

/**
 * After a gap in the sync channel, other clients' setting changes may have
 * been missed: forgets the cached settings, reads each one again, and asks
 * for a reload if any changed, as a relayed change would.
 *
 * @returns The keys whose value changed
 */
export async function revalidateConfigCache(): Promise<string[]> {
    const repository = configRepository as RemoteApplier & Record<string, any>;
    const cached = repository.clearCache?.() ?? [];
    const changed = new Set<string>();
    await Promise.all(
        cached.map(async (read) => {
            try {
                const now = await repository[read.method](read.key, read.defaultValue);
                if (JSON.stringify(now) !== JSON.stringify(read.value)) {
                    changed.add(read.key);
                }
            } catch {
                // Read again when next asked for.
            }
        })
    );
    if ([...changed].some(isSetting)) {
        promptReload();
    }
    return [...changed];
}

/** Runs the live settings registered for `key`; false when none handled it and the page needs a reload. */
function applyLive(key: string, value: unknown, removed: boolean): boolean {
    const live = liveSettings.filter((entry) => entry.matches(key));
    let handled = live.length > 0;
    for (const entry of live) {
        try {
            if (entry.apply(key, value, removed) === false) {
                handled = false;
            }
        } catch {
            handled = false;
        }
    }
    return handled;
}

/**
 * @param frame A `config` message, as a set or a remove, with the key's version after it
 */
export function handleConfigFrame(frame: { key?: unknown; method?: unknown; value?: unknown; version?: unknown }) {
    if (typeof frame?.key !== 'string' || typeof frame.method !== 'string') {
        return;
    }
    const removed = frame.method === 'remove';
    const hasValue = !removed && 'value' in frame;
    const version = typeof frame.version === 'number' ? frame.version : undefined;
    // Only the client shims' repository has `applyRemote`; upstream's, which
    // this import names before the client build aliases it, does not.
    const applied = (configRepository as RemoteApplier).applyRemote?.(
        frame.key,
        removed,
        hasValue,
        frame.value,
        version
    );
    if (applied === false) {
        // A late message: this client already holds this version or a newer one.
        return;
    }
    if (!applyLive(frame.key, frame.value, removed) && isSetting(frame.key)) {
        promptReload();
    }
}

/**
 * A whole-value write this client made was refused because another client
 * changed the key first. The repository has put the server's value in its
 * cache; this shows it.
 */
export function handleStaleBase(key: string, current: { value: unknown; version: number }) {
    if (!applyLive(key, current.value, false)) {
        promptReload();
    }
}

setStaleBaseHandler(handleStaleBase);
