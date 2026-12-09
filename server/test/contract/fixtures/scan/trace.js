// Values for traceValue: each `sql` is what the test traces.
import { dbVars } from '../database';
import { tableName } from './elsewhere.js';

export const trace = {
    literal() {
        const sql = 'SELECT 1';
        return sql;
    },

    prefix() {
        const sql = `SELECT * FROM ${dbVars.userPrefix}_gamelog_location`;
        return sql;
    },

    // A parameter passed through two locals into SQL text.
    throughTwoLocals(search) {
        const term = search;
        let clause = `name = '${term}'`;
        const sql = `SELECT * FROM t WHERE ${clause}`;
        return sql;
    },

    // The bound IN list: only the parameters' names reach SQL text.
    inList(userIds) {
        const args = {};
        var placeholders = userIds
            .map((userId, i) => {
                args[`@id${i}`] = userId;
                return `@id${i}`;
            })
            .join(', ');
        const sql = `SELECT * FROM t WHERE user_id IN (${placeholders})`;
        return { sql, args };
    },

    // Chunked values, a counter in each parameter's name.
    chunks(userId, sessions) {
        const chunkSize = 250;
        const statements = [];
        for (let chunkStart = 0; chunkStart < sessions.length; chunkStart += chunkSize) {
            const chunk = sessions.slice(chunkStart, chunkStart + chunkSize);
            const args = {};
            const values = chunk.map((session, index) => {
                const suffix = `${chunkStart + index}`;
                args[`@userId_${suffix}`] = userId;
                args[`@start_${suffix}`] = session.start;
                return `(@userId_${suffix}, @start_${suffix})`;
            });
            statements.push(`INSERT INTO t VALUES ${values.join(', ')}`);
        }
        const sql = statements.join(';');
        return sql;
    },

    // A parameter's name built from an argument is not a constant.
    nameFromArgument(prefix, ids) {
        const sql = ids.map((id, i) => `@${prefix}_${i}`).join(', ');
        return sql;
    },

    elementOfArgument(rows) {
        const parts = [];
        for (const row of rows) {
            parts.push(`('${row.id}')`);
        }
        const sql = parts.join(', ');
        return sql;
    },

    fromCall() {
        const sql = `SELECT * FROM ${tableName()}`;
        return sql;
    },

    fromImport() {
        const sql = `SELECT * FROM ${tableName}`;
        return sql;
    }
};
