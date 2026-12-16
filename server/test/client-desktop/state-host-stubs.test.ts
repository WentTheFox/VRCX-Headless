/**
 * The state host's Node stand-ins for the UI modules upstream's store graph
 * imports: no-op UI actions, log-line noty/toast, and the alias map keeping
 * the server's data-layer aliases plus the desktop dispatchers and stubs.
 */
import { describe, expect, it, vi } from 'vitest';

import * as appActions from '../../../client-desktop/state-host/stubs/app-actions.ts';
import { setFaviconDot } from '../../../client-desktop/state-host/stubs/favicon.ts';
import Noty from '../../../client-desktop/state-host/stubs/noty.ts';
import defaultExport, {
    Toaster,
    toast,
    toast as namedToast,
    useVueSonner
} from '../../../client-desktop/state-host/stubs/toast.ts';
import { aliases, packageAliases } from '../../../client-desktop/state-host/aliases.ts';

describe('state host UI stubs', () => {
    it('no-ops UI actions and the favicon setter', async () => {
        for (const fn of Object.values(appActions)) {
            expect(fn).toBeTypeOf('function');
            expect(fn('x')).toBeUndefined();
        }
        await expect(setFaviconDot('red')).resolves.toBeUndefined();
        await expect(setFaviconDot(false)).resolves.toBeUndefined();
    });

    it('prints noty messages as log lines and strips markup', () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
            const noty = new Noty({ type: 'success', text: '<b>Hello</b> world' });
            expect(noty.type).toBe('success');
            expect(noty.text).toBe('Hello world');
            expect(noty.show()).toBe(noty);
            expect(log).toHaveBeenCalledWith('[state-host] noty.success: Hello world');
            const defaulted = new Noty();
            expect(defaulted.type).toBe('info');
            expect(defaulted.text).toBe('');
            expect(defaulted.close()).toBeUndefined();
            expect(Noty.closeAll()).toBeUndefined();
            expect(Noty.setMaxVisible()).toBeUndefined();
            expect(Noty.overrideDefaults()).toBeUndefined();
        } finally {
            log.mockRestore();
        }
    });

    it('prints toast variants with optional descriptions and keeps the sonner surface', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
            toast('plain');
            expect(log).toHaveBeenLastCalledWith('[state-host] toast.default: plain');
            toast.success({ ok: true }, { description: 'saved' });
            expect(log).toHaveBeenLastCalledWith('[state-host] toast.success: {"ok":true} ("saved")');
            for (const variant of ['info', 'message', 'warning', 'error', 'loading', 'custom'] as const) {
                expect(toast[variant]('msg')).toBe(variant);
            }
            expect(toast.dismiss()).toBeUndefined();
            expect(await toast.promise(Promise.resolve(7))).toBe(7);
            expect(namedToast).toBeDefined();
            expect(Toaster.render()).toBeNull();
            expect(Toaster.name).toBe('Toaster');
            expect(useVueSonner()).toEqual({ activeToasts: [] });
            expect(defaultExport.install()).toBeUndefined();
        } finally {
            log.mockRestore();
        }
    });

    it('maps the store graph data layer, desktop dispatchers and UI stubs', () => {
        expect(aliases['vrcx/src/services/database/index.js']).toBeDefined();
        expect(aliases['vrcx/src/stores/modal.js']).toBe('server/src/shims/modal.ts');
        expect(aliases['vrcx/src/shared/utils/appActions.js']).toBe('client-desktop/state-host/stubs/app-actions.ts');
        expect(aliases['client-web/shims/favicon.ts']).toBe('client-desktop/state-host/stubs/favicon.ts');
        expect(aliases['vrcx/src/shared/utils/clock.js']).toBeUndefined();
        expect(packageAliases['vue-sonner']).toBe('client-desktop/state-host/stubs/toast.ts');
        expect(packageAliases.noty).toBe('client-desktop/state-host/stubs/noty.ts');
    });
});
