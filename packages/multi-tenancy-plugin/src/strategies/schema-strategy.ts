/**
 * Schema-per-tenant isolation strategy.
 *
 * @module
 */
import { checks } from '../option-values.ts';
import { TenantSchemaNameRefusedError } from '../errors.ts';

/**
 * The schema-name grammar: a lowercase letter or
 * underscore first, then lowercase letters, digits and underscores, at most
 * 63 characters. This MIRRORS the database tenant data store's `SCHEMA_NAME`
 * — the store refuses a derived name outside this grammar before it quotes
 * one into `SET LOCAL search_path` (proven in
 * `database-plugin/test/unit/tenant-schema.test.ts`). It is copied because no
 * plugin imports another plugin: the default strategy cannot read the store's
 * constant, so it carries its own copy and refuses a bad derivation HERE,
 * with a named 404 error, instead of letting the store's bare `TypeError`
 * guard serve a masked `500`.
 */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * The shape a schema prefix must have to START a valid name: the grammar's
 * opening, at most 62 characters so a tenant id still has room — a name
 * allows 63 characters in total, and an id contributes at least one. The
 * empty prefix is allowed: the tenant id then starts the name itself.
 */
const PREFIX_SHAPE = /^[a-z_][a-z0-9_]*$/;

/**
 * Isolates tenants by assigning each a separate database schema.
 *
 * The default schema prefix is `'tenant_'`, configurable at construction.
 *
 * A prefix that cannot start a valid schema name is refused at construction
 * with a `TypeError`. A tenant id whose derived name would fail the
 * schema-name grammar is refused per call with
 * {@linkcode TenantSchemaNameRefusedError}, whose `404` status hint answers
 * the caller's unknown tenant instead of the database data store's masked-
 * `500` `TypeError`.
 *
 * Implements the `'schema'` arm of `ITenantIsolationStrategy`.
 */
export class SchemaPerTenant {
  public readonly kind = 'schema' as const;

  private readonly prefix: string;

  /**
   * @param prefix - The schema-name prefix: empty, or a shape that can start
   *   a valid schema name; refused unless it is text
   * @throws {TypeError} When the prefix is not text, or cannot start a valid schema name
   */
  constructor(prefix?: string) {
    // Only an absent option takes the default: `null` reaches the text check.
    // The empty prefix is allowed: the tenant id then starts the name itself.
    const value =
      prefix === undefined
        ? 'tenant_'
        : prefix === ''
          ? ''
          : checks.required.text('prefix', prefix);
    if (value !== '' && (!PREFIX_SHAPE.test(value) || value.length > 62)) {
      throw new TypeError(
        `SchemaPerTenant: the schema prefix '${value}' cannot start a valid schema name; the prefix must be empty or match /^[a-z_][a-z0-9_]*$/ and be at most 62 characters, leaving room for a tenant id to complete a name matching /^[a-z_][a-z0-9_]{0,62}$/.`,
      );
    }
    this.prefix = value;
  }

  /**
   * Derive the schema name for a tenant id.
   *
   * @throws {TenantSchemaNameRefusedError} When the tenant id is empty or
   *   `prefix + tenantId` fails the schema-name grammar; the message names
   *   the grammar, never the id or the derived name
   */
  resolveSchema(tenantId: string): string {
    const name = `${this.prefix}${tenantId}`;
    // An empty id is refused outright: under a non-empty prefix it can still
    // spell a VALID name (`tenant_` + '' = 'tenant_'), yet it identifies no
    // tenant at all — the registry never resolves it, so its "schema" would
    // be a partition no real tenant owns. The grammar check cannot see that;
    // only this guard can.
    if (tenantId === '' || !SCHEMA_NAME.test(name)) {
      throw new TenantSchemaNameRefusedError(SCHEMA_NAME.source);
    }
    return name;
  }
}
