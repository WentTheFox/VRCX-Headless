# Server test harness

Runs the real `serve` command as a child process against a fake VRChat, for tests that need the whole server: login, the pipeline, RPC and the client stream.

## Starting a server in a test

```ts
import { connect, prepareTemplateDatabase, startFakeVRChat, startServer } from './harness/index.ts';

const fake = await startFakeVRChat(); // node:http + ws on 127.0.0.1, a free port
const template = await prepareTemplateDatabase(fake); // migrate --create, then login to the fake; once per file
const server = await startServer({ template }); // a copy of the template; resolves on "Serving on"

const client = await connect(server); // TOTP login, keeps the session cookie
await client.rpc('config', 'getString', ['lastUserLoggedIn']);
const stream = await client.stream();
fake.pushFrame({ type: 'friend-online', content: { userId: 'usr_…' } });
await stream.waitForFrame((frame) => frame.type === 'friend-online');

await server.stop(); // SIGTERM; on Windows a kill, as a child gets no SIGTERM there
server.scratch.remove();
template.scratch.remove();
await fake.close();
```

- `fake.requests` lists every request the fake received, `fake.unhandled` those no route answered (a 404), and `fake.setRoute('GET /api/1/…', reply)` scripts one. The default routes are what a login and a `serve` boot of an empty account ask for. When upstream adds a login request, it shows up in `unhandled`: add it to `defaultRoutes` in `fake-vrchat.ts`.
- The scripted client always sends `Origin` (the server's) and `Sec-Fetch-Site: same-origin`, as a browser does from a page the server served. A test of a foreign-origin or header-less request builds that request itself.
- `startServer({ preloads: [LOOP_MONITOR] })` adds a test-only preload that reports the server's longest event-loop block per quarter second, and runs `burst <n>` (written to the child's stdin) as n un-awaited inserts through `window.SQLite` in one turn, and `statement <n>` as one statement that runs for as long as a recursive count to n takes (`long-statement.ts` sizes n for a given time); `longestLoopBlock(server.logs())` reads the reports.
- `startServer({ preloads: [MODULE_RECORDER], env: { VRCX_MODULE_RECORD: file } })` (`one-copy.ts`) records every module the server resolves, one JSON line each; `assertOneCopy` and `assertNoSplitCopies` check the record for a second copy of a package. `node server/test/harness/one-copy.ts <file>` runs the same check in the server image.
- `startFakeVRChat({ friends: [fakeFriend(1), …] })` gives the account friends: the current user lists their ids, the friend list answers them by page and state, and each has `users/{id}` and `friendStatus` routes. `fake.addFriend` and `fake.updateFriend` change them later (send the pipeline frame separately), and `fake.dropSockets()` cuts the pipeline as a dropped connection does.
- `restartServer(server)` kills a server and starts `serve` again on its database, port and TOTP secret, so clients keep their address and sessions.
- A headless client's `callFunction('coordinators.gameLog.addGameLogEntry', [entry, location])` feeds it a game-log line as the desktop's LogWatcher does.
- A headless client's page records its RPCs (`rpcCalls()`, with each request id), can hold an RPC method's replies until released (`holdRpc`, `heldRpc`, `releaseRpc`), lose the next reply after the server has answered (`dropRpcReply`), and move its clock on (`advanceClock`).
- `startServer({ preloads: [CALLER_RECORDER] })` (`caller-recorder.mts`) records which caller made each request the server sends to VRChat, the server itself or a client over RPC, as `server/src/rpc-caller.ts` knows it; `readCallerRecord(server.logs())` reads it.
- The scripted client also reaches what the server does not have yet, and throws until it does: `client.sync({ epoch, after })` opens the sync channel and resolves on its `hello`, `client.rpc(…, { requestId })` sends `X-Vrcx-Request`, `client.requestStatus(id, heldForMs)` asks the `request` target, and `client.health()` reads `/api/health`. `rawRequest` sends a request with exactly the headers given, for a refusal.
- `serve` takes about 2 s to boot here against the fake, and up to two minutes on a busy CI runner; `startServer` waits up to 150 s.

## The headless client

