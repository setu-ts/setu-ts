import type { IAuditDbClient } from '@setu-ts/audit-plugin';
import type { IDatabaseService } from '@setu-ts/database-plugin';

/**
 * Builds the audit plugin's `IAuditDbClient` over the application's own
 * database capability, resolved through `resolveDatabase` at call time — the
 * audit rows are written after the app has started, and they join the same
 * memory database the notes live in.
 *
 * @param resolveDatabase - Resolves the database service; called per write or read
 * @returns A client the audit storage writes and reads through
 */
export function createAuditDbClient(resolveDatabase: () => IDatabaseService): IAuditDbClient {
  return {
    insert: async (entity, row) => {
      await resolveDatabase().getRepository<Record<string, unknown>>(entity).create(row);
    },
    select: async (entity, criteria) => {
      const rows = await resolveDatabase().getRepository<Record<string, unknown>>(entity).findAll();
      if (criteria === undefined) return rows;
      return rows.filter((row) =>
        Object.entries(criteria).every(([key, value]) => row[key] === value),
      );
    },
  };
}
