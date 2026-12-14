/**
 * The real writer worker, made to die on a statement whose SQL is `CRASH`,
 * as a worker that fails unexpectedly would.
 */
import { parentPort } from 'node:worker_threads';

// Registered before the real worker's listener, so it runs first.
parentPort.on('message', (request: { sql?: string }) => {
    if (request.sql === 'CRASH') {
        process.exit(3);
    }
});

await import('../../src/db/writer-worker.ts');