`startHeadlessClient(server, { kind: 'web' | 'desktop' })` (`headless-client/`) runs upstream's store graph with a client's shims in its own Node process against the server, as a browser tab or the desktop's renderer would. It loads with `client-aliases.ts` through the same resolve hook as the server, and answers over IPC:

```ts
const client = await startHeadlessClient(server, { kind: 'web' });
await client.waitForState('watchState.isLoggedIn', (value) => value === true);
await client.getState('stores.user.currentUser.id');
await client.callAction('friend', 'someAction', [args]);
await client.setState('stores.auth.loginForm.username', 'name'); // as typing into a form does
await client.getRecords(); // every dialog, toast, greeting and UI action, in order
await client.stop();
```

- The web variant holds the session cookie, and its `fetch` and `WebSocket` send it with `Origin` and `Sec-Fetch-Site: same-origin`, as a page the server served does. A caller cannot change them.
- The desktop variant gets a fake preload (`fake-preload.ts`): `window.vrcxDesktopAgent` in headless mode, carrying RPC and the stream with a bearer token as the main process does, and inert native objects that record their calls.
- Dialogs are declined, and toasts, greetings and UI actions are recorded instead of shown (`stubs/`).

## Scenarios

`server/test/scenarios/` holds S1 to S44 (S28 is a release-candidate checklist in `docs/release.md`, not a test), grouped by what they test: `access-control`, `database`, `sync`, `gate` and `device`. Each file calls `scenario(id, title, body)`; `setup.ts`'s `scenarioServer()` starts the file's fake, template and server when a scenario first asks, so a file whose scenarios are all skipped starts nothing.

`status.ts` gives each scenario the feature it waits for and its state. A scenario whose feature is not built yet is `expected-failure`: its body asserts what the feature must do, and a step that needs the feature (the sync channel, `request.status`, `/api/health`, the device routes) throws until it exists, so the scenario stops fast. It counts as an expected failure only when it stops at one of those because the route or target is absent (`isNotBuiltYet` in `scenario.ts`: a 404, an upgrade cut without an answer, an unknown target); a route that refuses (401, 403, 500), or any other error, fails the test. `status.test.ts` checks every row is registered once, in one file.

The pull request that completes a feature turns its scenarios: it flips their rows in `status.ts` to `passing` and carries the `scenarios:all` label, so the integration workflow runs every scenario. An expected failure whose body passes fails the test, so a feature that makes a scenario pass early is noticed. Scenarios that need a long wait use the feature's own times (close rule 1's 60 s); anything longer belongs in the soak or the benchmarks, not here.

## The scripted device

`createScriptedDevice({ server, lines, batchSize, streamId })` (`scripted-device.ts`) is a desktop device speaking the device channel directly. It signs in with a TOTP code on `POST /api/login` and sends the session as `Authorization: Bearer`, as the desktop does; the device routes refuse a cookie session.

```ts
const device = createScriptedDevice({ server, lines: fixtureLines('output_log_2026-02-14_19-58-02') });
await device.start(); // hello, the lines after the server's cursor (less any already forwarded) as replayed lines, then the `initial` state event
await device.flush(); // batches of at most 500 until the outbox is empty, or the server answers `wait` or `restart`

device.queueState({ gameRunning: false }); // a game-state change, with the device's time
await device.sendBatch({ dropReply: true }); // the server does the work; the reply is lost
await device.resend(); // the same batch again, which the server reads as an overlap

const again = device.restart(); // a restart of the desktop client: same device, stream, outbox, session and newest forwarded line
await again.start(); // replays only lines newer than those already in the outbox

device.queueCrashRelaunch(line); // the synthetic `event` line of a relaunched crashed game
const carried = device.newStream(); // after `restart: true`: a new stream; returns the state events and crash-relaunch lines it carries
await device.start({ carried }); // replayed lines, then the carried events (a state event inside the replay is dropped), then `initial`
```

