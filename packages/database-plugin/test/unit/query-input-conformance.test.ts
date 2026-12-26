/**
 * Every adapter refuses the same read options and record keys, before it calls
 * its driver, whether the caller holds a repository or the data source itself.
 */
import { describe, expect, it } from 'vitest';
import { httpStatusHintOf } from '@setu-ts/common';
import type { EntityKey, IDataSource, NormalizedQuery } from '@setu-ts/common';
import { InvalidQueryError } from '../../src/errors.ts';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { keyValues } from '../../src/query/key-target.ts';
import { checkedSource } from '../../src/query/query-input.ts';
import type { PageOptions } from '../../src/query/find-options.ts';
import { BaseRepository } from '../../src/repositories/base-repository.ts';
import { updateVersioned } from '../../src/repositories/versioned-write.ts';
import { DatabaseService } from '../../src/services/database-service.ts';
import { compileWriteStamps } from '../../src/services/write-stamps.ts';
import { DatabaseTenantDataStore } from '../../src/tenancy/database-tenant-data-store.ts';
import { sources } from '../fixtures/conditional-sources.ts';
import { REFUSED_DATA, REFUSED_KEYS, REFUSED_QUERIES } from '../fixtures/query-input-cases.ts';

class Repository extends BaseRepository<Record<string, unknown>, EntityKey> {
  constructor(source: IDataSource) {
    super(source);
  }
}

const EVERY_ROW: NormalizedQuery = { where: {}, orderBy: {}, limit: -1, offset: 0, select: [] };

/** The label of each call that did not fail with the shared refusal. */
async function notRefused(
  calls: readonly (readonly [string, () => Promise<unknown>])[],
): Promise<string[]> {
  const wrong: string[] = [];
  for (const [label, call] of calls) {
    const outcome = await call().then(
      () => 'resolved',
      (error: unknown) => (error instanceof InvalidQueryError ? undefined : String(error)),
    );
    if (outcome !== undefined) wrong.push(`${label}: ${outcome}`);
  }
  return wrong;
}

/** A read that takes `part` of a query, per method that reads it. */
function reads(source: IDataSource, part: Partial<NormalizedQuery>, label: string) {
  const query = { ...EVERY_ROW, ...part };
  return [
    [`findAll ${label}`, () => source.findAll(query)],
    [`findPage ${label}`, () => source.findPage!(query)],
    ...('where' in part || 'filter' in part
      ? [[`count ${label}`, () => source.count(query.where, query.filter)] as const]
      : []),
  ] as const;
}

