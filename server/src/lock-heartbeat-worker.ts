/**
 * The write lock's heartbeat, on a thread of its own (started by
 * `startHeartbeat` in `lock.ts`). The main thread's event loop can be held for
 * longer than the lock's stale age by synchronous work (`VACUUM`, the startup
 * backup's `VACUUM INTO`, a migration), and a timer there would then let
 * another container take a lock whose holder is alive.
 */
import { parentPort, workerData } from 'node:worker_threads';

import { runLockHeartbeat } from './lock.ts';

// A worker thread's port, not a window: there is no origin to name.
// oxlint-disable-next-line unicorn/require-post-message-target-origin
runLockHeartbeat(workerData, () => parentPort?.postMessage('lost'));