- Input lines are LogWatcher's own output: `fixtureLines(name)` reads a fixture's `.expected.json` (`tests/fixtures/vrchat-logs/`), and `readLogDump(file)` reads the output of `tests/dotnet/LogDump` for any log directory.
- `queueLines` drops the types only the desktop needs (all but `vrc-quit`) before they take a number, as the reader does; `queueRawLines` queues lines exactly as given, for tests of what the server does with a device-only or malformed line.
- `device.requests` lists every device request with its status and reply. A route that answers anything but a 200 with JSON throws a `DeviceRequestError`: until the server has the device routes, every call does, which is what the device scenarios' expected failures rely on.
- The message types are local (`device-types.ts`) until the protocol's shared schemas exist.

## The fake LogWatcher

`createFakeLogWatcher({ items, notifications })` (`fake-logwatcher.ts`) stands in for the desktop's native `LogWatcher` in the device reader's tests. The test plays VRChat: `write(items)` appends lines to the log and `pass()` runs one pass of the watcher thread. It keeps the native rules the reader depends on: nothing is read before `SetDateTill()`, and lines at or before its time are skipped; `Get()` runs a pass and drains a list, at most 1,000 at a time; lines read after the first pass also go to the queue `GetLogLines()` drains; `Reset()` clears the list at the next pass and reads the log again as a first pass; `GetNotificationLog(since)` is stateless.

## The large database

`generateLargeDatabase({ seed, path, friends = 3000, years = 4 })` (`large-db.ts`) runs `migrate --create` for the fake VRChat's account into a new file, then fills the friend list, the friend log, the friend feed, notifications, moderations, avatar history, the avatar and world caches and the game log with a seeded generator: about 1.5 million rows and 470 MB at full size, made in 26 s on an i9-14900K (time on a CI runner not yet measured). The same seed always gives the same bytes. The rows are written with `node:sqlite` directly, not through the server.

```sh
node server/test/harness/large-db.ts --out=<path> [--seed=1] [--friends=3000] [--years=4]
```

A scenario or benchmark gets it with `largeDatabase()`, which returns the file in `VRCX_LARGE_DATABASE` or generates one, and starts a server on a copy with `prepareTemplateDatabase(fake, { database })`; S13 checks the server has it open. The integration workflow caches the file between runs (keyed on the generator, the seed and upstream's schema) and passes its path to the large-database scenarios in `VRCX_LARGE_DATABASE`.

## Benchmarks

`server/test/benchmarks/*.bench.ts` measure what the database path costs the server's event loop: the longest single block of each heavy operation against the large database (`event-loop-blocks`), and how long pipeline frames wait while one statement runs for about 2 s (`frame-delay`). They are not tests and fail on nothing; the `Benchmarks` workflow runs each three times, weekly or on demand, and uploads the JSON. Locally:

```sh
node --import ./server/register-hooks.mts server/test/benchmarks/event-loop-blocks.bench.ts [--db=<large database>] --out=blocks.json
node --import ./server/register-hooks.mts server/test/benchmarks/frame-delay.bench.ts --out=frames.json
```

On Windows the event-loop monitor measures against the system timer's tick, about 15.6 ms, so any figure, small or large, can read up to that much high, and nothing below it is seen. Figures taken on a developer's Windows machine are therefore indicative only. The baseline to compare against is the `Benchmarks` workflow's run on its Linux runner (`workflow_dispatch`, which needs Actions enabled on the repository).

What `event-loop-blocks` measures as "one table page read" is still an open question for the owner. Until it is answered, it is read as the row counts of every table that the settings page's table sizes show (`get*TableSize`).

## The guards

On a developer machine the server's defaults are the live `VRCX.sqlite3` and the internet. The launcher:

- gives each server its own temporary directory and refuses to start unless `VRCX_DATABASE` and `VRCX_DATA_DIR` both resolve inside it, symlinks followed (`assertScratch`);
- drops every inherited `VRCX_*`, `VRCHAT_*`, proxy and GitHub token variable from the child's environment;
- sets `VRCX_WEB_BUNDLE_UPDATE=0`, so `serve` does not check GitHub at boot;
- sets `NODE_USE_ENV_PROXY=1` with the fake as the proxy for every host but loopback. The fake refuses those requests and lists them in `fake.offLoopback`, so nothing leaves the machine. Upstream's VRChat status check (`status.vrchat.com`) is refused there at every boot.
