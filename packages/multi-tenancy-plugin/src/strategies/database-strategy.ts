/**
 * Database-per-tenant isolation strategy.
 *
 * @module
 */
import { checks } from '../option-values.ts';

/**
 * Isolates tenants by assigning each a separate database.
 *
 * The default database prefix is `'tenant_'`, configurable at construction.
 *
 * Implements the `'database'` arm of `ITenantIsolationStrategy`.
 */
export class DatabasePerTenant {
  public readonly kind = 'database' as const;

  private readonly prefix: string;

  /**
   * @param prefix - The database-name prefix; empty or clean text
   * @throws {TypeError} When the prefix is not clean text
   */
  constructor(prefix?: string) {
    // The empty prefix is allowed, as it is for a schema: the id is the name.
    this.prefix = prefix === '' ? '' : (checks.text('prefix', prefix) ?? 'tenant_');
  }

  /** Derive the database name for a tenant id. */
  resolveDatabase(tenantId: string): string {
    return `${this.prefix}${tenantId}`;
  }
}
