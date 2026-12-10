/**
 * Client side of settings sync (`server/src/config-sync.ts`): another client
 * wrote a setting, the server published it on `/api/sync`, and this module
 * applies it. Shared by the web and desktop clients.
 *
 * Every key refreshes the config cache (the settings snapshot a client takes
 * at start and on each resync, `shared/link/config-cache.ts`). A key in the settings table is then
 * applied live to this page's stores (`settings-live.ts`), unless its effect
 * restyles or reloads the page, which a persistent "reload to apply" toast
 * asks for. A key registered with `registerLiveSetting` uses its own handler.
 * Any other key is read where it is used, so the refreshed cache is enough.
 */
import { toast } from 'vue-sonner';

import configRepository from '../../vrcx/src/services/config.js';

import { SETTINGS_KEYS_BY_KEY } from '../../shared/protocol/settings-keys.ts';

import type { ClientConfigRepository } from './config.ts';
import { setStaleBaseHandler } from './config-repository.ts';
import { settingsLive } from './settings-live.ts';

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
 * After a resync the handler is given the key lowercased, and a value from
 * the snapshot: a stored JSON object or array parsed, anything else the
 * stored string. A key written with `setString` whose value is JSON therefore
 * arrives parsed, where its `config` message carries the string.
 *
 * @param keyOrPattern An exact config key, or a pattern; both match without letter case
 * @param apply Return `false` to fall back to the
 *   reload prompt (e.g. the value was unusable)
 * @returns Unregister
 */
export function registerLiveSetting(
    keyOrPattern: string | RegExp,
    apply: (key: string, value: any, removed: boolean) => boolean | void
): () => void {
    // Compared without letter case: a snapshot names keys lowercased, as the server stores them.
    const pattern =
        keyOrPattern instanceof RegExp
            ? new RegExp(keyOrPattern.source, `${keyOrPattern.flags.replace(/[gyi]/g, '')}i`)
            : null;
    const matches =
        pattern !== null
            ? (key: string) => pattern.test(key)
            : (key: string) => key.toLowerCase() === (keyOrPattern as string).toLowerCase();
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

type RemoteApplier = Partial<Pick<ClientConfigRepository, 'applyRemote' | 'refreshSnapshot'>>;

/**
 * After a gap in the sync channel, other clients' setting changes may have
 * been missed, or the server's database replaced: takes the settings snapshot
 * again and applies each key whose value changed, as a `config` message
 * would. Run while the resync holds incoming `config` messages, which are then
 * delivered under the version rule.
 *
 * @param epoch The sync hub's epoch; on a new one the snapshot replaces what this client holds
 * @returns The keys whose value changed, lowercased
 * @throws When the snapshot cannot be taken, so the resync tries again
 */
export async function revalidateConfigCache(epoch: string | null = null): Promise<string[]> {
    const changes = (await (configRepository as RemoteApplier).refreshSnapshot?.(epoch)) ?? [];
    for (const change of changes) {
        applySetting(change.key, change.removed, asMessageValue(change.value));
    }
    return changes.map((change) => change.key);
}

/**
 * A stored string as a `config` message would carry it: a JSON object or
 * array parsed, as `getObject` reads it, anything else the string itself,
 * which the settings apply reads as stored. Undefined when only the server
 * holds the value.
 */
function asMessageValue(stored: string | undefined): unknown {
    if (stored === undefined) {
        return undefined;
    }
    try {
        const parsed = JSON.parse(stored);
        return parsed !== null && typeof parsed === 'object' ? parsed : stored;
    } catch {
        return stored;
    }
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
    applySetting(frame.key, removed, hasValue ? frame.value : undefined);
}

/** A registered handler, else the table's live apply, else (a restyle, or a failed apply) the reload prompt. */
function applySetting(key: string, removed: boolean, value: unknown) {
    if (applyLive(key, value, removed) || !isSetting(key)) {
        return;
    }
    settingsLive.apply(key, removed, value).then(
        (result) => {
            if (result === 'reload') {
                promptReload();
            }
        },
        (err) => {
            console.warn(`Could not apply ${key} from another device; reload to apply it`, err);
            promptReload();
        }
    );
}

/**
 * A whole-value write this client made was refused because another client
 * changed the key first. The repository has put the server's value in its
 * cache; this shows it.
 */
export function handleStaleBase(key: string, current: { value: unknown; version: number }) {
    applySetting(key, false, current.value);
}

setStaleBaseHandler(handleStaleBase);
