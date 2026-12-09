/**
 * Compares the game-log rows a desktop wrote with the rows the server writes when it replays the same log lines, and
 * says why each difference exists. Used by `gamelog-replay.ts`; pure, so it is tested on its own.
 */

/** Each game-log table and its unique key, as upstream declares them (`src/services/database/index.js`). */
export const GAMELOG_TABLES: Record<string, string[]> = {
    gamelog_location: ['created_at', 'location'],
    gamelog_join_leave: ['created_at', 'type', 'display_name'],
    gamelog_portal_spawn: ['created_at', 'display_name'],
    gamelog_video_play: ['created_at', 'video_url'],
    gamelog_resource_load: ['created_at', 'resource_url'],
    gamelog_event: ['created_at', 'data'],
    gamelog_external: ['created_at', 'message']
};

export type Row = Record<string, unknown>;

/**
 * - `equal`: the same row on both sides.
 * - `fieldDiff`: the same key, other columns differ (`columns` names them).
 * - `missing`: the desktop wrote it, the replay did not.
 * - `extra`: the replay wrote it, the desktop did not, and nothing explains it.
 * - `extraLeftAtClose`: a "left" row the replay wrote when it closed a past session, which the desktop never closed.
 * - `leftAtCloseMoved`: both closed the session, the desktop when it saw the game exit and the replay at the line that
 *   ended the session, so the same player's "left" row has two times.
 * - `apiLocation`: a location row the desktop's API path wrote with no log line behind it, not a replay difference.
 */
export type DifferenceClass =
    | 'equal'
    | 'fieldDiff'
    | 'missing'
    | 'extra'
    | 'extraLeftAtClose'
    | 'leftAtCloseMoved'
    | 'apiLocation';

export const DIFFERENCE_CLASSES: DifferenceClass[] = [
    'equal',
    'fieldDiff',
    'missing',
    'extra',
    'extraLeftAtClose',
    'leftAtCloseMoved',
    'apiLocation'
];

export type Difference = {
    table: string;
    class: DifferenceClass;
    key: string;
    reference?: Row;
    replay?: Row;
    columns?: string[];
};

export type ReplayFacts = {
    /** The times (`created_at`) at which the replay closed a session. */
    closeTimes: Set<string>;
    /** The `location` lines replayed, as `locationKey(dt, location)`. */
    locationLines: Set<string>;
    /** How far from the replay's close a desktop's "left" row for the same player may lie. */
    closeWindowMs: number;
};

export function locationKey(createdAt: unknown, location: unknown): string {
    return JSON.stringify([String(createdAt), String(location ?? '')]);
}

function rowKey(table: string, row: Row): string {
    return JSON.stringify(GAMELOG_TABLES[table].map((column) => String(row[column] ?? '')));
}

function differingColumns(reference: Row, replay: Row): string[] {
    const columns = new Set([...Object.keys(reference), ...Object.keys(replay)]);
    columns.delete('id');
    return [...columns].filter((column) => String(reference[column] ?? '') !== String(replay[column] ?? '')).sort();
}

function isLeft(row: Row): boolean {
    return row.type === 'OnPlayerLeft';
}

/** Rows of one table, both sides limited to the replayed span by the caller. */
export function diffTable(table: string, reference: Row[], replay: Row[], facts: ReplayFacts): Difference[] {
    const differences: Difference[] = [];
    const replayByKey = new Map(replay.map((row) => [rowKey(table, row), row]));
    const referenceOnly: Row[] = [];

    for (const row of reference) {
        const key = rowKey(table, row);
        const other = replayByKey.get(key);
        if (!other) {
            referenceOnly.push(row);
            continue;
        }
        replayByKey.delete(key);
        const columns = differingColumns(row, other);
        differences.push(
            columns.length === 0
                ? { table, class: 'equal', key }
                : { table, class: 'fieldDiff', key, reference: row, replay: other, columns }
        );
    }

    const closeRows = [...replayByKey.values()].filter(
        (row) => table === 'gamelog_join_leave' && isLeft(row) && facts.closeTimes.has(String(row.created_at))
    );

    for (const row of referenceOnly) {
        const key = rowKey(table, row);
        if (table === 'gamelog_location' && !facts.locationLines.has(locationKey(row.created_at, row.location))) {
            differences.push({ table, class: 'apiLocation', key, reference: row });
            continue;
        }
        if (table === 'gamelog_join_leave' && isLeft(row)) {
            const at = Date.parse(String(row.created_at));
            const pair = closeRows.find(
                (other) =>
                    other.display_name === row.display_name &&
                    other.location === row.location &&
                    Math.abs(Date.parse(String(other.created_at)) - at) <= facts.closeWindowMs
            );
            if (pair) {
                closeRows.splice(closeRows.indexOf(pair), 1);
                replayByKey.delete(rowKey(table, pair));
                differences.push({ table, class: 'leftAtCloseMoved', key, reference: row, replay: pair });
                continue;
            }
        }
        differences.push({ table, class: 'missing', key, reference: row });
    }

    for (const [key, row] of replayByKey) {
        differences.push({
            table,
            class: closeRows.includes(row) ? 'extraLeftAtClose' : 'extra',
            key,
            replay: row
        });
    }

    return differences;
}

export type Summary = Record<string, Record<DifferenceClass, number>>;

export function summarise(differences: Difference[]): Summary {
    const summary: Summary = {};
    for (const table of Object.keys(GAMELOG_TABLES)) {
        summary[table] = Object.fromEntries(DIFFERENCE_CLASSES.map((name) => [name, 0])) as Record<
            DifferenceClass,
            number
        >;
    }
    for (const difference of differences) {
        summary[difference.table][difference.class]++;
    }
    return summary;
}

/** Counts only, so the summary can go into a record without a name, id or URL from the owner's play. */
export function summaryMarkdown(summary: Summary, differences: Difference[]): string {
    const lines = [
        `| Table | ${DIFFERENCE_CLASSES.join(' | ')} |`,
        `| --- | ${DIFFERENCE_CLASSES.map(() => '---:').join(' | ')} |`
    ];
    for (const [table, counts] of Object.entries(summary)) {
        lines.push(`| ${table} | ${DIFFERENCE_CLASSES.map((name) => counts[name]).join(' | ')} |`);
    }

    const columnSets = new Map<string, number>();
    for (const difference of differences) {
        if (difference.class !== 'fieldDiff') continue;
        const label = `${difference.table}: ${difference.columns.join(', ')}`;
        columnSets.set(label, (columnSets.get(label) ?? 0) + 1);
    }
    if (columnSets.size > 0) {
        lines.push('', 'Columns that differ in `fieldDiff` rows:', '');
        for (const [label, count] of [...columnSets].sort()) {
            lines.push(`- ${label}: ${count}`);
        }
    }
    return lines.join('\n') + '\n';
}
