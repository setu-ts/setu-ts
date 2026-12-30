/**
 * What a D1 data source refuses from a caller that holds it directly. A
 * repository has checked the same options before they reach it.
 */
import { describe, expect, it } from 'vitest';
import { httpStatusHintOf, InvalidCursorError } from '@setu-ts/common';
import type { NormalizedQuery } from '@setu-ts/common';
import {
  createD1DataSource,
  createD1TransactionDataSource,
  D1TransactionBuffer,
} from '../../src/database/d1-data-source.ts';
import { buildSelect } from '../../src/database/d1-sql.ts';
import { CloudflareUnsupportedError } from '../../src/index.ts';
import type { ID1Database } from '../../src/index.ts';
import { SqliteD1 } from '../d1-fakes.ts';

const EVERY_ROW: NormalizedQuery = { where: {}, orderBy: {}, limit: -1, offset: 0, select: [] };
const comparison = { type: 'comparison', field: 'name', operator: 'eq', value: 'a' };

/** Refused by a list and a page. */
const REFUSED: readonly (readonly [string, Record<string, unknown>])[] = [
  ['an unknown operator', { filter: { ...comparison, operator: 'nope' } }],
  ['an unknown node type', { filter: { type: 'nope', filters: [] } }],
  ['a refused node in a group', { filter: { type: 'or', filters: [{ type: 'nope' }] } }],
  ['an upper-case direction', { orderBy: { name: 'DESC' } }],
  ['an object direction', { orderBy: { name: { a: 1 } } }],
  ...[Number.NaN, Number.POSITIVE_INFINITY, -2, 1.5, '1', null].map(
    (limit) => [`limit ${String(limit)}`, { limit }] as const,
  ),
];

async function seeded() {
  const source = createD1DataSource(
    new SqliteD1('CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)'),
    { entity: 'users', table: 'users', primaryKey: ['id'] },
  );
  for (const id of ['a', 'b']) await source.create({ id, name: id });
  return source;
}

describe('D1 read options', () => {
  it.each(REFUSED)('refuses %s with a 400 that repeats nothing', async (_label, part) => {
    const source = await seeded();
    const query = { ...EVERY_ROW, ...part } as NormalizedQuery;
    for (const read of [() => source.findAll(query), () => source.findPage!(query)]) {
      const error = await read().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      expect(error).toBeInstanceOf(CloudflareUnsupportedError);
      expect((error as Error).message).not.toContain('nope');
      expect(httpStatusHintOf(error)).toEqual({
        status: 400,
        title: 'Bad Request',
        detail: 'The query options are not valid.',
      });
    }
  });

  it('answers a limit of 0 with no rows, and refuses it for a page', async () => {
    const source = await seeded();
    expect(await source.findAll({ ...EVERY_ROW, limit: 0 })).toEqual([]);
    expect(await source.findAll({ ...EVERY_ROW, limit: 0, offset: 1 })).toEqual([]);
    expect(await source.findAll(EVERY_ROW)).toHaveLength(2);
    await expect(source.findPage!({ ...EVERY_ROW, limit: 0 })).rejects.toBeInstanceOf(
      CloudflareUnsupportedError,
    );
  });

  it.each([
    ['gt', ['b']],
    ['gte', ['a', 'b']],
    ['lt', []],
    ['lte', ['a']],
  ])('keeps %s', async (operator, expected) => {
    const source = await seeded();
    const filter = { ...comparison, operator } as NonNullable<NormalizedQuery['filter']>;
    const rows = await source.findAll({ ...EVERY_ROW, filter, orderBy: { id: 'asc' } });
    expect(rows.map((row) => row.id)).toEqual(expected);
  });

  it.each([
    ['asc', ['c', 'd', 'a', 'b']],
    ['desc', ['b', 'a', 'd', 'c']],
  ] as const)('walks a page at a time through null sort values, %s', async (name, expected) => {
    const source = await seeded();
    for (const id of ['c', 'd']) await source.create({ id, name: null });
    const orderBy = { name, id: name };
    const seen: unknown[] = [];
    let cursor: string | null = null;
    do {
      const page = await source.findPage!({
        ...EVERY_ROW,
        orderBy,
        limit: 1,
        ...(cursor === null ? {} : { cursor }),
      });
      seen.push(...page.rows.map((row) => row.id));
      cursor = page.nextCursor;
    } while (cursor !== null && seen.length < 10);
    expect(seen).toEqual(expected);
  });

  it('matches no row after the last position, and has no missing column', () => {
    const target = { entity: 'users', table: 'users', primaryKey: ['id'] };
    expect(buildSelect(target, EVERY_ROW, []).sql).toContain('WHERE 0 = 1');
    expect(() => buildSelect(target, EVERY_ROW, [[{ field: 'name', op: 'is-missing' }]])).toThrow(
      InvalidCursorError,
    );
  });

  it.each([
    ['a path inside a document', { field: ['name', 'first'] }],
    ['an ordered comparison against a Date', { operator: 'gt', value: new Date(0) }],
  ])('refuses %s', async (_label, part) => {
    const source = await seeded();
    const query = { ...EVERY_ROW, filter: { ...comparison, ...part } } as NormalizedQuery;
    await expect(source.findAll(query)).rejects.toBeInstanceOf(CloudflareUnsupportedError);
  });

  it.each([
    ['text', 'name'],
    ['a list', [0, 1]],
    ['bytes', new Uint8Array(2)],
    ['a buffer', new ArrayBuffer(2)],
    ['null', null],
  ])('refuses %s as the data of a write with a 400, before any statement', async (_label, data) => {
    const refused = {
      prepare: () => {
        throw new Error('a statement was prepared');
      },
    } as unknown as ID1Database;
    const target = { entity: 'users', table: 'users', primaryKey: ['id'] };
    for (const source of [
      createD1DataSource(refused, target),
      createD1TransactionDataSource(refused, target, new D1TransactionBuffer()),
    ]) {
      for (const call of [source.create(data as never), source.update('a', data as never)]) {
        const error = await call.then(
          () => undefined,
          (reason: unknown) => reason,
        );
        expect(error).toBeInstanceOf(CloudflareUnsupportedError);
        expect(httpStatusHintOf(error)).toMatchObject({
          status: 400,
          detail: 'The write is not an object of fields.',
        });
      }
    }
  });

  it.each([
    ['the byte list a BLOB column is read back as', [0, 7, 255], true],
    ['a list with a number that is no byte', [1, 256], false],
    ['a list with a fraction', [1.5], false],
    ['a list of text', ['a'], false],
  ])('checks %s in writes and queries', async (_label, value, accepted) => {
    const reached = new Error('the statement was built');
    const database = {
      prepare: () => {
        throw reached;
      },
    } as unknown as ID1Database;
    const source = createD1DataSource(database, {
      entity: 'users',
      table: 'users',
      primaryKey: ['id'],
    });
    const calls = [
      () => source.create({ id: 'a', body: value }),
      () => source.update('a', { body: value }),
      () => source.findAll({ ...EVERY_ROW, where: { body: value } } as NormalizedQuery),
    ];
    for (const call of calls) {
      const error = await call().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      if (accepted) expect(error).toBe(reached);
      else expect(httpStatusHintOf(error)?.status).toBe(400);
    }
  });
});
