/**
 * Test-only preload for `serve` (`--import`): records which caller made each
 * request the server sends to VRChat, the server's own store graph or a
 * client over `/api/rpc`, as `server/src/rpc-caller.ts` knows it. Each request
 * is written to stderr as one line,
 * `caller-record {"caller":"server","method":"POST","url":"…"}`, and
 * `readCallerRecord` reads them back.
 *
 * It wraps `WebApi.Execute` when the server installs `globalThis.WebApi`, so
 * every request through the shim is seen, whoever asked for it.
 */
import { currentCaller } from '../../src/rpc-caller.ts';

let installed: any;

Object.defineProperty(globalThis, 'WebApi', {
    configurable: true,
    enumerable: true,
    get: () => installed,
    set(value: any) {
        installed = value;
        if (!value || typeof value.Execute !== 'function' || value.__callerRecorded) {
            return;
        }
        const execute = value.Execute.bind(value);
        value.Execute = (options: { url?: string; method?: string }) => {
            const entry = {
                caller: currentCaller(),
                method: (options?.method ?? 'GET').toUpperCase(),
                url: options?.url
            };
            process.stderr.write(`caller-record ${JSON.stringify(entry)}\n`);
            return execute(options);
        };
        value.__callerRecorded = true;
    }
});
