/**
 * The encrypting data source over the memory adapter: what it rewrites, what
 * it refuses (one table iterated over every query shape), the key and tenant
 * rules, and what reaches the store.
 *
 * @module
 */

import { describe, expect, it } from 'vitest';
import type { IDataSource, NormalizedQuery } from '@setu-ts/common';
import { createFieldKeyring } from '@setu-ts/common';

import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { encryptingDataSource } from '../../src/encryption/encrypting-data-source.ts';
import {
  EncryptedFieldQueryError,
  FieldDecryptionError,
  FieldEncryptionConfigError,
} from '../../src/encryption/errors.ts';
import { compileEncryptionPlans, FieldCipher } from '../../src/encryption/field-encryption.ts';
import { createBigtableDataSource } from '../../src/adapters/bigtable/bigtable-data-source.ts';
import {
  CosmosTransaction,
  createCosmosDataSource,
} from '../../src/adapters/cosmos/cosmos-data-source.ts';
import { resolveCosmosTarget } from '../../src/adapters/cosmos/cosmos-mapping.ts';
import { PartitionKeyResolver } from '../../src/adapters/cosmos/cosmos-partition-key.ts';
import { resolveBigtableTarget } from '../../src/adapters/bigtable/bigtable-mapping.ts';
import { BigtableTransaction } from '../../src/adapters/bigtable/bigtable-transaction.ts';
import { InvalidQueryError, UnsupportedRelationModeError } from '../../src/errors.ts';
import { KEY_COLUMNS } from '../../src/encryption/key-columns.ts';
import { createFakeBigtableClient, FakeBigtableStore } from '../fixtures/fake-bigtable-client.ts';
import { createFakeCosmosClient } from '../fixtures/fake-cosmos-client.ts';
import type { DatabaseEncryptionOptions } from '../../src/interfaces/index.ts';

const subtle = globalThis.crypto.subtle;
const cipher = new FieldCipher(
  createFieldKeyring(subtle, {
    current: 'v1',
    keys: { v1: 'k1-secret-0123456789-0123456789-0123' },
    blindIndex: 'blind-secret-0123456789-0123456789-01',
  }),
  { subtle, randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)) },
  'refuse',
);

const OPTIONS: DatabaseEncryptionOptions = {
  entities: {
    docs: {
      tenantColumn: 'tenantId',
      fields: { number: { blindIndex: { column: 'numberIndex' } }, name: true, born: true },
    },
    plain: { fields: { secret: { blindIndex: { column: 'secretIndex' } } } },
  },
};
const plans = compileEncryptionPlans(OPTIONS);

function setup(entity = 'docs'): { raw: IDataSource; enc: IDataSource } {
  const adapter = new MemoryAdapter();
  const raw = adapter.createDataSource(entity);
  return { raw, enc: encryptingDataSource(plans.get(entity)!, raw, cipher) };
}

function q(partial: Partial<NormalizedQuery> = {}): NormalizedQuery {
  return { where: {}, orderBy: {}, limit: -1, offset: 0, select: [], ...partial };
}

async function seeded(): Promise<{ raw: IDataSource; enc: IDataSource }> {
  const s = setup();
  await s.enc.create({ id: '1', tenantId: 't1', number: 'P123', name: 'Ada', born: '1990-01-01' });
  await s.enc.create({ id: '2', tenantId: 't1', number: 'P456', name: 'Bob', born: null });
  await s.enc.create({ id: '3', tenantId: 't2', number: 'P123', name: 'Cy' });
  return s;
}

