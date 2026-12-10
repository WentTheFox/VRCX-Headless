// Fork-owned (no upstream counterpart). The "Current Instance" snapshot: who is
// in the logged-in user's instance, kept after the game closes.
//
// Upstream's `locationStore.lastLocation` is the live truth, but
// `runLastLocationResetFlow` wipes it when the game closes. So the publisher
// mirrors it into one shared config key (`VRCX_currentInstanceSnapshot`). With
// a headless server, the server's own instance of this store is the only
// publisher: it runs the desktop's game-log lines, so the list is right with
// the desktop closed, and every client applies the key as it changes. A local
// desktop publishes to its own settings.
//
// Event-driven, no polling: a Vue `watch` on the live state publishes (debounced),
// and the config relay pushes remote changes in.
import { computed, ref, watch } from 'vue';
import { defineStore } from 'pinia';

import configRepository from '../services/config';
import { compareByDisplayName, isRealInstance } from '../shared/utils';
import { useGameStore } from './game';
import { useLocationStore } from './location';

export const CURRENT_INSTANCE_KEY = 'VRCX_currentInstanceSnapshot';
const PUBLISH_DEBOUNCE_MS = 500;

/**
 * @typedef {{ userId: string; displayName: string; joinTime: number; leftTime: number }} SnapshotPlayer
 *
 * @typedef {{
 *     location: string;
 *     worldName: string;
 *     players: SnapshotPlayer[];
 *     gameRunning: boolean;
 *     updatedAt: number;
 * }} CurrentInstanceSnapshot
 */

/**
 * @param {any} value Whatever the config key held
 * @returns {CurrentInstanceSnapshot | null}
 */
export function normalizeSnapshot(value) {
    if (!value || typeof value !== 'object' || typeof value.location !== 'string' || !value.location) {
        return null;
    }
    return {
        location: value.location,
        worldName: typeof value.worldName === 'string' ? value.worldName : '',
        players: Array.isArray(value.players)
            ? value.players
                  .filter((p) => p && typeof p.userId === 'string')
                  .map((p) => ({
                      userId: p.userId,
                      displayName: typeof p.displayName === 'string' ? p.displayName : '',
                      joinTime: Number(p.joinTime) || 0,
                      // Set once they have left; 0 while they are still here.
                      leftTime: Number(p.leftTime) || 0
                  }))
            : [],
        gameRunning: value.gameRunning === true,
        updatedAt: Number(value.updatedAt) || 0
    };
}

/**
 * The order the Current Instance list is shown in: two groups. Players still
 * here come first, alphabetically. Players who have left follow, whoever left
 * last at the top of that group (ties alphabetical).
 *
 * @template {{ leftTime?: number; user: { displayName?: string } }} T
 * @param {T[]} rows
 * @returns {T[]} A new, sorted array
 */
export function orderPlayers(rows) {
    return [...rows].sort((a, b) => {
        const aLeft = Boolean(a.leftTime);
        const bLeft = Boolean(b.leftTime);
        if (aLeft !== bLeft) {
            return aLeft - bLeft;
        }
        return (aLeft ? (b.leftTime ?? 0) - (a.leftTime ?? 0) : 0) || compareByDisplayName(a.user, b.user);
    });
}

