/**
 * Columns the table does not have, on `node:sqlite`. The same cases run on
 * wrangler's local D1 in `test/e2e/workerd-d1-transaction.test.ts`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';

import {
  createD1DataSource,
  D1_UNKNOWN_COLUMN_PATTERNS,
} from '../../../src/database/d1-data-source.ts';
import { D1_CONFIGURED_COLUMN_CASES } from '../../d1-configured-column-cases.ts';
import { D1_COLUMN_CASES } from '../../d1-column-cases.ts';
import { RecordingD1, SqliteD1 } from '../../d1-fakes.ts';

describe('columns a D1 table does not have', () => {
  for (const [name, run] of Object.entries({ ...D1_COLUMN_CASES, ...D1_CONFIGURED_COLUMN_CASES })) {
    it(name, () => run(new SqliteD1()));
  }
});

describe('which refusals of a column are mapped', () => {
  const TARGET = { entity: 'User', table: 'users', primaryKey: ['id'] } as const;
  const failing = (error: unknown) => {
    const db = new RecordingD1();
    db.prepare = () => {
      throw error;
    };
    return createD1DataSource(db, TARGET);
  };

  it('leaves an error that names no column of this call unchanged', async () => {
    for (const error of [
      new Error('D1_ERROR: no such column: users.other at offset 7: SQLITE_ERROR'),
      new Error('D1_ERROR: no such column: accounts.nope at offset 7: SQLITE_ERROR'),
      new Error('D1_ERROR: no such column: users.id at offset 7: SQLITE_ERROR'),
      new Error('D1_ERROR: no such table: users: SQLITE_ERROR'),
      'users.nope',
    ]) {
      await expect(failing(error).count({ nope: 1, id: 1 })).rejects.toBe(error);
    }
  });

  it('does not take the table of a read column for a field of the data', async () => {
    const message = 'D1_ERROR: no such column: users.nope at offset 7: SQLITE_ERROR';
    for (const pattern of D1_UNKNOWN_COLUMN_PATTERNS) expect(pattern.exec(message)).toBeNull();
    const error = new Error(message);
    await expect(failing(error).update('1', { users: 1 })).rejects.toBe(error);
  });
});