describe('encryptingDataSource — writes and reads', () => {
  it('should store ciphertext and blind indexes, and read back plaintext without the index', async () => {
    const { raw, enc } = await seeded();
    const stored = (await raw.findById('1'))!;
    expect(stored['number']).toMatch(/^sfe1:v1:/);
    expect(stored['name']).toMatch(/^sfe1:v1:/);
    expect(stored['born']).toMatch(/^sfe1:v1:/);
    expect(stored['numberIndex']).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // No stored value is a plaintext. Exact comparison, not a substring
    // search: the random base64url IV and ciphertext can spell any short word.
    const values = Object.values(stored);
    for (const plaintext of ['P123', 'Ada', '1990-01-01']) {
      expect(values).not.toContain(plaintext);
    }
    expect(await enc.findById('1')).toEqual({
      id: '1',
      tenantId: 't1',
      number: 'P123',
      name: 'Ada',
      born: '1990-01-01',
    });
    expect((await raw.findById('2'))!['born']).toBeNull();
    // Equal values in two tenants index differently.
    expect((await raw.findById('3'))!['numberIndex']).not.toBe(stored['numberIndex']);
  });

  it('should answer equality through the blind index within the tenant', async () => {
    const { enc } = await seeded();
    const where = await enc.findAll(q({ where: { tenantId: 't1', number: 'P123' } }));
    expect(where.map((r) => r['id'])).toEqual(['1']);
    const eq = await enc.findAll(
      q({
        filter: {
          type: 'and',
          filters: [
            { type: 'comparison', field: 'tenantId', operator: 'eq', value: 't1' },
            { type: 'comparison', field: 'number', operator: 'in', value: ['P123', 'P456'] },
          ],
        },
      }),
    );
    expect(eq.map((r) => r['id']).sort()).toEqual(['1', '2']);
    const one = await enc.findAll(
      q({
        where: { tenantId: 't2' },
        filter: { type: 'comparison', field: ['number'], operator: 'eq', value: 'P123' },
      }),
    );
    expect(one.map((r) => r['name'])).toEqual(['Cy']);
    expect(await enc.count({ tenantId: 't1', number: 'P456' })).toBe(1);
    expect(
      await enc.count(
        { tenantId: 't1' },
        { type: 'comparison', field: 'number', operator: 'eq', value: 'P456' },
      ),
    ).toBe(1);
    expect(await enc.count({ tenantId: 't1' })).toBe(2);
  });

  it('should decrypt a projection, fetching and dropping the tenant it needs', async () => {
    const { enc } = await seeded();
    const rows = await enc.findAll(q({ where: { id: '1' }, select: ['name'] }));
    expect(rows).toEqual([{ name: 'Ada' }]);
    const withTenant = await enc.findAll(q({ where: { id: '1' }, select: ['name', 'tenantId'] }));
    expect(withTenant).toEqual([{ name: 'Ada', tenantId: 't1' }]);
  });

  it('should page through decrypted rows and keep the cursor', async () => {
    const { enc } = await seeded();
    const page = await enc.findPage!(
      q({ where: { tenantId: 't1' }, orderBy: { id: 'asc' }, limit: 1 }),
    );
    expect(page.rows).toEqual([expect.objectContaining({ id: '1', name: 'Ada' })]);
    expect(page.nextCursor).not.toBeNull();
    const next = await enc.findPage!(
      q({ where: { tenantId: 't1' }, orderBy: { id: 'asc' }, limit: 1, cursor: page.nextCursor! }),
    );
    expect(next.rows.map((r) => r['name'])).toEqual(['Bob']);
  });

  it('should update under the row tenant, read with a pre-read when the data lacks it', async () => {
    const { raw, enc } = await seeded();
    const updated = await enc.update('1', { name: 'Ada L.' });
    expect(updated['name']).toBe('Ada L.');
    expect((await enc.findById('1'))!['name']).toBe('Ada L.');
    expect((await raw.findById('1'))!['name']).toMatch(/^sfe1:/);
    // The tenant in the data is used as it is.
    expect((await enc.update('2', { tenantId: 't1', number: 'P789' }))['number']).toBe('P789');
    expect(await enc.findAll(q({ where: { tenantId: 't1', number: 'P789' } }))).toHaveLength(1);
    // Setting a field to null clears its index.
    await enc.update('2', { number: null });
    expect((await raw.findById('2'))!['numberIndex']).toBeNull();
    // A write naming only the row's own tenant succeeds and keeps the values readable.
    expect((await enc.update('3', { tenantId: 't2' }))['name']).toBe('Cy');
  });

  it('should rewrite write preconditions and pre-read the tenant when absent', async () => {
    const { enc } = await seeded();
    expect(await enc.updateWhere!('1', { number: 'P000' }, { name: 'X' })).toBeNull();
    expect((await enc.updateWhere!('1', { number: 'P123' }, { name: 'X' }))!['name']).toBe('X');
    expect(
      (await enc.updateWhere!('1', { tenantId: 't1', number: 'P123' }, { born: '2000-01-01' }))![
        'born'
      ],
    ).toBe('2000-01-01');
    expect(await enc.updateWhere!('1', { tenantId: 't1' }, { name: 'Y' })).not.toBeNull();
    expect(await enc.deleteWhere!('2', { number: 'nope' })).toBe(false);
    expect(await enc.deleteWhere!('2', { tenantId: 't1', number: 'P456' })).toBe(true);
    expect(await enc.deleteWhere!('1', { number: 'P123' })).toBe(true);
    expect(await enc.deleteWhere!('3', { tenantId: 't2' })).toBe(true);
    expect(await enc.delete('9')).toBe(false);
  });

  it('should leave an entity without a tenant column unbound to any tenant', async () => {
    const { raw, enc } = setup('plain');
    await enc.create({ id: 'a', secret: 'shh' });
    expect((await raw.findById('a'))!['secret']).toMatch(/^sfe1:/);
    expect(await enc.findAll(q({ where: { secret: 'shh' } }))).toEqual([
      { id: 'a', secret: 'shh' },
    ]);
    expect(await enc.update('a', { secret: 'new' })).toEqual({ id: 'a', secret: 'new' });
  });
});

