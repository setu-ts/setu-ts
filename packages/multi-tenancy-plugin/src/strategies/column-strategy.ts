/**
 * Column-per-tenant isolation strategy.
 *
 * @module
 */
import { checks } from '../option-values.ts';

/**
 * Isolates tenants by stamping a tenant column on every row.
 *
 * The default column name is `'tenant_id'`, configurable at construction.
 *
 * Implements the `'column'` arm of `ITenantIsolationStrategy`.
 */
export class ColumnPerTenant {
  public readonly kind = 'column' as const;

  private readonly columnName: string;

  /**
   * @param columnName - The tenant column; refused unless it is clean text
   * @throws {TypeError} When the column name is not clean text
   */
  constructor(columnName?: string) {
    this.columnName = checks.text('columnName', columnName) ?? 'tenant_id';
  }

  /** Return the column name used to stamp tenant ids on rows. */
  getTenantColumn(): string {
    return this.columnName;
  }
}
