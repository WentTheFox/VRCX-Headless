/**
 * One SQL statement whose running time is set by a number, for tests and
 * benchmarks that need the database busy for a known time: a recursive count,
 * which reads no table, so it costs the same on any database.
 */
import { DatabaseSync } from 'node:sqlite';

export function longStatementSql(count: number): string {
    return `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${Math.floor(count)}) SELECT COUNT(*) FROM c`;
}

/**
 * The count that makes the statement take about `targetMs` on this machine,
 * measured on an in-memory database.
 */
export function calibrateLongStatement(targetMs: number): number {
    const db = new DatabaseSync(':memory:');
    try {
        let count = 100_000;
        for (;;) {
            const started = performance.now();
            db.prepare(longStatementSql(count)).get();
            const elapsed = performance.now() - started;
            // Measure over at least a fifth of the target, so the scale-up is not dominated by noise.
            if (elapsed >= targetMs / 5) {
                return Math.round((count * targetMs) / elapsed);
            }
            count *= 4;
        }
    } finally {
        db.close();
    }
}
