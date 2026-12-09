import { describe, expect, it } from 'vitest';

import { readJUnit, renderReport } from './report.ts';

const XML = `<?xml version="1.0" encoding="UTF-8" ?>
<testsuites>
    <testsuite name="a.integration.test.ts">
        <testcase classname="a.integration.test.ts" name="S13: 2,000 statements" time="1">
        </testcase>
        <testcase classname="a.integration.test.ts" name="S3: a client&apos;s event call" time="1">
        </testcase>
        <testcase classname="a.integration.test.ts" name="S2: offline client" time="0">
            <skipped/>
        </testcase>
        <testcase classname="a.integration.test.ts" name="boot &gt; reaches Serving on" time="1">
            <failure message="boom">stack</failure>
        </testcase>
        <testcase classname="a.integration.test.ts" name="plain" time="1"/>
    </testsuite>
</testsuites>`;

describe('integration report', () => {
    it('reads each test case and tells an expected failure from a pass by its scenario row', () => {
        expect(readJUnit(XML).map((row) => `${row.name} = ${row.state}`)).toEqual([
            'S13: 2,000 statements = passed',
            "S3: a client's event call = expected failure",
            'S2: offline client = skipped',
            'boot > reaches Serving on = failed',
            'plain = passed'
        ]);
    });

    it('renders a table with counts, scenarios in numeric order', () => {
        const report = renderReport(readJUnit(XML));
        expect(report).toContain('2 passed, 1 expected failure, 1 skipped, 1 failed');
        expect(report.indexOf('S3:')).toBeLessThan(report.indexOf('S13:'));
    });
});
