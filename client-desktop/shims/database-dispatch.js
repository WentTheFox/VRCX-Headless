/**
 * The `src/services/database/index.js` replacement for the Electron build:
 * upstream's module in local mode, the server-backed one (`./database.js`)
 * in headless mode. The choice is made once, at load, because the mode is
 * fixed for the session (`./mode.js`); both are `database`/`dbVars`
 * objects, so the call sites cannot tell which they got.
 *
 * `server/vite-alias-plugin.js` lets this file import the module it replaces.
 */
import { database as upstreamDatabase, dbVars as upstreamDbVars } from '../../vrcx/src/services/database/index.js';
import { database as serverDatabase, dbVars as serverDbVars } from './database.js';
import { isLocalDesktopMode } from './mode.js';

const local = isLocalDesktopMode();

export const database = local ? upstreamDatabase : serverDatabase;
export const dbVars = local ? upstreamDbVars : serverDbVars;