export const useCurrentInstanceStore = defineStore('CurrentInstance', () => {
    const locationStore = useLocationStore();
    const gameStore = useGameStore();

    /** @type {import('vue').Ref<CurrentInstanceSnapshot | null>} */
    const snapshot = ref(null);
    /** The last snapshot this client wrote, so going offline can re-mark it. */
    let lastPublished = null;
    let publishTimer = null;
    // Whether this store writes the snapshot key. A client of a headless server
    // does not: the server publishes, and a second writer would race it.
    let publisher = true;
    // The time leave and update times are stamped with: the server's is the
    // time of the game-log line it is running, not when it ran it.
    let clock = () => Date.now();

    // Only a client that is itself in a real instance has live data to share.
    // Web clients and a desktop client with the game closed never qualify, so
    // they can never overwrite someone else's snapshot with an empty one.
    const isLive = computed(() => gameStore.isGameRunning && isRealInstance(locationStore.lastLocation.location));

    // Upstream deletes a player from `playerList` the moment they leave. To keep
    // them in the list (faded, with their time in the instance) this store
    // remembers who was there on the previous change and diffs against it.
    // Plain, non-reactive state: it only ever feeds the next published snapshot.
    const MAX_LEAVERS = 100;
    /** @type {Map<string, SnapshotPlayer>} */
    const knownPlayers = new Map();
    /** @type {Map<string, SnapshotPlayer>} */
    const leavers = new Map();
    let knownLocation = '';

    /** @param {any} p */
    const toSnapshotPlayer = (p) => ({
        userId: p.userId,
        displayName: p.displayName || '',
        joinTime: Number(p.joinTime) || 0,
        leftTime: 0
    });

    function resetLeaverTracking() {
        knownPlayers.clear();
        leavers.clear();
        knownLocation = '';
    }

    /** Called on every live change, before the snapshot is built. */
    function syncLeavers() {
        const { location, playerList } = locationStore.lastLocation;
        if (location !== knownLocation) {
            // A different instance: nobody from the last one "left" this one.
            resetLeaverTracking();
            knownLocation = location;
        }
        const now = clock();
        for (const [userId, player] of knownPlayers) {
            if (!playerList.has(userId)) {
                leavers.set(userId, { ...player, leftTime: now });
            }
        }
        knownPlayers.clear();
        for (const player of playerList.values()) {
            knownPlayers.set(player.userId, toSnapshotPlayer(player));
            // Rejoined: they are here again, with a fresh join time.
            leavers.delete(player.userId);
        }
        while (leavers.size > MAX_LEAVERS) {
            leavers.delete(leavers.keys().next().value);
        }
    }

    /** @returns {CurrentInstanceSnapshot} */
    function buildLive() {
        const { location, name, playerList } = locationStore.lastLocation;
        return {
            location,
            worldName: name || '',
            players: [...[...playerList.values()].map(toSnapshotPlayer), ...leavers.values()],
            gameRunning: true,
            updatedAt: clock()
        };
    }

    /** @param {CurrentInstanceSnapshot} next */
    function publish(next) {
        lastPublished = next;
        snapshot.value = next;
        if (!publisher) {
            return;
        }
        clearTimeout(publishTimer);
        publishTimer = setTimeout(() => {
            configRepository.setObject(CURRENT_INSTANCE_KEY, lastPublished).catch((err) => {
                console.error('Failed to publish the current instance snapshot', err);
            });
        }, PUBLISH_DEBOUNCE_MS);
    }

    // Everything the snapshot depends on, minus the timestamp and the leavers
    // (which only change as a result of this changing), so an unrelated
    // reactive change doesn't republish an identical list.
    watch(
        () =>
            isLive.value
                ? JSON.stringify({
                      ...buildLive(),
                      players: [...locationStore.lastLocation.playerList.keys()],
                      updatedAt: 0
                  })
                : null,
        (serialized) => {
            if (serialized) {
                syncLeavers();
                publish(buildLive());
            }
        },
        { flush: 'post' }
    );

    // Game closed: keep the last instance, mark it offline. Everyone still
    // here stays without a leave time, so their time is frozen at this moment.
    watch(
        () => gameStore.isGameRunning,
        (running) => {
            if (!running) {
                // The next session starts from scratch, whatever it joins.
                knownPlayers.clear();
                knownLocation = '';
                if (lastPublished) {
                    publish({ ...lastPublished, gameRunning: false, updatedAt: clock() });
                }
            }
        }
    );

    async function load() {
        if (isLive.value) {
            return;
        }
        snapshot.value = normalizeSnapshot(await configRepository.getObject(CURRENT_INSTANCE_KEY, null));
        // A publisher started after a restart still marks the stored instance offline when its game closes.
        if (publisher && !isLive.value && lastPublished === null) {
            lastPublished = snapshot.value;
            // Stored while the game ran, but it does not run now: it stopped while nothing was publishing.
            if (snapshot.value?.gameRunning && !gameStore.isGameRunning) {
                publish({ ...snapshot.value, gameRunning: false, updatedAt: clock() });
            }
        }
    }

    /** @param {boolean} enabled Whether this store writes the snapshot key */
    function setPublisher(enabled) {
        publisher = enabled;
        if (!enabled) {
            clearTimeout(publishTimer);
        }
    }

    /** @param {() => number} now What leave and update times are stamped with */
    function setClock(now) {
        clock = now;
    }

    /**
     * Another client published a snapshot. Ignored while this client has live
     * data of its own.
     *
     * @param {any} value
     */
    function applyRemote(value) {
        if (isLive.value) {
            return;
        }
        snapshot.value = normalizeSnapshot(value);
    }

    return { snapshot, isLive, load, applyRemote, setPublisher, setClock };
});
