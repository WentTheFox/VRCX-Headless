/**
 * The `src/services/config.js` replacement for the Electron build: upstream's
 * `configRepository` in local mode, the server-backed one (`./config.ts`) in
 * headless mode. See `./database-dispatch.ts`.
 */
import upstreamConfigRepository, { ConfigRepository, transformKey } from '../../vrcx-patched/src/services/config.js';
import serverConfigRepository, { ClientConfigRepository } from './config.ts';
import { isLocalDesktopMode } from './mode.ts';

const configRepository = isLocalDesktopMode() ? upstreamConfigRepository : serverConfigRepository;

export default configRepository;
export { ClientConfigRepository, ConfigRepository, transformKey };
