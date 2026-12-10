// A facade-shaped module for the interpolation scan's own test: each method
// binds `%${search}%` through a const; only the first keeps search out of SQL.
import { dbVars } from '../database';

import sqliteService from '../sqlite.js';

const boundSearch = {
    async searchBound(search) {
        const searchLike = `%${search}%`;
        await sqliteService.execute(
            () => {},
            `SELECT * FROM ${dbVars.userPrefix}_feed_gps WHERE name LIKE @searchLike`,
            {
                '@searchLike': searchLike
            }
        );
    },

    async searchAlsoUnbound(search) {
        const searchLike = `%${search}%`;
        await sqliteService.execute(
            () => {},
            `SELECT * FROM ${dbVars.userPrefix}_feed_gps WHERE name LIKE @searchLike OR world_name = '${search}'`,
            { '@searchLike': searchLike }
        );
    },

    async searchConstInSql(search) {
        const searchLike = `%${search}%`;
        await sqliteService.execute(
            () => {},
            `SELECT * FROM ${dbVars.userPrefix}_feed_gps WHERE name LIKE '${searchLike}'`,
            {
                '@searchLike': searchLike
            }
        );
    }
};

export { boundSearch };
