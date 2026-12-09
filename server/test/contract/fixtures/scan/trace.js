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

    // On a Map, forEach's second argument is the key, not an index.
    forEachKey(byId) {
        const parts = [];
        byId.forEach((value, key) => {
            parts.push(`'${key}'`);
        });
        const sql = parts.join(', ');
        return sql;
    },

    // The inner `clause` shadows the outer one declared first.
    shadowed(search) {
        const clause = 'name = 1';
        if (search) {
            const clause = `name = '${search}'`;
            const sql = `SELECT * FROM t WHERE ${clause}`;
            return sql;
        }
        return clause;
    },

    elementWrite(search) {
        const parts = ['name = 1'];
        parts[0] = search;
        const sql = parts.join(' AND ');
        return sql;
    },

    spliced(search) {
        const parts = ['name = 1'];
        parts.splice(0, 1, search);
        const sql = parts.join(' AND ');
        return sql;
    },

    // `.length` of an argument, which may be `{ length: 'text' }`.
    lengthOfArgument(input) {
        const sql = input.length;
        return sql;
    },

    lengthOfLiteral() {
        const parts = ['a', 'b'];
        const sql = `LIMIT ${parts.length}`;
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
