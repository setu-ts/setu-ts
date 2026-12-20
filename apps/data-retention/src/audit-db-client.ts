import type { IAuditDbClient } from '@setu-ts/audit-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';

/**
 * The audit plugin's database client, over this application's own database.
 *
 * `AuditPlugin({ storage: 'database' })` takes its client when the
 * application is composed, before the database capability exists, so the
 * database is passed as a function and read on each call. An entry logged
 * with `{ scope }` does not use this client: it is written through the
 * caller's transaction (`scope.getRepository(table).create(row)`) and
 * commits or rolls back with it. Entries logged without a scope (the purge's
 * run entry) go through `insert` here.
 *
 * @param database - Returns the database capability once the application has started
 * @returns A client whose rows live in the database's `table` entity
 */
export function databaseAuditClient(database: () => IDatabaseService): IAuditDbClient {
  return {
    async insert(table, row) {
      await database().getRepository<Record<string, unknown>>(table).create(row);
    },
    async select(table, criteria) {
      return await database()
        .getRepository<Record<string, unknown>>(table)
        .findAll(criteria === undefined ? undefined : { where: criteria });
    },
  };
}
