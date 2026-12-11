/**
 * SchemaPerTenant strategy tests (M148 plan §3.13 D31): the strategy derives
 * names by plain concatenation, but a derivation that fails the schema-name
 * grammar `^[a-z_][a-z0-9_]{0,62}$` — the grammar the database tenant data
 * store enforces before it quotes a name into `SET LOCAL search_path`
 * (proven in `database-plugin/test/unit/tenant-schema.test.ts`) — is refused
 * HERE with a named `TenantSchemaNameRefusedError` carrying the registry's
 * unknown-tenant 404, instead of reaching the store's bare `TypeError`, which
 * the error handler serves as a masked 500. A prefix that cannot start a
 * valid name is refused at construction.
 */
import { describe, expect, it } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import { SchemaPerTenant } from '../../src/strategies/schema-strategy.ts';
import { TenantSchemaNameRefusedError } from '../../src/errors.ts';
import { MemoryTenantDataStore } from '../../src/stores/memory-tenant-store.ts';

/** Runs `fn`, returning what it threw — `undefined` when nothing was thrown. */
function captureThrow(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error: unknown) {
    return error;
  }
  return undefined;
}

describe('schema strategy', () => {
  it('SchemaPerTenant — kind is schema', () => {
    const s = new SchemaPerTenant();
    expect(s.kind).toEqual('schema');
  });

  it('SchemaPerTenant — default prefix', () => {
    const s = new SchemaPerTenant();
    expect(s.resolveSchema('acme')).toEqual('tenant_acme');
  });

  it('SchemaPerTenant — custom prefix', () => {
    const s = new SchemaPerTenant('db_');
    expect(s.resolveSchema('acme')).toEqual('db_acme');
  });

  it('SchemaPerTenant — an empty prefix is allowed and the tenant id is the name', () => {
    const s = new SchemaPerTenant('');
    expect(s.resolveSchema('acme')).toEqual('acme');
  });

  it('the memory tenant store isolates two tenants under the schema strategy', async () => {
    const store = new MemoryTenantDataStore();
    store.useIsolation(new SchemaPerTenant());
    await store.create('acme_corp', 'Note', { id: '1', body: 'A' });
    await store.create('other_corp', 'Note', { id: '2', body: 'B' });
    // Each tenant reads back only its own row: the partition is the resolved
    // name, `tenant_acme_corp` and `tenant_other_corp`.
    expect(await store.findAll('acme_corp', 'Note')).toEqual([{ id: '1', body: 'A' }]);
    expect(await store.findById('acme_corp', 'Note', '1')).toMatchObject({ body: 'A' });
    expect(await store.findById('other_corp', 'Note', '2')).toMatchObject({ body: 'B' });
    expect(await store.findById('acme_corp', 'Note', '2')).toBeNull();
    expect(await store.findById('other_corp', 'Note', '1')).toBeNull();
  });

  it('the memory tenant store surfaces the refusal for an unusable id', () => {
    const store = new MemoryTenantDataStore();
    store.useIsolation(new SchemaPerTenant());
    // The refusal travels the real path a request takes — the store's
    // partition derivation, which runs synchronously inside `create` — so
    // the named 404, not the store's own `TypeError` guard, is what an
    // application surfaces.
    const error = captureThrow(() => store.create('acme-corp', 'Note', { id: '1' }));
    expect(error).toBeInstanceOf(TenantSchemaNameRefusedError);
  });
});

describe('schema strategy — the schema-name grammar (M148 D31)', () => {
  /**
   * Ids whose derived name fails the grammar. The table IS the contract:
   * every entry must be refused with `TenantSchemaNameRefusedError` — the
   * 404 the registry answers an unknown tenant with (D31) — before any
   * database call.
   */
  const REFUSED: ReadonlyArray<readonly [string, string]> = [
    ['a dash', 'acme-corp'],
    ['an uppercase letter', 'Acme'],
    ['a dot', 'a.b'],
    ['the empty string', ''],
    ['64 characters with the default prefix', 'a'.repeat(57)],
  ];

  /** Ids the grammar allows after the default prefix; each resolves as before. */
  const ACCEPTED: readonly string[] = ['acme', 'acme_corp', 't1', 'a'.repeat(56)];

  it('refuses every id whose derived name fails the grammar', () => {
    const strategy = new SchemaPerTenant();
    for (const [label, id] of REFUSED) {
      const error = captureThrow(() => strategy.resolveSchema(id));
      expect(error, label).toBeInstanceOf(TenantSchemaNameRefusedError);
      // D31 replaced the data store's bare `TypeError` (a masked 500) with a
      // named 404 error; a caller that still branched on `TypeError` must NOT
      // match, so the replacement is asserted, not assumed.
      expect(error, label).not.toBeInstanceOf(TypeError);
    }
  });

  it('names the grammar in the refusal and never the refused id or derived name', () => {
    const strategy = new SchemaPerTenant();
    for (const [label, id] of REFUSED) {
      const error = captureThrow(() => strategy.resolveSchema(id));
      expect(error, label).toBeInstanceOf(TenantSchemaNameRefusedError);
      const message = (error as Error).message;
      expect(message, label).toContain('^[a-z_][a-z0-9_]{0,62}$');
      if (id.length > 0) {
        expect(message, label).not.toContain(id);
        expect(message, label).not.toContain(`tenant_${id}`);
      }
    }
  });

  it('answers a refused id 404, the registry unknown-tenant answer (M148 D31)', () => {
    const strategy = new SchemaPerTenant();
    for (const [label, id] of REFUSED) {
      const error = captureThrow(() => strategy.resolveSchema(id));
      expect(error, label).toBeInstanceOf(TenantSchemaNameRefusedError);
      expect(httpStatusHintOf(error), label).toEqual({
        status: 404,
        title: 'Not Found',
        detail: 'The tenant does not exist.',
      });
    }
  });

  it('resolves every id the grammar allows, unchanged', () => {
    const strategy = new SchemaPerTenant();
    for (const id of ACCEPTED) {
      expect(strategy.resolveSchema(id), id).toEqual(`tenant_${id}`);
    }
  });
});

describe('schema strategy — the prefix cannot start a valid name (M148 D31)', () => {
  it('refuses a prefix that cannot start a valid name at construction', () => {
    const refused: ReadonlyArray<readonly [string, string]> = [
      ['a dash', 'Bad-'],
      ['an uppercase letter', 'Tenant_'],
      ['63 characters, leaving no room for a tenant id', 'a'.repeat(63)],
    ];
    for (const [label, prefix] of refused) {
      const error = captureThrow(() => new SchemaPerTenant(prefix));
      expect(error, label).toBeInstanceOf(TypeError);
      const message = (error as Error).message;
      // The refusal names the rule, not just the fact.
      expect(message, label).toContain('^[a-z_][a-z0-9_]*$');
      expect(message, label).toContain('62');
    }
  });

  it('accepts every prefix that can start a valid name', () => {
    const accepted: ReadonlyArray<readonly [string, string]> = [
      ['the empty prefix', ''],
      ['the default prefix', 'tenant_'],
      ['a leading underscore', '_x'],
      ['the longest usable prefix', 'a'.repeat(62)],
    ];
    for (const [label, prefix] of accepted) {
      expect(
        captureThrow(() => new SchemaPerTenant(prefix)),
        label,
      ).toBeUndefined();
    }
  });

  it('a leading-underscore prefix still separates tenants', () => {
    const strategy = new SchemaPerTenant('_x');
    expect(strategy.resolveSchema('acme')).toEqual('_xacme');
  });
});
