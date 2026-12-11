import { createPinia, defineStore, setActivePinia } from 'pinia';
import { nextTick, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const isGameRunning = ref(false);
const setObject = vi.fn(() => Promise.resolve());
const getObject = vi.fn(() => Promise.resolve(null));

vi.mock('../game', () => ({
    useGameStore: defineStore('GameMock', () => ({ isGameRunning }))
}));
vi.mock('../../services/config', () => ({ default: { setObject, getObject } }));

const { CURRENT_INSTANCE_KEY, normalizeSnapshot, orderPlayers, useCurrentInstanceStore } =
    await import('../currentInstance');
const { useLocationStore } = await import('../location');

const LOCATION = 'wrld_00000000-0000-0000-0000-000000000001:12345~region(eu)';

function join(locationStore, userId, displayName, joinTime) {
    locationStore.lastLocation.playerList.set(userId, { userId, displayName, joinTime });
}

describe('normalizeSnapshot', () => {
    test('rejects anything without a location', () => {
        expect(normalizeSnapshot(null)).toBeNull();
        expect(normalizeSnapshot({})).toBeNull();
        expect(normalizeSnapshot({ location: '' })).toBeNull();
        expect(normalizeSnapshot('x')).toBeNull();
    });

    test('keeps only well-formed players and defaults the rest', () => {
        expect(
            normalizeSnapshot({
                location: LOCATION,
                players: [{ userId: 'usr_a', displayName: 'A', joinTime: 5 }, { displayName: 'no id' }, null]
            })
        ).toEqual({
            location: LOCATION,
            worldName: '',
            players: [{ userId: 'usr_a', displayName: 'A', joinTime: 5, leftTime: 0 }],
            gameRunning: false,
            updatedAt: 0
        });
    });
});

describe('orderPlayers', () => {
    const row = (name, leftTime = 0) => ({ leftTime, user: { displayName: name } });
    const names = (rows) => rows.map((r) => r.user.displayName);

    test('those still here come first, alphabetically', () => {
        expect(names(orderPlayers([row('Charlie'), row('alice'), row('Bob')]))).toEqual(['alice', 'Bob', 'Charlie']);
    });

    test('leavers follow, whoever left last first', () => {
        const ordered = orderPlayers([row('Zed', 100), row('Amy', 300), row('Mia'), row('Ben', 200), row('Al')]);
        expect(names(ordered)).toEqual(['Al', 'Mia', 'Amy', 'Ben', 'Zed']);
    });

    test('leavers who left at the same moment fall back to alphabetical, and the input is untouched', () => {
        const input = [row('Zed', 100), row('Amy', 100)];
        expect(names(orderPlayers(input))).toEqual(['Amy', 'Zed']);
        expect(names(input)).toEqual(['Zed', 'Amy']);
    });
});

describe('leavers', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        setActivePinia(createPinia());
        isGameRunning.value = false;
        setObject.mockClear();
        getObject.mockReset().mockResolvedValue(null);
    });

    afterEach(() => {
        useCurrentInstanceStore().$dispose();
        vi.useRealTimers();
    });

    const OTHER_LOCATION = 'wrld_00000000-0000-0000-0000-000000000002:99999~region(eu)';

    test('a player who leaves stays in the list with the time they left', async () => {
        const store = useCurrentInstanceStore();
        const locationStore = useLocationStore();
        isGameRunning.value = true;
        locationStore.lastLocation.location = LOCATION;
        join(locationStore, 'usr_a', 'A', 100);
        join(locationStore, 'usr_b', 'B', 200);
        await nextTick();

        vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
        locationStore.lastLocation.playerList.delete('usr_a');
        await nextTick();

        const a = store.snapshot.players.find((p) => p.userId === 'usr_a');
        const b = store.snapshot.players.find((p) => p.userId === 'usr_b');
        expect(a.leftTime).toBe(Date.parse('2026-11-30T12:00:00Z'));
        expect(a.joinTime).toBe(100);
        expect(b.leftTime).toBe(0);
    });

    test('someone who rejoins is present again with the new join time', async () => {
        const store = useCurrentInstanceStore();
        const locationStore = useLocationStore();
        isGameRunning.value = true;
        locationStore.lastLocation.location = LOCATION;
        join(locationStore, 'usr_a', 'A', 100);
        await nextTick();
        locationStore.lastLocation.playerList.delete('usr_a');
        await nextTick();
        expect(store.snapshot.players[0].leftTime).toBeGreaterThan(0);

        join(locationStore, 'usr_a', 'A', 500);
        await nextTick();
        expect(store.snapshot.players).toHaveLength(1);
        expect(store.snapshot.players[0]).toMatchObject({ joinTime: 500, leftTime: 0 });
    });

    test('moving to another instance does not turn the old one into leavers', async () => {
        const store = useCurrentInstanceStore();
        const locationStore = useLocationStore();
        isGameRunning.value = true;
        locationStore.lastLocation.location = LOCATION;
        join(locationStore, 'usr_a', 'A', 100);
        await nextTick();

        locationStore.lastLocation.location = OTHER_LOCATION;
        locationStore.lastLocation.playerList = new Map();
        join(locationStore, 'usr_b', 'B', 300);
        await nextTick();

        expect(store.snapshot.location).toBe(OTHER_LOCATION);
        expect(store.snapshot.players.map((p) => p.userId)).toEqual(['usr_b']);
    });

    test('leavers survive the game closing, so their time stays recorded', async () => {
        const store = useCurrentInstanceStore();
        const locationStore = useLocationStore();
        isGameRunning.value = true;
        locationStore.lastLocation.location = LOCATION;
        join(locationStore, 'usr_a', 'A', 100);
        join(locationStore, 'usr_b', 'B', 200);
        await nextTick();
        locationStore.lastLocation.playerList.delete('usr_a');
        await nextTick();

        isGameRunning.value = false;
        locationStore.lastLocation.location = '';
        locationStore.lastLocation.playerList = new Map();
        await nextTick();

        expect(store.snapshot.gameRunning).toBe(false);
        expect(store.snapshot.players.find((p) => p.userId === 'usr_a').leftTime).toBeGreaterThan(0);
        expect(store.snapshot.players.find((p) => p.userId === 'usr_b').leftTime).toBe(0);
    });
});

