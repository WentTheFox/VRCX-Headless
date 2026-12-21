/**
 * The `src/shared/utils/tempAutoAccept.js` replacement for the Electron
 * build: the fork's module in local mode (this app answers invite requests,
 * with the list its main process keeps), the server's list
 * (`./temp-auto-accept.ts`) in headless mode, where only the server answers
 * them. See `./database-dispatch.ts`.
 */
import * as local from '../../vrcx-patched/src/shared/utils/tempAutoAccept.js';
import { serverTempAutoAccept } from './temp-auto-accept.ts';
import { isLocalDesktopMode } from './mode.ts';

const chosen = isLocalDesktopMode() ? local : serverTempAutoAccept;

export const tempAutoAcceptEnabled = chosen.tempAutoAcceptEnabled;
export const tempAutoAcceptUserIds = chosen.tempAutoAcceptUserIds;
export const isTempAutoAcceptSender = chosen.isTempAutoAcceptSender;
export const setTempAutoAcceptEnabled = chosen.setTempAutoAcceptEnabled;
export const setTempAutoAcceptUserIds = chosen.setTempAutoAcceptUserIds;
export const restoreTempAutoAccept = chosen.restoreTempAutoAccept;
