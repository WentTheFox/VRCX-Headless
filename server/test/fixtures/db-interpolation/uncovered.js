// A facade-shaped module for the interpolation scan's own test: getById puts
// its argument into SQL text, the rest are allowed shapes.
import { dbVars } from '../database';

import sqliteService from '../sqlite.js';

const uncovered = {
    async getById(id) {
        await sqliteService.execute(() => {}, `SELECT * FROM ${dbVars.userPrefix}_feed_gps WHERE id = ${id}`);
    },

    async getByName(name) {
        console.log(`looking up ${name}`);
        await sqliteService.execute(() => {}, `SELECT * FROM ${dbVars.userPrefix}_feed_gps WHERE name LIKE @name`, {
            '@name': `%${name}%`
        });
    }
};

export { uncovered };
