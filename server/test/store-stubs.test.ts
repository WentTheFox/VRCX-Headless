/**
 * The no-op stores that stand in for upstream's UI and update-loop stores:
 * the server's dialog store and the web client's update loop.
 */
import { createPinia, setActivePinia } from 'pinia';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const installCurrentInstanceSync = vi.hoisted(() => vi.fn());
vi.mock('../../client-web/shims/current-instance-sync.ts', () => ({ installCurrentInstanceSync }));

const { useUiStore } = await import('../src/shims/ui.ts');
const { useUpdateLoopStore } = await import('../../client-web/shims/update-loop.ts');

beforeEach(() => {
    setActivePinia(createPinia());
});

describe('server dialog store', () => {
    it('reports that no dialog is open, so callers take their normal path', () => {
        expect(useUiStore().openDialog()).toBe(false);
    });
});

describe('web client update loop', () => {
    it('starts the current-instance sync at boot and polls nothing itself', () => {
        const store = useUpdateLoopStore();
        store.updateLoop();
        store.setNextCurrentUserRefresh();
        expect(installCurrentInstanceSync).toHaveBeenCalledTimes(1);
        expect(store.nextCurrentUserRefresh).toBe(0);
    });
});
