/**
 * The headless state host's alias set: the server's data-layer aliases (the
 * store graph runs under Node the same way the server's does), the desktop
 * client's headless dispatchers, and no-op UI stubs for dialogs and toasts.
 * Kept in step with `server/test/harness/client-aliases.ts`, which runs the
 * same graph for tests.
 */
import { clientDesktopAliases } from '../aliases.ts';
import {
    aliases as serverAliases,
    packageAliases as serverPackageAliases,
    resolveExtensions,
    resolveIndexFiles
} from '../../server/aliases.ts';

const SERVER_ONLY = new Set([
    // The desktop carries its own UI actions and clock; both are client build semantics.
    'vrcx/src/shared/utils/appActions.js',
    'vrcx/src/shared/utils/clock.js'
]);

export const aliases: Record<string, string> = {
    ...Object.fromEntries(Object.entries(serverAliases).filter(([from]) => !SERVER_ONLY.has(from))),
    ...clientDesktopAliases,
    // The state host has no dialogs and no page chrome; these are the
    // server's structured-log stand-ins rather than recording test stubs.
    'vrcx/src/stores/modal.js': 'server/src/shims/modal.ts',
    'vrcx/src/shared/utils/appActions.js': 'client-desktop/state-host/stubs/app-actions.ts',
    // Vite-only `import.meta.glob` for the tab icon.
    'client-web/shims/favicon.ts': 'client-desktop/state-host/stubs/favicon.ts'
};

export const packageAliases: Record<string, string> = {
    ...serverPackageAliases,
    'vue-sonner': 'client-desktop/state-host/stubs/toast.ts',
    noty: 'client-desktop/state-host/stubs/noty.ts'
};

export { resolveExtensions, resolveIndexFiles };
