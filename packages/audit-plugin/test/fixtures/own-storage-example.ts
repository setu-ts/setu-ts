import { AuditPlugin } from '@setu-ts/audit-plugin';
import type {
  AuditQuery,
  IAuditStorage,
  IOutboxWriteScope,
  StoredAuditEntry,
} from '@setu-ts/audit-plugin';
import { CAPABILITIES } from '@setu-ts/common';
import type { FilterExpression, IServiceRegistry } from '@setu-ts/common';
import type { IDatabaseService } from '@setu-ts/database-plugin';

/** Stores the audit trail in the application's auditEvents entity. @since 0.15.0 */
export function createAuditStorage(services: IServiceRegistry): IAuditStorage {
  const db = services.get<IDatabaseService>(CAPABILITIES.DATABASE);
  const entity = 'auditEvents';
  const repo = db.getRepository<StoredAuditEntry>(entity);
  return {
    async append(entry: StoredAuditEntry): Promise<void> {
      await repo.create(entry);
    },
    async appendIn(scope: IOutboxWriteScope, entry: StoredAuditEntry): Promise<void> {
      await scope.getRepository(entity).create({ ...entry });
    },
    async query(criteria: AuditQuery = {}): Promise<StoredAuditEntry[]> {
      const { from, to, limit, ...where } = criteria;
      const bounds: FilterExpression[] = [];
      if (from !== undefined) {
        bounds.push({ type: 'comparison', field: 'timestamp', operator: 'gte', value: from });
      }
      if (to !== undefined) {
        bounds.push({ type: 'comparison', field: 'timestamp', operator: 'lte', value: to });
      }
      const rows = await repo.findAll({
        where: Object.fromEntries(Object.entries(where).filter(([, value]) => value !== undefined)),
        ...(bounds.length === 0 ? {} : { filter: { type: 'and', filters: bounds } }),
        orderBy: { timestamp: 'desc' },
        ...(limit === undefined ? {} : { limit }),
      });
      return rows.reverse().map(asWritten);
    },
    isReady: () => true,
    isHealthy: () => db.isHealthy(),
    close: () => Promise.resolve(),
  };
}

/** SQL returns an unset column as null and a bigint as text: undo both, or signatures fail. */
function asWritten(row: StoredAuditEntry): StoredAuditEntry {
  const set = Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
  return { ...(set as unknown as StoredAuditEntry), timestamp: Number(row.timestamp) };
}

/** Uses the application's store. @since 0.15.0 */
export const audit: ReturnType<typeof AuditPlugin> = AuditPlugin({ storage: createAuditStorage });
