/**
 * Conditional writes inside a D1 transaction, on `node:sqlite`. The same cases
 * run on wrangler's local D1 in `test/e2e/workerd-d1-transaction.test.ts`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import { D1Adapter } from '../../../src/index.ts';
import { SqliteD1 } from '../../d1-fakes.ts';
import { D1_TRANSACTION_CASES } from '../../d1-transaction-cases.ts';

describe('conditional writes inside a D1 transaction', () => {
  for (const [name, run] of Object.entries(D1_TRANSACTION_CASES)) {
    it(name, () => run(new SqliteD1()));
  }
});

describe('the statements a conditional write adds to the batch', () => {
  const FAIL = "json_extract('{}', 'setu:write-condition')";

  it('opens with every check, and checks again only behind an earlier write', async () => {
    const db = new SqliteD1(
      'CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, name TEXT)',
      "INSERT INTO users VALUES ('a', 'owner', 'old'), ('b', 'owner', 'old')",
    );
    const adapter = new D1Adapter(db);
    await adapter.connect();
    const tx = await adapter.beginTransaction();
    const users = tx.createDataSource('users');
    await users.updateWhere!('a', { role: 'owner' }, { name: 'new' });
    await users.deleteWhere!('b', { role: 'owner' });
    await tx.commit();
    const stored =
      'SELECT CASE WHEN EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ?1 ' +
      `AND "users"."role" = ?2 COLLATE BINARY) THEN 1 ELSE ${FAIL} END`;
    expect(db.batches).toEqual([
      [
        { sql: stored, params: ['a', 'owner'] },
        { sql: stored, params: ['b', 'owner'] },
        {
          sql: 'UPDATE "users" SET "name" = ?1 WHERE "users"."id" = ?2 AND "users"."role" = ?3 RETURNING *',
          params: ['new', 'a', 'owner'],
        },
        {
          sql:
            'SELECT CASE WHEN EXISTS (SELECT 1 FROM "users" WHERE "users"."id" = ?1 ' +
            `AND ("users"."role" = ?2) IS NOT TRUE) THEN ${FAIL} ELSE 1 END`,
          params: ['b', 'owner'],
        },
        {
          sql: 'DELETE FROM "users" WHERE "users"."id" = ?1 AND "users"."role" = ?2 RETURNING "users"."id"',
          params: ['b', 'owner'],
        },
      ],
    ]);
  });

  it('buffers nothing for a write that was refused', async () => {
    const db = new SqliteD1(
      'CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, name TEXT)',
      "INSERT INTO users VALUES ('a', 'owner', 'old')",
    );
    const adapter = new D1Adapter(db);
    await adapter.connect();
    const tx = await adapter.beginTransaction();
    const users = tx.createDataSource('users');
    await expect(users.updateWhere!('a', {}, { name: 'x' })).rejects.toThrow(/at least one field/);
    await expect(users.deleteWhere!('a', {})).rejects.toThrow(/at least one field/);
    await expect(users.updateWhere!('a', { role: 'owner' }, { id: 'b' })).rejects.toThrow(
      /primary key/i,
    );
    await expect(users.updateWhere!('a', { role: 'owner' }, { 'bad name': 'x' })).rejects.toThrow(
      /no payload field "bad name"/,
    );
    expect(await users.updateWhere!('a', { role: 'other' }, { name: 'x' })).toBeNull();
    await tx.commit();
    expect(db.batches).toEqual([]);
  });

  it('refuses conditional writes once the transaction ended', async () => {
    const db = new SqliteD1('CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT)');
    const adapter = new D1Adapter(db);
    await adapter.connect();
    const tx = await adapter.beginTransaction();
    const users = tx.createDataSource('users');
    await tx.rollback();
    await expect(users.updateWhere!('a', { role: 'x' }, { role: 'y' })).rejects.toThrow();
    await expect(users.deleteWhere!('a', { role: 'x' })).rejects.toThrow();
  });
});
