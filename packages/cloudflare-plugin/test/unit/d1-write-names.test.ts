/** The field names a D1 write takes: SQLite ignores ASCII case in a column name. */
import { describe, expect, it } from 'vitest';
import { httpStatusHintOf, UnknownPayloadFieldError } from '@setu-ts/common';

import {
  createD1DataSource,
  createD1TransactionDataSource,
  D1TransactionBuffer,
} from '../../src/database/d1-data-source.ts';
import { D1Adapter } from '../../src/index.ts';
import { SqliteD1 } from '../d1-fakes.ts';

const TARGET = { entity: 'users', table: 'users', primaryKey: ['id'] };

function setup() {
  const db = new SqliteD1(
    'CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT)',
    "INSERT INTO users (id, name) VALUES ('a', 'Ann')",
  );
  const buffer = new D1TransactionBuffer();
  return {
    db,
    sources: [
      createD1DataSource(db, TARGET),
      createD1TransactionDataSource(db, TARGET, buffer),
    ] as const,
  };
}

describe('the field names of a D1 write', () => {
  it.each([
    ['a key column in another spelling', { ID: 'b', name: 'Bo' }],
    ['one column twice', { id: 'b', name: 'Bo', NAME: 'Cy' }],
    ['one column twice, in no accepted order', { id: 'b', NAME: 'Bo', name: 'Cy' }],
  ])('refuses %s with a 400, before any statement', async (_label, data) => {
    const { db, sources } = setup();
    for (const source of sources) {
      for (const run of [
        () => source.create(data),
        () => source.update('a', { ...data, id: 'a' }),
        () => source.updateWhere!('a', { name: 'Ann' }, { ...data, id: 'a' }),
      ]) {
        const error = await run().catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(UnknownPayloadFieldError);
        expect(httpStatusHintOf(error)?.status).toBe(400);
      }
    }
    expect(db.executed).toEqual([]);
  });

  it('takes another column in any spelling', async () => {
    for (const source of setup().sources) {
      expect(await source.update('a', { NAME: 'Bo' })).toEqual({ id: 'a', name: 'Bo' });
    }
    for (const path of [0, 1] as const) {
      expect(
        await setup().sources[path].updateWhere!('a', { name: 'Ann' }, { Name: 'Bo' }),
      ).toEqual({
        id: 'a',
        name: 'Bo',
      });
    }
  });

  it('keys a field name by its ASCII lower case, before connect()', () => {
    const adapter = new D1Adapter(setup().db);
    expect(['id', 'ID', 'Id', 'É'].map((name) => adapter.fieldKey(name))).toEqual([
      'id',
      'id',
      'id',
      'É',
    ]);
  });
});
