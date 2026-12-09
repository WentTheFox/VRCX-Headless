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
- `serve` takes about 2 s to boot here against the fake, and up to two minutes on a busy CI runner; `startServer` waits up to 150 s.

## The guards

On a developer machine the server's defaults are the live `VRCX.sqlite3` and the internet. The launcher:

- gives each server its own temporary directory and refuses to start unless `VRCX_DATABASE` and `VRCX_DATA_DIR` both resolve inside it, symlinks followed (`assertScratch`);
- drops every inherited `VRCX_*`, `VRCHAT_*`, proxy and GitHub token variable from the child's environment;
- sets `VRCX_WEB_BUNDLE_UPDATE=0`, so `serve` does not check GitHub at boot;
- sets `NODE_USE_ENV_PROXY=1` with the fake as the proxy for every host but loopback. The fake refuses those requests and lists them in `fake.offLoopback`, so nothing leaves the machine. Upstream's VRChat status check (`status.vrchat.com`) is refused there at every boot.

The fake's API is addressed as `localhost`, not `127.0.0.1`: the server's cookie jar does not restore a cookie saved for an IP address, so the session would not survive a restart.
