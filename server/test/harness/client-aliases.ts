/**
 * The headless client's alias set, the fourth alias map beside the server's
 * (`server/aliases.ts`) and the two client builds' (`client-web/aliases.ts`,
 * `client-desktop/aliases.ts`). Keep it in step with them at each upstream
 * sync.
 *
 * It is the server's set with the server's own semantics taken out, plus a
 * client build's set:
 *
 * - The dialogs (`modal.js`), UI actions (`appActions.js`), toasts (`vue-sonner`) and greetings (`noty`) are recording
 *   stubs, so a test can see what a user would have been shown.
 * - `clock.js` is upstream's: the server bounds "now" by desktop connectivity, a client does not.
 * - The database, config and polling-daemon seams are the web client's, or the desktop client's dispatchers when
 *   `VRCX_HEADLESS_CLIENT=desktop`.
 * - The web client's tab icon, whose module only Vite can load, is a no-op.
 *
 * Read by `server/hooks.mts` through its registration data
 * (`headless-client/register.mts`), in the hooks' own thread.
 */
import { clientDesktopAliases } from '../../../client-desktop/aliases.ts';
import { clientWebAliases } from '../../../client-web/aliases.ts';
import {
    aliases as serverAliases,
    packageAliases as serverPackageAliases,
    resolveExtensions,
    resolveIndexFiles
} from '../../aliases.ts';

const STUBS = 'server/test/harness/headless-client/stubs';

const SERVER_ONLY = new Set([
    'vrcx-patched/src/stores/modal.js',
    'vrcx-patched/src/shared/utils/appActions.js',
    'vrcx-patched/src/shared/utils/clock.js'
]);

const clientBuildAliases = process.env.VRCX_HEADLESS_CLIENT === 'desktop' ? clientDesktopAliases : clientWebAliases;

export const aliases: Record<string, string> = {
    ...Object.fromEntries(Object.entries(serverAliases).filter(([from]) => !SERVER_ONLY.has(from))),
    ...clientBuildAliases,
    'vrcx-patched/src/stores/modal.js': `${STUBS}/modal.ts`,
    'vrcx-patched/src/shared/utils/appActions.js': `${STUBS}/app-actions.ts`,
    // Vite-only `import.meta.glob` for the tab icon.
    'client-web/shims/favicon.ts': `${STUBS}/favicon.ts`
};

export const packageAliases: Record<string, string> = {
    ...Object.fromEntries(
        Object.entries(serverPackageAliases).filter(([name]) => name !== 'vue-sonner' && name !== 'noty')
    ),
    'vue-sonner': `${STUBS}/toast.ts`,
    noty: `${STUBS}/noty.ts`
};

export { resolveExtensions, resolveIndexFiles };
