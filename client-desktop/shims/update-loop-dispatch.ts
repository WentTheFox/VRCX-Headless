/**
 * The `src/stores/updateLoop.js` replacement for the Electron build:
 * upstream's store in local mode (this machine polls VRChat itself), the
 * local-checks-only one (`./update-loop.ts`) in headless mode, where the
 * server runs the daemon. See `./database-dispatch.ts`.
 */
import { useUpdateLoopStore as useUpstreamUpdateLoopStore } from '../../vrcx-patched/src/stores/updateLoop.js';
import { useUpdateLoopStore as useServerUpdateLoopStore } from './update-loop.ts';
import { isLocalDesktopMode } from './mode.ts';

export const useUpdateLoopStore = isLocalDesktopMode() ? useUpstreamUpdateLoopStore : useServerUpdateLoopStore;