for (const fixture of sources) {
  describe(`${fixture.name} read options`, () => {
    it('refuses every option in the table through a repository, before any driver call', async () => {
      const calls: string[] = [];
      const repository = new Repository(fixture.make(calls));
      calls.length = 0;
      expect(
        await notRefused(
          REFUSED_QUERIES.flatMap(([label, part]) => [
            [`findAll ${label}`, () => repository.findAll(part)] as const,
            [`findPage ${label}`, () => repository.findPage(part as PageOptions)] as const,
            ...('limit' in part
              ? []
              : [[`findOne ${label}`, () => repository.findOne(part)] as const]),
            ...('where' in part || 'filter' in part
              ? [[`count ${label}`, () => repository.count(part)] as const]
              : []),
          ]),
        ),
      ).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('refuses every record key in the table, before any driver call', async () => {
      const calls: string[] = [];
      const repository = new Repository(fixture.make(calls));
      calls.length = 0;
      expect(
        await notRefused(
          REFUSED_KEYS.flatMap(([label, key]) => {
            const id = key as EntityKey;
            return [
              [`findById ${label}`, () => repository.findById(id)],
              [`exists ${label}`, () => repository.exists(id)],
              [`update ${label}`, () => repository.update(id, { name: 'x' })],
              [`delete ${label}`, () => repository.delete(id)],
              [
                `updateWhere ${label}`,
                () => repository.updateWhere(id, { name: 'a' }, { name: 'x' }),
              ],
              [`deleteWhere ${label}`, () => repository.deleteWhere(id, { name: 'a' })],
            ] as const;
          }),
        ),
      ).toEqual([]);
      expect(calls).toEqual([]);
    });

    it('answers a limit of 0 with no rows, and refuses it for a page', async () => {
      const source = fixture.make();
      await source.create({ id: 'a', name: 'a', role: 'r', version: 1 });
      const repository = new Repository(source);
      expect(await repository.findAll({ limit: 0 })).toEqual([]);
      expect(await source.findAll({ ...EVERY_ROW, limit: 0 })).toEqual([]);
      expect(await notRefused([['page', () => repository.findPage({ limit: 0 })]])).toEqual([]);
      // The Cosmos double answers from a script instead of evaluating the query.
      if (fixture.name !== 'cosmos') {
        expect(await repository.findOne({ limit: 0 })).toMatchObject({ id: 'a' });
        expect(await repository.findAll({ limit: 1 })).toHaveLength(1);
      }
    });

    it.skipIf(fixture.name === 'd1')(
      'refuses data of a write that is not an object of fields, before any driver call',
      async () => {
        const calls: string[] = [];
        const source = fixture.make(calls);
        calls.length = 0;
        expect(
          await notRefused(
            REFUSED_DATA.flatMap(([label, data]) => [
              [`create ${label}`, () => source.create(data as Record<string, unknown>)] as const,
              [
                `update ${label}`,
                () => source.update('a', data as Record<string, unknown>),
              ] as const,
            ]),
          ),
        ).toEqual([]);
        expect(calls).toEqual([]);
      },
    );

    // D1 lives in another package and checks its own; see `d1-query-input.test.ts` there.
    it.skipIf(fixture.name === 'd1')(
      'refuses the same options to a caller that holds the data source',
      async () => {
        const calls: string[] = [];
        const source = fixture.make(calls);
        calls.length = 0;
        expect(
          await notRefused(
            REFUSED_QUERIES.flatMap(([label, part]) => [...reads(source, part, label)]),
          ),
        ).toEqual([]);
        expect(calls).toEqual([]);
      },
    );
  });
}

describe('reads around the shared check', () => {
  it('refuses the same data in front of any data source, a stamp and a tenant column', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const service = new DatabaseService(
      adapter,
      () => {
        throw new Error('no data source is asked for');
      },
      'memory',
    );
    const store = new DatabaseTenantDataStore(service, 'tenantId');
    const repository = {
      updateWhere: () => Promise.reject(new Error('called')),
      findById: () => Promise.reject(new Error('called')),
    };
    expect(
      await notRefused(
        REFUSED_DATA.flatMap(([label, data]) => [
          [`tenant create ${label}`, () => store.create('t', 'User', data as never)] as const,
          [`tenant update ${label}`, () => store.update('t', 'User', 'a', data as never)] as const,
          [
            `tenant updateWhere ${label}`,
            () => store.updateWhere('t', 'User', 'a', { version: 1 }, data as never),
          ] as const,
          [
            `updateVersioned ${label}`,
            () => updateVersioned(repository, 'a', 1, data as never),
          ] as const,
        ]),
      ),
    ).toEqual([]);
  });

  it('refuses the same data in front of a source without a check, stamps on and off', async () => {
    const calls: string[] = [];
    const called = (name: string) => (): Promise<never> => {
      calls.push(name);
      return Promise.reject(new Error(name));
    };
    const source = Object.fromEntries(
      ['create', 'update', 'updateWhere', 'findById'].map((name) => [name, called(name)]),
    ) as unknown as IDataSource;
    for (const stamps of [undefined, { entities: ['User'] }]) {
      const service = new DatabaseService(
        new MemoryAdapter(),
        () => source,
        'memory',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        compileWriteStamps(
          stamps,
          () => 0,
          (name) => name,
        ),
      );
      const repository = service.getRepository<Record<string, unknown>, string>('User');
      // What a custom repository holds.
      const inner = (repository as unknown as { _dataSource: IDataSource })._dataSource;
      expect(
        await notRefused(
          REFUSED_DATA.flatMap(([label, data]) => [
            [`create ${label}`, () => repository.create(data as never)] as const,
            [`update ${label}`, () => repository.update('a', data as never)] as const,
            [
              `updateWhere ${label}`,
              () => inner.updateWhere!('a', { version: 1 }, data as never),
            ] as const,
          ]),
        ),
      ).toEqual([]);
    }
    expect(calls).toEqual([]);
  });

  it('covers the source a memory transaction hands out', async () => {
    const adapter = new MemoryAdapter();
    await adapter.connect();
    const transaction = await adapter.beginTransaction();
    const source = transaction.createDataSource!('User');
    expect(
      await notRefused(REFUSED_QUERIES.flatMap(([label, part]) => [...reads(source, part, label)])),
    ).toEqual([]);
    await transaction.rollback();
  });

  it('keeps a source without findPage without one', () => {
    const { findPage: _findPage, ...rest } = new MemoryAdapter().createDataSource('User');
    const source: IDataSource = checkedSource<IDataSource>(rest);
    expect(source.findPage).toBeUndefined();
  });

  it('names the data in the reply to a refused write', async () => {
    const source = new MemoryAdapter().createDataSource('User');
    const error = await source.create('name' as never).catch((reason: unknown) => reason);
    expect(httpStatusHintOf(error)).toEqual({
      status: 400,
      title: 'Bad Request',
      detail: 'The write is not an object of fields.',
    });
  });

  it('takes 10,000 fields in one write, where an object counts as one', async () => {
    const adapter = new MemoryAdapter();
    const service = new DatabaseService(adapter, (e) => adapter.createDataSource(e), 'memory');
    const fields = (count: number): Record<string, unknown> =>
      Object.fromEntries([
        ['id', 'a'],
        ...Array.from({ length: count - 1 }, (_, i) => [`f${i}`, i] as const),
      ]);
    for (const target of [service.getRepository('User'), adapter.createDataSource('Post')]) {
      const source = target as IDataSource;
      await source.create({ id: 'a', f0: { ...fields(10_001) } });
      expect(Object.keys(await source.update('a', fields(10_000)))).toHaveLength(10_000);
      for (const run of [
        () => source.create({ ...fields(10_001), id: 'b' }),
        () => source.update('a', fields(10_001)),
        () => source.updateWhere!('a', { f0: 0 }, fields(10_001)),
      ]) {
        const error = await run().catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(InvalidQueryError);
        expect(httpStatusHintOf(error)).toMatchObject({
          status: 400,
          detail: 'The write names too many fields.',
        });
      }
    }
  });

  it('answers 400, and a direct key projection refuses too', () => {
    const run = (): unknown => keyValues({ id: { a: 1 } } as never, ['id'], 'findById');
    expect(run).toThrow(InvalidQueryError);
    try {
      run();
    } catch (error) {
      expect(httpStatusHintOf(error)?.status).toBe(400);
    }
  });
});
