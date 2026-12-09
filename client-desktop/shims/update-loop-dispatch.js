/**
 * The `src/stores/updateLoop.js` replacement for the Electron build:
 * upstream's store in local mode (this machine polls VRChat itself), the
 * local-checks-only one (`./update-loop.js`) in headless mode, where the
 * server runs the daemon. See `./database-dispatch.js`.
 */
import { useUpdateLoopStore as useUpstreamUpdateLoopStore } from '../../vrcx/src/stores/updateLoop.js';
import { useUpdateLoopStore as useServerUpdateLoopStore } from './update-loop.js';
import { isLocalDesktopMode } from './mode.js';

export const useUpdateLoopStore = isLocalDesktopMode() ? useUpstreamUpdateLoopStore : useServerUpdateLoopStore;
