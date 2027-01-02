# Headless VRCX server.
#
# Build context is the REPO ROOT, not server/, because the image needs both
# `server/**` and the upstream data layer in `vrcx-patched/src/**`. vrcx-patched/ must be
# prepared first (the submodule, with the fork's patches and overlay applied):
#   git submodule update --init && pnpm run vrcx:apply
#   docker build -f server/Dockerfile -t vrcx-headless-server .
#
# Layout inside the image mirrors a dev checkout — /app/{node_modules,vrcx-patched/src,
# server} — so Node resolves `vrcx-patched/src/**`'s bare imports upward into /app/node_modules
# exactly as it does locally, and server/hooks.mts derives repoRoot from its own
# location without any special casing. /app/build/html-web is the one addition
# to that layout — the built browser client (see the "web client" stage below),
# served by server/src/http-server.ts at `/`.
#
# Dependencies come from server/package.json rather than vrcx-patched/package.json:
# upstream keeps everything in devDependencies, so `pnpm install --prod` there
# installs nothing while a plain `pnpm install` would drag in electron and
# vite. Their versions come from the root pnpm-lock.yaml (server is a
# workspace package). See server/scripts/check-deps.ts for the drift guard
# that keeps the two manifests' ranges in step.

# ---- dependencies -----------------------------------------------------------
FROM node:24-alpine AS deps

RUN corepack enable && corepack prepare pnpm@11.22.0 --activate

WORKDIR /app
# `server` is a workspace package (pnpm-workspace.yaml), so the root lockfile
# pins its dependencies: this installs exactly the versions CI tested,
# instead of resolving server/package.json afresh on every build. pnpm also
# installs vue-router's optional build-tool peers, which the lockfile records
# because the vrcx package has them. Not stripped: the image then holds what
# the tests ran against. vrcx-patched/package.json is copied only so the workspace
# matches the lockfile; its dependencies are not installed here.
#
# node-linker=hoisted gives a plain, npm-style node_modules at /app, which is
# where `vrcx-patched/src/**`'s bare imports resolve to. Nothing may be nested under
# server/node_modules (two versions of one package): the runtime stage copies
# /app/node_modules only, so the check below fails the build instead.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY server/package.json ./server/package.json
COPY vrcx-patched/package.json ./vrcx-patched/package.json
RUN pnpm install --prod --frozen-lockfile --filter ./server --config.node-linker=hoisted \
    && test ! -e server/node_modules

# ---- web client ---------------------------------------------------------------
#
# Builds client-web/** (the browser client from phase 4) so `serve` has an
# actual UI to serve at `/` — without this, the server is API-only and every
# non-/api/* request 404s (found live: the container never bundled a built
# frontend at all). Discarded after the build; only its `build/html-web`
# output is copied into the runtime stage below, so none of this stage's
# devDependencies (vite, tailwind, vue-tsc, …) end up in the final image.
#
# This installs the vrcx workspace package, not just server/ — the frontend
# build needs vite/tailwind/vue, all upstream devDependencies the server
# itself has no use for (see the file-header comment on why the server has
# its own, much smaller, manifest).
#
# --platform=$BUILDPLATFORM: this stage's output (build/html-web/**) is
# static JS/CSS/HTML, identical regardless of which arch built it, so the
# multi-arch CI build (linux/amd64 + linux/arm64) should build it once on
# the real host arch rather than running it a second time under QEMU
# emulation for no reason — unlike the `deps` stage above, which stays
# unpinned since its output (node_modules) genuinely does end up in a
# specific target image and every dependency in it happens to be pure JS
# already, not because native output there would be safe to cross-copy.
FROM --platform=$BUILDPLATFORM node:24-alpine AS webclient

