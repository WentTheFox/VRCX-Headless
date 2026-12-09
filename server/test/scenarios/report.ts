/**
 * Summarises the JUnit files of an integration run as a Markdown table: each
 * test with its state (passed, expected failure, skipped, failed). A test
 * named after a scenario takes its expected-failure state from `status.ts`,
 * since an expected failure that stopped at a missing feature passes.
 *
 *     node server/test/scenarios/report.ts scenarios-*.xml >> "$GITHUB_STEP_SUMMARY"
 */
import { readFileSync } from 'node:fs';

import { SCENARIOS } from './status.ts';

export type ReportRow = { file: string; name: string; state: string };

function decodeXml(text: string): string {
    return text
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&quot;', '"')
        .replaceAll('&apos;', "'")
        .replaceAll('&amp;', '&');
}

/** The test cases of one JUnit document. */
export function readJUnit(xml: string): ReportRow[] {
    const rows: ReportRow[] = [];
    const pattern = /<testcase\s+classname="([^"]*)"\s+name="([^"]*)"[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/g;
    for (const [, file, rawName, inner = ''] of xml.matchAll(pattern)) {
        const name = decodeXml(rawName);
        const scenarioId = /^(S\d+):/.exec(name)?.[1];
        const expectedFailure = scenarioId !== undefined && SCENARIOS[scenarioId]?.state === 'expected-failure';
        let state: string;
        if (/<skipped\b/.test(inner)) {
            state = 'skipped';
        } else if (/<(failure|error)\b/.test(inner)) {
            state = 'failed';
        } else {
            state = expectedFailure ? 'expected failure' : 'passed';
        }
        rows.push({ file: decodeXml(file), name, state });
    }
    return rows;
}

export function renderReport(rows: ReportRow[]): string {
    const counts = new Map<string, number>();
    for (const row of rows) {
        counts.set(row.state, (counts.get(row.state) ?? 0) + 1);
    }
    const escape = (text: string) => text.replaceAll('|', '\\|');
    return [
        '## Integration tests',
        '',
        [...counts].map(([state, count]) => `${count} ${state}`).join(', ') || 'No tests reported.',
        '',
        '| Test | File | State |',
        '| --- | --- | --- |',
        ...rows
            .toSorted((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }))
            .map((row) => `| ${escape(row.name)} | ${escape(row.file)} | ${row.state} |`),
        ''
    ].join('\n');
}

if (import.meta.main) {
    const files = process.argv.slice(2);
    const rows = files.flatMap((file) => readJUnit(readFileSync(file, 'utf8')));
    process.stdout.write(renderReport(rows));
}
