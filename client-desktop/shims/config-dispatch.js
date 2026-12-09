/**
 * The `src/services/config.js` replacement for the Electron build: upstream's
 * `configRepository` in local mode, the server-backed one (`./config.js`) in
 * headless mode. See `./database-dispatch.js`.
 */
import upstreamConfigRepository, { ConfigRepository, transformKey } from '../../vrcx/src/services/config.js';
import serverConfigRepository, { ClientConfigRepository } from './config.js';
import { isLocalDesktopMode } from './mode.js';

const configRepository = isLocalDesktopMode() ? upstreamConfigRepository : serverConfigRepository;

export default configRepository;
export { ClientConfigRepository, ConfigRepository, transformKey };