RUN corepack enable && corepack prepare pnpm@11.22.0 --activate

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY server/package.json ./server/package.json
COPY vrcx-patched/package.json ./vrcx-patched/package.json
# ELECTRON_SKIP_BINARY_DOWNLOAD, not --ignore-scripts: electron's own
# node_modules/electron/install.js checks this env var and exits
# immediately, skipping just its ~100MB platform binary download — more
# targeted than --ignore-scripts, which would also skip every *other*
# package's postinstall in this closure, including ones this stage's own
# build might actually depend on (e.g. a native binary some devDependency
# resolves via its own postinstall rather than an optionalDependency).
# pnpm-workspace.yaml's own allowBuilds list is what lets electron's
# postinstall run at all here in the first place (pnpm blocks it by
# default) — this env var just makes that approved run a no-op.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN pnpm install --frozen-lockfile
# vrcx-patched/src/vite.config.mjs's PLATFORM=web branch still unconditionally imports
# client-desktop/aliases.ts and server/vite-alias-plugin.ts (→
# server/aliases.ts) at module scope, even though neither's content is used
# for this platform — so all four of these need to be present, not just
# client-web/ and vrcx-patched/src/. It also unconditionally reads vrcx-patched/Version (for
# the compile-time VERSION define, real for every platform, not just
# Electron) — found by an actual CI build failing on exactly this ENOENT,
# not predicted.
COPY vrcx-patched/src ./vrcx-patched/src
COPY vrcx-patched/Version ./vrcx-patched/Version
COPY client-web ./client-web
COPY client-desktop ./client-desktop
COPY server ./server
COPY shared ./shared
# ChangelogDialog.vue imports these with `?raw`; .dockerignore re-includes them.
COPY CHANGELOG.md UPSTREAM_CHANGELOG.md ./
# Three onboarding/nav components (src/components/onboarding/*.vue,
# src/components/nav-menu/NavMenu.vue) import the VRCX logo from
# vrcx-patched/images/ via a relative `../../../images/VRCX.png` — also found by an
# actual CI build failing, not predicted.
COPY vrcx-patched/images ./vrcx-patched/images
# build-scripts/generate-third-party-licenses.js (chained by build-web below)
# is PLATFORM-aware as of this fork (see its own top-of-file comment): under
# PLATFORM=web it reads and writes build/html-web (vite's outDir for this
# platform, at the repository root since client-web/ is the Vite root) and
# skips scanning Dotnet/** entirely, since none of that ships to a browser.
COPY vrcx-patched/build-scripts ./vrcx-patched/build-scripts
# build-web, not prod-web: prod-web first checks vrcx-patched/ against the patches,
# which needs git and is the CI step's job before this build.
RUN pnpm run build-web

# ---- runtime ----------------------------------------------------------------
FROM node:24-alpine AS runtime

# CI computes this the same way server/src/globals.ts's buildServerVersion()
# does (VRCX date, dots stripped, as the semver major) and passes it as a
# single --build-arg — see .github/workflows/server-docker.yaml and
# CLAUDE.md's "Server/Docker versioning". The default only applies to a
# manual `docker build` that didn't pass it — `... info` is the actual
# source of truth for a running container's own idea of this.
ARG SERVER_VERSION=0.0.0-unset

LABEL org.opencontainers.image.title="VRCX Headless Server"
LABEL org.opencontainers.image.description="Headless VRCX server: owns VRCX.sqlite3 and the VRChat API connection"
LABEL org.opencontainers.image.source="https://github.com/WentTheFox/VRCX-Headless"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.version="${SERVER_VERSION}"

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY server/package.json ./package.json
COPY server ./server
COPY shared ./shared
# The one client module the server imports: upstream's settings helpers, which
# shared/ cannot import itself (server/src/commit/settings-apply.ts).
COPY client-web/shims/settings-helpers.ts ./client-web/shims/settings-helpers.ts
COPY vrcx-patched/src ./vrcx-patched/src
COPY vrcx-patched/Version ./vrcx-patched/Version
COPY --from=webclient /app/build/html-web ./build/html-web

# The database lives on a volume so it survives image upgrades. VRCX_DATA_DIR
# is resolved by server/src/paths.ts the same way the desktop app resolves its
# app data directory.
ENV VRCX_DATA_DIR=/data
ENV NODE_ENV=production
# Lets Node's global fetch honour HTTPS_PROXY, replacing the proxy handling in
# Dotnet/WebApi.cs without taking an undici dependency.
ENV NODE_USE_ENV_PROXY=1

RUN mkdir -p /data && chown -R node:node /data /app
VOLUME /data
USER node

ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "--import", "./server/register-hooks.mts", "server/src/cli.ts"]
CMD ["info"]
