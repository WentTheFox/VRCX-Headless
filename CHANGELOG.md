# Changelog

Fork-only changes, newest first. Upstream VRCX changes are not listed here.

## v20261114.14.0 (2026-12-07)

The server container must be redeployed for this release.

### Requires a server redeploy

- Sync upstream master (21 upstream commits)
- Replace the dead VRCX Updater section with the fork changelog (0f84512)
- Copy CHANGELOG.md into the image's web build stage (708d346)
- Declare @dnd-kit/dom, which upstream imports but does not list (a9a211e)

## v20261114.14.0 (2026-12-06)

The server container must be redeployed for this release.

### Requires a server redeploy

- Sync upstream master (21 upstream commits)
- Replace the dead VRCX Updater section with the fork changelog (0f84512)
- Copy CHANGELOG.md into the image's web build stage (708d346)
- Declare @dnd-kit/dom, which upstream imports but does not list (a9a211e)

## v20261114.13.0 (2026-12-06)

The server container must be redeployed for this release.

### Requires a server redeploy

- Only filter the TTS voice list on Linux hosts ([#22](https://github.com/WentTheFox/VRCX-Headless/pull/22)) by [@GNimrodG](https://github.com/GNimrodG)
- Keep the seen_avatars backfill off the event loop ([#23](https://github.com/WentTheFox/VRCX-Headless/pull/23)) by [@matty](https://github.com/matty)
- Answer the feed duplicate check from memory, not a table scan ([#24](https://github.com/WentTheFox/VRCX-Headless/pull/24)) by [@matty](https://github.com/matty)
- Write the user and entity caches in batches off the event loop ([#25](https://github.com/WentTheFox/VRCX-Headless/pull/25)) by [@matty](https://github.com/matty)
- Time-slice window.SQLite so upstream loops cannot hold the event loop ([#26](https://github.com/WentTheFox/VRCX-Headless/pull/26)) by [@matty](https://github.com/matty)
- Clamp the zoom field to the level that is actually applied (9361ecf)
- Compare feed-dedup values the way SQLite's IS did, and document the restart gap (81594f3)
- Flush the SQLite time-slicer's queue on shutdown (dad629b)

### Client-only changes

- Make the status bar zoom work on the Electron client ([#21](https://github.com/WentTheFox/VRCX-Headless/pull/21)) by [@GNimrodG](https://github.com/GNimrodG)