type Shape = readonly [string, (enc: IDataSource) => Promise<unknown>, string, string];

const refusals: readonly Shape[] = [
  [
    'an order on an encrypted field',
    (e) => e.findAll(q({ orderBy: { name: 'asc' } })),
    'name',
    'order',
  ],
  [
    'an order on a blind column',
    (e) => e.findAll(q({ orderBy: { numberIndex: 'asc' } })),
    'numberIndex',
    'order',
  ],
  [
    'a blind column in select',
    (e) => e.findAll(q({ select: ['numberIndex'] })),
    'numberIndex',
    'select',
  ],
  [
    'a blind column in where',
    (e) => e.findAll(q({ where: { numberIndex: 'x' } })),
    'numberIndex',
    'where',
  ],
  [
    'equality without a blind index',
    (e) => e.findAll(q({ where: { tenantId: 't1', name: 'Ada' } })),
    'name',
    'where',
  ],
  [
    'a range on an encrypted field',
    (e) =>
      e.findAll(q({ filter: { type: 'comparison', field: 'number', operator: 'gt', value: 'A' } })),
    'number',
    'filter',
  ],
  [
    'contains on an encrypted field',
    (e) =>
      e.findAll(
        q({ filter: { type: 'comparison', field: 'number', operator: 'contains', value: 'P' } }),
      ),
    'number',
    'filter',
  ],
  [
    'an order on a path into an encrypted field',
    (e) => e.findAll(q({ orderBy: { 'name.first': 'asc' } })),
    'name',
    'order',
  ],
  [
    'a path into an encrypted field in select',
    (e) => e.findAll(q({ select: ['name.first'] })),
    'name',
    'select',
  ],
  [
    'a path into an encrypted field in update data',
    (e) => e.update('1', { 'name.first': 'A' }),
    'name',
    'write',
  ],
  [
    'a path into a blind-index column in create data',
    (e) => e.create({ id: 'z', tenantId: 't1', 'numberIndex.x': 'A' }),
    'numberIndex',
    'write',
  ],
  [
    'a path into an encrypted field in where',
    (e) => e.findAll(q({ where: { tenantId: 't1', 'name.first': 'A' } })),
    'name',
    'where',
  ],
  [
    'a path into an encrypted field in count',
    (e) => e.count({ tenantId: 't1', 'number.x': 'A' }),
    'number',
    'where',
  ],
  [
    'a path into an encrypted field',
    (e) =>
      e.findAll(
        q({ filter: { type: 'comparison', field: 'name.first', operator: 'eq', value: 'A' } }),
      ),
    'name',
    'filter',
  ],
  [
    'a filter on a blind column',
    (e) =>
      e.findAll(
        q({
          filter: {
            type: 'or',
            filters: [{ type: 'comparison', field: 'numberIndex', operator: 'eq', value: 'x' }],
          },
        }),
      ),
    'numberIndex',
    'filter',
  ],
  [
    'a filter equality without a blind index',
    (e) =>
      e.findAll(
        q({
          where: { tenantId: 't1' },
          filter: { type: 'comparison', field: 'name', operator: 'eq', value: 'x' },
        }),
      ),
    'name',
    'filter',
  ],
  [
    'a blind lookup without the tenant',
    (e) => e.findAll(q({ where: { number: 'P123' } })),
    'tenantId',
    'tenant',
  ],
  ['a count without the tenant', (e) => e.count({ number: 'P123' }), 'tenantId', 'tenant'],
  [
    'a write naming a blind column',
    (e) => e.create({ id: 'z', tenantId: 't1', numberIndex: 'x' }),
    'numberIndex',
    'write',
  ],
  ['a create without a tenant', (e) => e.create({ id: 'z', name: 'x' }), 'tenantId', 'tenant'],
  ['a key naming an encrypted field', (e) => e.findById({ name: 'Ada' }), 'name', 'key'],
  [
    'an update keyed by an encrypted field',
    (e) => e.update({ number: 'x' }, { born: 'y' }),
    'number',
    'key',
  ],
  ['a delete keyed by a blind column', (e) => e.delete({ numberIndex: 'x' }), 'numberIndex', 'key'],
  [
    'a precondition without a blind index',
    (e) => e.updateWhere!('1', { name: 'Ada' }, { born: 'x' }),
    'name',
    'precondition',
  ],
  [
    'a delete precondition without a blind index',
    (e) => e.deleteWhere!('1', { tenantId: 't1', name: 'Ada' }),
    'name',
    'precondition',
  ],
  [
    'an updateWhere keyed by an encrypted field',
    (e) => e.updateWhere!({ name: 'x' }, {}, {}),
    'name',
    'key',
  ],
  [
    'a deleteWhere keyed by an encrypted field',
    (e) => e.deleteWhere!({ name: 'x' }, {}),
    'name',
    'key',
  ],
];