describe('useCurrentInstanceStore', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        setActivePinia(createPinia());
        isGameRunning.value = false;
        setObject.mockClear();
        getObject.mockReset().mockResolvedValue(null);
    });

    afterEach(() => {
        useCurrentInstanceStore().$dispose();
        vi.useRealTimers();
    });

    test('publishes the live player list, debounced, while in an instance', async () => {
        const store = useCurrentInstanceStore();
        const locationStore = useLocationStore();
        isGameRunning.value = true;
        locationStore.lastLocation.location = LOCATION;
        locationStore.lastLocation.name = 'Home';
        join(locationStore, 'usr_a', 'A', 100);
        await nextTick();
        join(locationStore, 'usr_b', 'B', 200);
        await nextTick();

        expect(store.snapshot.players.map((p) => p.userId)).toEqual(['usr_a', 'usr_b']);
        expect(store.snapshot.gameRunning).toBe(true);
        expect(setObject).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(600);
        expect(setObject).toHaveBeenCalledTimes(1);
        expect(setObject.mock.calls[0][0]).toBe(CURRENT_INSTANCE_KEY);
        expect(setObject.mock.calls[0][1].players).toHaveLength(2);
    });

    test('keeps the last instance, marked offline, when the game closes', async () => {
        const store = useCurrentInstanceStore();
        const locationStore = useLocationStore();
        isGameRunning.value = true;
        locationStore.lastLocation.location = LOCATION;
        join(locationStore, 'usr_a', 'A', 100);
        await nextTick();

        // what runLastLocationResetFlow does when the game exits
        isGameRunning.value = false;
        locationStore.lastLocation.location = '';
        locationStore.lastLocation.playerList = new Map();
        await nextTick();
        await vi.advanceTimersByTimeAsync(600);

        expect(store.snapshot.location).toBe(LOCATION);
        expect(store.snapshot.gameRunning).toBe(false);
        expect(store.snapshot.players).toHaveLength(1);
        expect(setObject.mock.calls.at(-1)[1].gameRunning).toBe(false);
    });

    test('a client that never ran the game publishes nothing', async () => {
        useCurrentInstanceStore();
        isGameRunning.value = true;
        isGameRunning.value = false;
        await nextTick();
        await vi.advanceTimersByTimeAsync(600);
        expect(setObject).not.toHaveBeenCalled();
    });

    test('loads the stored snapshot and applies remote ones unless live', async () => {
        const stored = { location: LOCATION, players: [{ userId: 'usr_a', displayName: 'A', joinTime: 1 }] };
        getObject.mockResolvedValue(stored);
        const store = useCurrentInstanceStore();
        await store.load();
        expect(store.snapshot.players).toHaveLength(1);

        store.applyRemote({ location: LOCATION, players: [], gameRunning: true });
        expect(store.snapshot.players).toHaveLength(0);
        store.applyRemote(null);
        expect(store.snapshot).toBeNull();

        const locationStore = useLocationStore();
        isGameRunning.value = true;
        locationStore.lastLocation.location = LOCATION;
        join(locationStore, 'usr_live', 'Live', 1);
        await nextTick();
        store.applyRemote(stored);
        expect(store.snapshot.players.map((p) => p.userId)).toEqual(['usr_live']);
    });

    test('stamps leave and update times with the injected clock', async () => {
        const store = useCurrentInstanceStore();
        let lineTime = Date.parse('2026-12-01T10:00:00Z');
        store.setClock(() => lineTime);
        const locationStore = useLocationStore();
        isGameRunning.value = true;
        locationStore.lastLocation.location = LOCATION;
        join(locationStore, 'usr_a', 'A', 100);
        join(locationStore, 'usr_b', 'B', 200);
        await nextTick();
        expect(store.snapshot.updatedAt).toBe(lineTime);

        lineTime = Date.parse('2026-12-01T10:05:00Z');
        locationStore.lastLocation.playerList.delete('usr_a');
        await nextTick();
        expect(store.snapshot.players.find((p) => p.userId === 'usr_a').leftTime).toBe(lineTime);
        expect(store.snapshot.updatedAt).toBe(lineTime);

        lineTime = Date.parse('2026-12-01T10:30:00Z');
        isGameRunning.value = false;
        await nextTick();
        expect(store.snapshot.updatedAt).toBe(lineTime);
    });

    // A client of a headless server: the server publishes, and a second writer would race it. Passing proves a
    // subscriber writes nothing and builds no snapshot of its own from its local game state.
    test('a store that is not the publisher never writes or builds the snapshot', async () => {
        const store = useCurrentInstanceStore();
        store.setPublisher(false);
        const locationStore = useLocationStore();
        isGameRunning.value = true;
        locationStore.lastLocation.location = LOCATION;
        join(locationStore, 'usr_a', 'A', 100);
        await nextTick();
        locationStore.lastLocation.playerList.delete('usr_a');
        await nextTick();
        isGameRunning.value = false;
        await nextTick();
        await vi.advanceTimersByTimeAsync(600);
        expect(setObject).not.toHaveBeenCalled();
        expect(store.snapshot).toBeNull();
    });

    // A desktop attached to a headless server keeps its own game and location state, from its own log, while the
    // server publishes the snapshot it builds from every desktop's lines, which may come from another desktop
    // holding the game seat. Passing proves such a desktop shows the server's snapshot, loaded and live, while its
    // own game runs in a real instance.
    test('a store that is not the publisher shows the published snapshot while its own game runs', async () => {
        const seatLocation = 'wrld_00000000-0000-0000-0000-000000000003:55555~region(eu)';
        const published = { location: seatLocation, players: [{ userId: 'usr_seat', joinTime: 1 }] };
        getObject.mockResolvedValue(published);
        const store = useCurrentInstanceStore();
        store.setPublisher(false);
        const locationStore = useLocationStore();
        isGameRunning.value = true;
        locationStore.lastLocation.location = LOCATION;
        join(locationStore, 'usr_local', 'Local', 1);
        await nextTick();
        await store.load();
        expect(store.snapshot.location).toBe(seatLocation);

        store.applyRemote({ location: seatLocation, players: [{ userId: 'usr_next', joinTime: 2 }] });
        join(locationStore, 'usr_local2', 'Local 2', 3);
        await nextTick();
        expect(store.snapshot.players.map((p) => p.userId)).toEqual(['usr_next']);
    });

    test('a publisher started after a restart marks the stored instance offline when the game closes', async () => {
        getObject.mockResolvedValue({ location: LOCATION, players: [], gameRunning: true, updatedAt: 1 });
        const store = useCurrentInstanceStore();
        store.setClock(() => 5);
        await store.load();
        isGameRunning.value = true;
        await nextTick();
        isGameRunning.value = false;
        await nextTick();
        await vi.advanceTimersByTimeAsync(600);
        expect(setObject).toHaveBeenCalledTimes(1);
        expect(setObject.mock.calls[0][1]).toMatchObject({ location: LOCATION, gameRunning: false, updatedAt: 5 });
    });

    test('a publisher started with no session open publishes a stored running snapshot as offline', async () => {
        getObject.mockResolvedValue({ location: LOCATION, players: [], gameRunning: true, updatedAt: 1 });
        const store = useCurrentInstanceStore();
        store.setClock(() => 7);
        await store.load();
        await vi.advanceTimersByTimeAsync(600);
        expect(store.snapshot).toMatchObject({ location: LOCATION, gameRunning: false, updatedAt: 7 });
        expect(setObject).toHaveBeenCalledTimes(1);
        expect(setObject.mock.calls[0][1]).toMatchObject({ gameRunning: false, updatedAt: 7 });
    });

    test('a publisher whose restored session is running leaves the stored snapshot as it is', async () => {
        getObject.mockResolvedValue({ location: LOCATION, players: [], gameRunning: true, updatedAt: 1 });
        isGameRunning.value = true;
        const store = useCurrentInstanceStore();
        await store.load();
        await vi.advanceTimersByTimeAsync(600);
        expect(store.snapshot.gameRunning).toBe(true);
        expect(setObject).not.toHaveBeenCalled();
    });

    test('a client that is not the publisher never rewrites a stored running snapshot', async () => {
        getObject.mockResolvedValue({ location: LOCATION, players: [], gameRunning: true, updatedAt: 1 });
        const store = useCurrentInstanceStore();
        store.setPublisher(false);
        await store.load();
        await vi.advanceTimersByTimeAsync(600);
        expect(store.snapshot.gameRunning).toBe(true);
        expect(setObject).not.toHaveBeenCalled();
    });
});
