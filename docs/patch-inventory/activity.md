# Patch inventory: Activity tab

> Part of the §5 patch inventory; index and rules: [`../patch-inventory.md`](../patch-inventory.md).

**Covers:** The Activity tab's session building, caches and heatmap/overlap counting: `src/stores/activity.js`, `src/shared/utils/activityEngine.js`, `src/workers/activity*`. The server's `now()` override for open sessions is a split seam (`split-seams.md`).

**Add an entry here when:** an edit changes how Activity sessions are built, cached or counted.

Newest rows go at the bottom. Keep the four columns; the Anchor must let someone re-find the edit after upstream reformats the file.

- `src/stores/activity.js`: Upstream bug fix (worth upstreaming): `ensureSnapshot()` does a full rebuild when the stored source cursor is empty, without shrinking a wider cached range. A first build with no Online/Offline rows stored an empty cursor that the incremental path never recovers from, so that friend's Activity tab stayed empty forever. Tests in `activity.fork.test.js`
  - the `if (forceRefresh ...)` line in `ensureSnapshot()`
- `src/shared/utils/activityEngine.js` (+ `activityEngine.test.js`): Sessions are no longer cut at 8 h when counted (heatmap and overlap undercounted long sessions); the 8 h cap now applies only where a session's length is guessed (no `Offline` seen, or a game-log row without a duration), so a missed event can't become days online. Constants and two expressions, signatures unchanged. Bump `ACTIVITY_SESSION_RULES` in `server/src/activity-cache.js` with any change here that alters counts, so stored sessions rebuild
  - `DEFAULT_MAX_SESSION_MS`/`INFERRED_SESSION_MAX_MS` below `ONLINE_SESSION_MERGE_GAP_MS`; the `Online` branch of `buildSessionsFromEvents`; the `if (i < rows.length - 1)` branch of `buildSessionsFromGamelog`