describe('encryptingDataSource — refusals', () => {
  it.each(refusals)('should refuse %s', async (_label, run, field, operation) => {
    const { enc } = await seeded();
    let thrown: unknown;
    try {
      await run(enc);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(EncryptedFieldQueryError);
    expect(thrown).toMatchObject({ entity: 'docs', field, operation });
  });

  it('should refuse a tenant that is neither a string nor a number', async () => {
    const { enc } = setup();
    await expect(enc.create({ id: 'z', tenantId: { t: 1 }, name: 'x' })).rejects.toMatchObject({
      operation: 'tenant',
    });
  });

  it('should reject an in list mixing an ill-formed and an uncanonicalizable value once, with nothing unhandled', async () => {
    const { enc } = await seeded();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const filter = {
        type: 'and' as const,
        filters: [
          { type: 'comparison' as const, field: 'tenantId', operator: 'eq' as const, value: 't1' },
          {
            type: 'comparison' as const,
            field: 'number',
            operator: 'in' as const,
            value: ['\uD800', { x: 1 }],
          },
        ],
      };
      await expect(enc.findAll(q({ filter }))).rejects.toThrow(FieldEncryptionConfigError);
      // Let any stray rejection reach the process before checking.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('should refuse a blind value the default normalize cannot canonicalize', async () => {
    const { enc } = setup();
    await expect(enc.create({ id: 'z', tenantId: 't1', number: { n: 1 } })).rejects.toThrow(
      FieldEncryptionConfigError,
    );
  });
});

describe('encryptingDataSource — key columns', () => {
  it('should refuse an encrypted field that the data source reports as its key', () => {
    const raw = new MemoryAdapter().createDataSource('k', 'docKey');
    const plan = compileEncryptionPlans({ entities: { k: { fields: { docKey: true } } } }).get(
      'k',
    )!;
    expect(() => encryptingDataSource(plan, raw, cipher)).toThrow(/'docKey' is a key column/);
  });

  it('should refuse a source that reports no key when the entity declares no keyFields', () => {
    const {
      findAll,
      findById,
      create,
      update,
      delete: del,
      count,
    } = new MemoryAdapter().createDataSource('c');
    const bare: IDataSource = { findAll, findById, create, update, delete: del, count };
    const plan = compileEncryptionPlans({ entities: { c: { fields: { a: true } } } }).get('c')!;
    expect(() => encryptingDataSource(plan, bare, cipher)).toThrow(
      /does not report its key columns; declare encryption\.entities\.c\.keyFields/,
    );
    const declared = compileEncryptionPlans({
      entities: { c: { keyFields: ['id'], fields: { a: true } } },
    }).get('c')!;
    const enc = encryptingDataSource(declared, bare, cipher);
    expect(enc.findPage).toBeUndefined();
    expect(enc.updateWhere).toBeUndefined();
    expect(enc.deleteWhere).toBeUndefined();
    const encryptedKey = compileEncryptionPlans({
      entities: { c: { keyFields: ['a'], fields: { a: true } } },
    }).get('c')!;
    expect(() => encryptingDataSource(encryptedKey, bare, cipher)).toThrow(
      FieldEncryptionConfigError,
    );
  });
});

describe('encryptingDataSource — audit hardening', () => {
  it('should refuse a tenant id holding a lone surrogate, on write and on lookup', async () => {
    const { enc } = setup();
    await expect(enc.create({ id: 'z', tenantId: '\uD800', name: 'x' })).rejects.toMatchObject({
      operation: 'tenant',
    });
    await expect(
      enc.findAll(q({ where: { tenantId: '\uD800', number: 'P1' } })),
    ).rejects.toMatchObject({
      operation: 'tenant',
    });
  });

  it('should refuse to decrypt a row whose stored tenant is not well-formed text', async () => {
    const { raw, enc } = await seeded();
    await raw.update('1', { tenantId: '\uDC00' });
    await expect(enc.findById('1')).rejects.toBeInstanceOf(FieldDecryptionError);
    await expect(enc.findById('1')).rejects.toMatchObject({ reason: 'malformed' });
  });

  it('should name the row that does not decrypt, also in a list and a projection', async () => {
    const { raw, enc } = await seeded();
    await raw.update('1', { name: 'sfe1:v1:not-a-value' });
    const message =
      /^Encrypted field 'docs\.name' of the row with id "1" did not decrypt: malformed$/;
    for (const read of [
      () => enc.findById('1'),
      () => enc.findAll(q()),
      () => enc.findAll(q({ select: ['name'] })),
      () => enc.findPage!(q({ select: ['name'], orderBy: { id: 'asc' }, limit: 5 })),
    ]) {
      const error = (await read().catch((caught: unknown) => caught)) as FieldDecryptionError;
      expect(error).toBeInstanceOf(FieldDecryptionError);
      expect(error.message).toMatch(message);
      expect(error.key).toEqual({ id: '1' });
      expect(error.message).not.toContain('not-a-value');
    }
  });

  it('should leave an error that is not a decryption failure as it is', async () => {
    const { raw } = await seeded();
    const broken = new Error('keyring down');
    const failing = { decrypt: () => Promise.reject(broken) } as unknown as FieldCipher;
    const enc = encryptingDataSource(plans.get('docs')!, raw, failing);
    await expect(enc.findById('1')).rejects.toBe(broken);
  });

  it('should name only known operators in a refusal', async () => {
    const { enc } = await seeded();
    const injected = {
      type: 'comparison',
      field: 'number',
      operator: 'eq\nFORGED log line',
      value: 'x',
    } as unknown as NormalizedQuery['filter'];
    const error = await enc.findAll(q({ filter: injected! })).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EncryptedFieldQueryError);
    expect((error as Error).message).not.toContain('FORGED');
    expect((error as Error).message).toContain('an unsupported operator');
  });

  it('should refuse an own __proto__ key in where, exactly as without encryption', async () => {
    const { enc, raw } = await seeded();
    const where = JSON.parse('{"__proto__": "x", "tenantId": "t1"}') as Record<string, unknown>;
    // The rewrite keeps the key, so the source below still sees and refuses it.
    await expect(enc.findAll(q({ where }))).rejects.toBeInstanceOf(InvalidQueryError);
    await expect(raw.findAll(q({ where }))).rejects.toBeInstanceOf(InvalidQueryError);
  });

  it('should refuse moving an encrypted row to another tenant, and allow the same tenant', async () => {
    const { enc } = await seeded();
    await expect(enc.update('1', { tenantId: 't2', name: 'Moved' })).rejects.toMatchObject({
      operation: 'tenant',
    });
    await expect(enc.updateWhere!('1', {}, { tenantId: 't9' })).rejects.toMatchObject({
      operation: 'tenant',
    });
    expect((await enc.update('1', { tenantId: 't1', name: 'Same' }))['name']).toBe('Same');
    expect((await enc.findById('1'))!['name']).toBe('Same');
  });

  it('should refuse an update whose row changed tenant after the tenant was read, writing nothing', async () => {
    const { raw } = await seeded();
    let moved = false;
    // The row is moved to another tenant between the tenant read and the write.
    const racing = new Proxy(raw, {
      get(target, property, receiver) {
        if (property === 'findById') {
          return async (id: string) => {
            const row = await target.findById(id);
            if (!moved) {
              moved = true;
              await target.update(id, { tenantId: 't2' });
            }
            return row;
          };
        }
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === 'function'
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    const enc = encryptingDataSource(plans.get('docs')!, racing, cipher);
    const before = (await raw.findById('1'))!['name'];
    await expect(enc.update('1', { name: 'Late' })).rejects.toMatchObject({ operation: 'tenant' });
    expect((await raw.findById('1'))!['name']).toBe(before);
  });

  /** The raw source with some methods replaced, every other member passed through. */
  function overriding(raw: IDataSource, overrides: Partial<IDataSource>): IDataSource {
    return new Proxy(raw, {
      get(target, property, receiver) {
        const own = (overrides as Record<PropertyKey, unknown>)[property];
        if (own !== undefined) return own;
        const value: unknown = Reflect.get(target, property, receiver);
        return typeof value === 'function'
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      },
    });
  }

  it('should fall back to the plain write when Prisma refuses the conditional one', async () => {
    const { raw } = await seeded();
    const enc = encryptingDataSource(
      plans.get('docs')!,
      overriding(raw, {
        updateWhere: () =>
          Promise.reject(new UnsupportedRelationModeError('updateWhere', 'docs', 'mysql')),
      }),
      cipher,
    );
    expect((await enc.update('1', { name: 'Ada L.' }))['name']).toBe('Ada L.');
    expect((await enc.findById('1'))!['name']).toBe('Ada L.');
  });

  it('should update one row twice in a Bigtable unit of work with plain writes', async () => {
    const store = new FakeBigtableStore();
    const instance = createFakeBigtableClient(store).instance('i');
    const resolve = (entity: string): ReturnType<typeof resolveBigtableTarget> =>
      resolveBigtableTarget(entity, undefined);
    const committed = encryptingDataSource(
      plans.get('docs')!,
      createBigtableDataSource(instance.table(resolve('docs').table), resolve('docs')),
      cipher,
    );
    await committed.create({ id: '1', tenantId: 't1', number: 'P1', name: 'Ada' });
    const tx = new BigtableTransaction(instance, resolve, (table, target, buffer) =>
      createBigtableDataSource(table, target, { buffer }),
    );
    const inTx = encryptingDataSource(plans.get('docs')!, tx.createDataSource('docs'), cipher);
    await inTx.update('1', { name: 'A' });
    await inTx.update('1', { name: 'B', number: 'P2' });
    await tx.commit();
    expect(await committed.findById('1')).toMatchObject({
      name: 'B',
      number: 'P2',
      tenantId: 't1',
    });
  });

  it('should update one row twice in a Cosmos unit of work with plain writes', async () => {
    const database = createFakeCosmosClient({
      containers: { docs: { partitionKeyPaths: ['/tenantId'] } },
    }).client.database('db');
    const mapping = { docs: { container: 'docs', partitionKey: 'tenantId' } };
    const partitionKeys = new PartitionKeyResolver(database);
    const committed = encryptingDataSource(
      plans.get('docs')!,
      createCosmosDataSource({
        database,
        target: resolveCosmosTarget('docs', mapping),
        partitionKeys,
      }),
      cipher,
    );
    await committed.create({ id: '1', tenantId: 't1', number: 'P1', name: 'Ada' });
    const tx = new CosmosTransaction(database, partitionKeys, (entity) =>
      resolveCosmosTarget(entity, mapping),
    );
    const inTx = encryptingDataSource(plans.get('docs')!, tx.createDataSource('docs'), cipher);
    await inTx.update({ id: '1', tenantId: 't1' }, { name: 'A' });
    await inTx.update({ id: '1', tenantId: 't1' }, { name: 'B', number: 'P2' });
    await tx.commit();
    expect(await committed.findById({ id: '1', tenantId: 't1' })).toMatchObject({
      name: 'B',
      number: 'P2',
    });
  });

  it('should pin a stored numeric tenant that the caller names as a string', async () => {
    const { enc } = setup();
    await enc.create({ id: 'n', tenantId: 5, name: 'Five' });
    expect(await enc.updateWhere!('n', {}, { tenantId: '5', name: 'Still five' })).toMatchObject({
      name: 'Still five',
    });
  });

  it('should not fall back when the conditional write fails for another reason', async () => {
    const { raw } = await seeded();
    const enc = encryptingDataSource(
      plans.get('docs')!,
      overriding(raw, { updateWhere: () => Promise.reject(new Error('connection reset')) }),
      cipher,
    );
    await expect(enc.update('1', { name: 'Ada L.' })).rejects.toThrow('connection reset');
  });

  it('should pin the tenant it read or was given in an updateWhere precondition', async () => {
    for (const data of [{ name: 'Late' }, { tenantId: 't1', name: 'Late' }]) {
      const { raw } = await seeded();
      let reads = 0;
      // The row moves to another tenant after the tenant is read.
      const racing = overriding(raw, {
        findById: async (id) => {
          const row = await raw.findById(id);
          if (reads++ === 0) await raw.update(id, { tenantId: 't2' });
          return row;
        },
      });
      const enc = encryptingDataSource(plans.get('docs')!, racing, cipher);
      const before = (await raw.findById('1'))!['name'];
      expect(await enc.updateWhere!('1', {}, data)).toBeNull();
      expect((await raw.findById('1'))!['name']).toBe(before);
    }
  });

  it('should encrypt what it writes when a data property is a getter that changes', async () => {
    const { raw, enc } = setup();
    let reads = 0;
    const data = { id: 'g', tenantId: 't1' } as Record<string, unknown>;
    Object.defineProperty(data, 'name', {
      enumerable: true,
      get: () => (reads++ === 0 ? 'Plain Name' : undefined),
    });
    await enc.create(data);
    const stored = await raw.findById('g');
    expect(String(stored!['name'])).toMatch(/^sfe1:/);
    expect(JSON.stringify(stored)).not.toContain('Plain Name');
  });

  it('should find the tenant inside nested and filters, never in one or-branch', async () => {
    const { enc } = await seeded();
    const nested = await enc.findAll(
      q({
        filter: {
          type: 'and',
          filters: [
            {
              type: 'and',
              filters: [{ type: 'comparison', field: 'tenantId', operator: 'eq', value: 't1' }],
            },
            { type: 'comparison', field: 'number', operator: 'eq', value: 'P123' },
          ],
        },
      }),
    );
    expect(nested.map((r) => r['id'])).toEqual(['1']);
    await expect(
      enc.findAll(
        q({
          filter: {
            type: 'and',
            filters: [
              {
                type: 'or',
                filters: [{ type: 'comparison', field: 'tenantId', operator: 'eq', value: 't1' }],
              },
              { type: 'comparison', field: 'number', operator: 'eq', value: 'P123' },
            ],
          },
        }),
      ),
    ).rejects.toMatchObject({ operation: 'tenant' });
  });

  it('should read an updateWhere condition once, so a getter cannot split the tenant', async () => {
    const { raw, enc } = await seeded();
    const tenants = ['t1', 't2', 't1'];
    const where = {} as Record<string, unknown>;
    Object.defineProperty(where, 'tenantId', { enumerable: true, get: () => tenants.shift() });
    const row = await enc.updateWhere!('1', where as never, { tenantId: 't1', name: 'Kept' });
    expect(row).toMatchObject({ name: 'Kept' });
    // Decrypts under t1, the tenant the row holds.
    expect((await enc.findById('1'))!['name']).toBe('Kept');
    expect((await raw.findById('1'))!['tenantId']).toBe('t1');
  });

  it('should read an update key once, so a getter cannot move the write to another row', async () => {
    // A composite key, so the key is an object a getter can sit on.
    const adapter = new MemoryAdapter();
    const raw = adapter.createDataSource('docs', ['id', 'tenantId']);
    const seed = encryptingDataSource(plans.get('docs')!, raw, cipher);
    await seed.create({ id: '1', tenantId: 't1', name: 'Ada' });
    await seed.create({ id: '3', tenantId: 't2', name: 'Cy' });
    // A source without updateWhere: the plain read-then-write path.
    const plain: IDataSource = {
      findAll: raw.findAll.bind(raw),
      findById: raw.findById.bind(raw),
      create: raw.create.bind(raw),
      update: raw.update.bind(raw),
      delete: raw.delete.bind(raw),
      count: raw.count.bind(raw),
      [KEY_COLUMNS]: ['id', 'tenantId'],
    } as IDataSource;
    const enc = encryptingDataSource(plans.get('docs')!, plain, cipher);
    const ids = ['1', '3'];
    const tenants = ['t1', 't2'];
    const key = {} as Record<string, unknown>;
    Object.defineProperty(key, 'id', { enumerable: true, get: () => ids.shift() ?? '3' });
    Object.defineProperty(key, 'tenantId', {
      enumerable: true,
      get: () => tenants.shift() ?? 't2',
    });
    const before3 = (await raw.findById({ id: '3', tenantId: 't2' }))!['name'];
    await enc.update(key as never, { name: 'Once' });
    expect((await enc.findById({ id: '1', tenantId: 't1' }))!['name']).toBe('Once');
    expect((await raw.findById({ id: '3', tenantId: 't2' }))!['name']).toBe(before3);
  });

  it('should read a deleteWhere condition once, so a getter cannot split the tenant', async () => {
    const { raw, enc } = await seeded();
    const tenants = ['t1', 't2'];
    const where = { number: 'P123' } as Record<string, unknown>;
    Object.defineProperty(where, 'tenantId', {
      enumerable: true,
      get: () => tenants.shift() ?? 't2',
    });
    expect(await enc.deleteWhere!('1', where as never)).toBe(true);
    expect(await raw.findById('1')).toBeNull();
  });

  it('should refuse an updateWhere whose condition and data name different tenants', async () => {
    const { raw, enc } = await seeded();
    const before = (await raw.findById('1'))!['name'];
    await expect(
      enc.updateWhere!('1', { tenantId: 't2' }, { tenantId: 't1', name: 'X' }),
    ).rejects.toMatchObject({ operation: 'tenant' });
    expect((await raw.findById('1'))!['name']).toBe(before);
    // Agreeing tenants still write.
    expect(
      await enc.updateWhere!('1', { tenantId: 't1' }, { tenantId: 't1', name: 'Y' }),
    ).toMatchObject({
      name: 'Y',
    });
  });

  it('should refuse a tenant move through update when the data also names an encrypted field', async () => {
    const { raw, enc } = await seeded();
    const before = (await raw.findById('1'))!['name'];
    await expect(enc.update('1', { tenantId: 't2', name: 'Moved' })).rejects.toMatchObject({
      operation: 'tenant',
    });
    expect((await raw.findById('1'))!['name']).toBe(before);
    expect((await raw.findById('1'))!['tenantId']).toBe('t1');
  });
});
