/**
 * Entry shim: `node --import ./server/register-hooks.mts <script>`
 *
 * Registers the resolve hook (see ./hooks.mts) and installs the browser globals
 * that `src/**` is compiled against by Vite. Both must happen before any module
 * under `src/` is imported, which is why this is an `--import` preload rather
 * than a normal import inside the app.
 */
import { register } from 'node:module';

import { installGlobals } from './src/globals.ts';

installGlobals();
register('./hooks.mts', import.meta.url, {
    data: { aliasModule: new URL('./aliases.ts', import.meta.url).href }
});
