# Appendix C. Queries that show the problems

Part of the [single-owner sync spec](README.md). These read an existing database and show three of the problems in [01](01-problems.md).

Run them against a **copy** of the database, as AGENTS.md §6.3 describes. Without `--db` or `VRCX_DATABASE` the server CLI opens the live database on the machine it runs on.

```bash
pnpm run server -- query --db=<copy> "<query>"
```

Replace `<prefix>` with the account's table prefix: the user id with `-` and `_` removed (`src/services/database/index.js:63`). `pnpm run server -- tables --db=<copy>` lists the real table names.

## 1. Refresh bursts

Many friends with a location row in the same ten seconds. Real events do not arrive like this; a client catching up after a gap writes them like this ([01](01-problems.md) §3).

```sql
SELECT substr(created_at, 1, 18) AS ten_seconds,
       COUNT(*) AS rows_written,
       COUNT(DISTINCT user_id) AS friends
FROM <prefix>_feed_gps
GROUP BY ten_seconds
HAVING friends >= 8
ORDER BY ten_seconds DESC
LIMIT 20;
```

## 2. Second world-join writer (G4)

Two rows for one location within two minutes: one stamped from the log, one from the API.

```sql
SELECT a.id, a.created_at, b.id, b.created_at, a.location
FROM gamelog_location a
JOIN gamelog_location b
  ON b.location = a.location
 AND b.id <> a.id
 AND b.created_at > a.created_at
 AND (julianday(b.created_at) - julianday(a.created_at)) * 86400 < 120
ORDER BY a.id DESC
LIMIT 50;
```

## 3. Sessions with no players (G1, G2)

A world visit of more than five minutes with no join row inside it.

```sql
SELECT l.id, l.created_at, l.world_name, l.time
FROM gamelog_location l
WHERE l.time > 300000
  AND NOT EXISTS (
        SELECT 1 FROM gamelog_join_leave j
        WHERE j.location = l.location
          AND j.created_at >= l.created_at
          AND (julianday(j.created_at) - julianday(l.created_at)) * 86400000 <= l.time)
ORDER BY l.id DESC
LIMIT 50;
```

A row here is a lead, not proof. A visit to an empty private instance looks the same.
