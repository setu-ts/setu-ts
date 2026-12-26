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
import { checkedReads } from '../../src/query/query-input.ts';
import type { PageOptions } from '../../src/query/find-options.ts';
import { BaseRepository } from '../../src/repositories/base-repository.ts';
import { sources } from '../fixtures/conditional-sources.ts';
import { REFUSED_KEYS, REFUSED_QUERIES } from '../fixtures/query-input-cases.ts';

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
    const source: IDataSource = checkedReads<IDataSource>(rest);
    expect(source.findPage).toBeUndefined();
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
