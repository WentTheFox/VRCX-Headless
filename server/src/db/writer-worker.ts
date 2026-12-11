/**
 * The writer worker's entry: the thread that owns the long-running server's
 * read-write connection, so no statement holds the main thread's event loop.
 * Started by `writer-client.ts`; what it does with each request is in
 * `writer.ts`, the messages are in `worker-protocol.ts`.
 *
 * Started with no loader hooks, so it imports only fork modules that need none,
 * and nothing from upstream.
 */
import { parentPort, workerData } from 'node:worker_threads';

import { errorFields, openWriter, type Writer } from './writer.ts';
import type { WriterReady, WriterRequest, WriterWorkerData } from './worker-protocol.ts';

let writer: Writer;
try {
    writer = openWriter(workerData as WriterWorkerData);
} catch (err) {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window: the second argument is a transfer list
    parentPort.postMessage({ kind: 'open-failed', ...errorFields(err) } satisfies WriterReady);
    process.exit(1);
}

// One request at a time, in the order they arrive: the main thread decides the order.
parentPort.on('message', (request: WriterRequest) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window: the second argument is a transfer list
    parentPort.postMessage(writer.handle(request));
});

// oxlint-disable-next-line unicorn/require-post-message-target-origin -- worker_threads, not window: the second argument is a transfer list
parentPort.postMessage({ kind: 'ready' } satisfies WriterReady);
