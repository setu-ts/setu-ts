import { describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { httpStatusHintOf, type IDataSource } from '@setu-ts/common';
import type { DatabaseAdapterType } from '../../src/interfaces/index.ts';
import { PrismaAdapter } from '../../src/adapters/prisma/prisma-adapter.ts';
import { MemoryAdapter } from '../../src/adapters/memory/memory-adapter.ts';
import { classifyDriverError, endsMysqlTransaction } from '../../src/errors/classify.ts';
import {
  CheckConstraintViolationError,
  DatabaseTimeoutError,
  InvalidQueryError,
  TransactionRollbackOnlyError,
} from '../../src/errors.ts';
import { DatabaseService } from '../../src/services/database-service.ts';
import { scrubDriverError } from '../../src/errors/scrub.ts';
import {
  runTransactionStatement,
  TRANSACTION_STATEMENT,
} from '../../src/query/transaction-statement.ts';
import { createAsyncContext } from '../../../runtime/src/services/async-context.ts';
import { CALL_CONTEXT, transactionOutcome } from '../../src/query/transaction-outcome.ts';

const PRIVATE = 'private rejected row data';

function driver(code: string | number, message = PRIVATE): Error {
  return Object.assign(new Error(message), { code, detail: PRIVATE });
}

function prisma(
  originalCode: string,
  kind: 'mysql' | 'postgres',
  originalMessage = PRIVATE,
): Error {
  return Object.assign(new Error(PRIVATE), {
    code: 'P2039',
    meta: { driverAdapterError: { cause: { originalCode, originalMessage, kind } } },
  });
}

class SqlError extends Error {
  override readonly name = 'SqlError';
  readonly code = 'ER_CONSTRAINT_FAILED';
}

function service(adapterType: DatabaseAdapterType, commit: () => Promise<void>, rowError?: Error) {
  const adapter = new MemoryAdapter();
  const rollback = vi.fn(() => Promise.resolve());
  vi.spyOn(adapter, 'beginTransaction').mockResolvedValue({
    createDataSource: (entity) => adapter.createDataSource(entity),
    commit,
    rollback,
  });
  return {
    db: new DatabaseService(
      adapter,
      (entity) => ({
        ...adapter.createDataSource(entity),
        ...(rowError === undefined ? {} : { create: () => Promise.reject(rowError) }),
      }),
      adapterType,
    ),
    rollback,
  };
}

describe('database outcome signals', () => {
  const checks = [
    ['PostgreSQL', 'drizzle', driver('23514')],
    ['mysql2 symbolic', 'drizzle', driver('ER_CHECK_CONSTRAINT_VIOLATED')],
    ['Prisma PostgreSQL', 'prisma', prisma('23514', 'postgres')],
    ['Prisma MySQL', 'prisma', prisma('3819', 'mysql')],
    ['MariaDB direct', 'drizzle', new SqlError('CONSTRAINT private failed for rows')],
    ['Prisma MariaDB', 'prisma', prisma('4025', 'mysql', 'CONSTRAINT private failed for rows')],
    ['SQLite', 'drizzle', driver('ERR_SQLITE_ERROR', 'CHECK constraint failed: ' + PRIVATE)],
    ['D1', 'custom', new Error('D1_ERROR: CHECK constraint failed: ' + PRIVATE)],
  ] as const;
  it.each(checks)('classifies the %s CHECK signal', async (_label, adapter, error) => {
    expect(classifyDriverError(error, adapter)).toBe('check');
    const { db } = service(adapter, () => Promise.resolve(), error);
    const thrown: unknown = await db
      .getRepository('Row')
      .create({ id: 'i' })
      .catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(CheckConstraintViolationError);
    expect(httpStatusHintOf(thrown)).toMatchObject({
      status: 400,
      detail: 'The write did not satisfy a database check constraint.',
      problem: { type: 'https://setu-ts.dev/errors/check-violation' },
    });
    expect(JSON.stringify((thrown as Error).cause)).not.toContain(PRIVATE);
    expect((thrown as Error).cause).not.toHaveProperty('message', expect.stringContaining(PRIVATE));
    expect(classifyDriverError(thrown, adapter)).toBeNull();
  });

  it.each([
    [
      'Drizzle',
      'drizzle',
      new DrizzleQueryError('insert into "rows" values ($1)', [PRIVATE], driver('08007')),
      'cause.cause.code',
    ],
    [
      'Prisma PostgreSQL',
      'prisma',
      prisma('08007', 'postgres'),
      'cause.meta.driverAdapterError.cause.originalCode',
    ],
  ] as const)(
    'answers an unknown transaction resolution on %s with an unconfirmed timeout',
    async (_label, adapter, error, causePath) => {
      expect(classifyDriverError(error, adapter)).toBe('timeout');
      const { db } = service(adapter, () => Promise.resolve(), error);
      const thrown: unknown = await db
        .getRepository('Row')
        .create({ id: 'i' })
        .catch((caught: unknown) => caught);
      expect(thrown).toBeInstanceOf(DatabaseTimeoutError);
      expect(thrown).toHaveProperty('reason', 'unconfirmed');
      expect(httpStatusHintOf(thrown)).toMatchObject({
        status: 504,
        detail: 'The database did not confirm the call.',
        problem: { type: 'https://setu-ts.dev/errors/database-unconfirmed' },
      });
      expect(thrown).toHaveProperty(causePath, '08007');
    },
  );

  it.each([
    ...([3819, 3024, 4025] as const).flatMap((code) =>
      (['drizzle', 'prisma'] as const).map(
        (adapter) => [`${code}`, adapter, driver(code)] as const,
      ),
    ),
    ['MySQL meaning of 4025', 'prisma', prisma('4025', 'mysql', 'Unrelated MySQL signal')],
    ['unscoped numeric string', 'drizzle', driver('3819')],
    [
      'quoted error text',
      'custom',
      new Error(`Invalid value: CHECK constraint failed: ${PRIVATE}`),
    ],
  ] as const)('leaves %s unclassified', (_label, adapter, error) => {
    expect(classifyDriverError(error, adapter)).toBeNull();
  });

  it('answers more values than one Prisma statement takes with a 400', async () => {
    const error = Object.assign(new Error(PRIVATE), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2029',
    });
    const { db } = service('prisma', () => Promise.resolve(), error);
    const thrown: unknown = await db
      .getRepository('Row')
      .create({ id: 'i' })
      .catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(InvalidQueryError);
    expect((thrown as Error).message).not.toContain(PRIVATE);
  });

  it.each([3819, 3024, 4025, '3819', '3024', '4025'])(
    'returns an error of the application with the code %j as it was thrown',
    async (code) => {
      const error = driver(code, 'CONSTRAINT of the vendor failed for this order');
      expect(scrubDriverError(error)).toBe(error);
      for (const adapter of ['memory', 'drizzle', 'prisma'] as const) {
        const { db } = service(adapter, () => Promise.resolve());
        await expect(db.transaction(() => Promise.reject(error))).rejects.toBe(error);
      }
    },
  );

  it('reports a CHECK refusal from a deferred commit', async () => {
    const { db, rollback } = service('custom', () =>
      Promise.reject(new Error('D1_ERROR: CHECK constraint failed: rank_positive')),
    );
    await expect(db.transaction(() => Promise.resolve())).rejects.toBeInstanceOf(
      CheckConstraintViolationError,
    );
    expect(rollback).toHaveBeenCalledOnce();
  });

  const timeouts = [
    ['PostgreSQL', 'drizzle', driver('57014')],
    ['mysql2 symbolic', 'drizzle', driver('ER_QUERY_TIMEOUT')],
    ['Prisma PostgreSQL', 'prisma', prisma('57014', 'postgres')],
    ['Prisma MySQL', 'prisma', prisma('3024', 'mysql')],
  ] as const;
  it.each(timeouts)(
    'classifies %s statement timeouts but leaves the commit outcome unknown',
    async (_label, adapter, error) => {
      expect(classifyDriverError(error, adapter)).toBe('timeout');
      const statement = service(adapter, () => Promise.resolve());
      const thrown: unknown = await statement.db
        .transaction(() => Promise.reject(error))
        .catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(DatabaseTimeoutError);
      expect(thrown).toHaveProperty('reason', 'bound');
      expect(httpStatusHintOf(thrown)?.status).toBe(504);
      const commit = service(adapter, () => Promise.reject(error));
      const unknown: unknown = await commit.db
        .transaction(() => Promise.resolve())
        .catch((error: unknown) => error);
      expect(unknown).not.toBeInstanceOf(DatabaseTimeoutError);
      expect(httpStatusHintOf(unknown)).toBeUndefined();
      expect(commit.rollback).toHaveBeenCalledOnce();
    },
  );

  it('preserves the adapter’s rollback-only error at commit', async () => {
    const error = new TransactionRollbackOnlyError('failed-statement');
    const { db } = service('prisma', () => Promise.reject(error));
    await expect(db.transaction(() => Promise.resolve())).rejects.toBe(error);
    expect(error.reason).toBe('failed-statement');
    expect(error.cause).toBeUndefined();
    expect(httpStatusHintOf(error)).toBeUndefined();
    expect(new TransactionRollbackOnlyError().reason).toBe('nested-failure');
  });
});

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('transaction outcome guard', () => {
  it('commits without probing if the transaction never failed', async () => {
    const check = vi.fn(() => Promise.resolve());
    const commit = vi.fn(() => Promise.resolve());
    const rollback = vi.fn(() => Promise.resolve());
    const outcome = transactionOutcome(check, commit, rollback);
    await outcome.commit();
    expect(check).not.toHaveBeenCalled();
    expect(commit).toHaveBeenCalledOnce();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('observes an aborted state from the Prisma adapter payload and rolls back once', async () => {
    const check = vi.fn(() => Promise.reject(prisma('25P02', 'postgres')));
    const commit = vi.fn(() => Promise.resolve());
    const rollback = vi.fn(() => Promise.resolve());
    const outcome = transactionOutcome(check, commit, rollback);
    const adapter = new MemoryAdapter();
    const source = outcome.observe({
      ...adapter.createDataSource('Row'),
      create: (_data: Record<string, unknown>) => Promise.reject(driver('23514')),
    });
    await expect(source.create({ id: 'i' })).rejects.toHaveProperty('code', '23514');
    await expect(outcome.commit()).rejects.toMatchObject({ reason: 'failed-statement' });
    await outcome.rollback();
    expect(check).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it('asks for the state when a call is still running at the commit', async () => {
    let fail: (error: Error) => void = () => {};
    const check = vi.fn(() => {
      fail(driver('23514'));
      return Promise.reject(prisma('25P02', 'postgres'));
    });
    const commit = vi.fn(() => Promise.resolve());
    const outcome = transactionOutcome(check, commit, () => Promise.resolve());
    const source = outcome.observe({
      ...new MemoryAdapter().createDataSource('Row'),
      create: (_data: Record<string, unknown>) =>
        new Promise<never>((_resolve, reject) => (fail = reject)),
    });
    const running = source.create({ id: 'i' }).catch(() => 'failed');
    await expect(outcome.commit()).rejects.toMatchObject({ reason: 'failed-statement' });
    expect(await running).toBe('failed');
    expect(commit).not.toHaveBeenCalled();
  });

  it.each([1, 2, 9, 20])('refuses when statement %i of a running call fails', async (last) => {
    let fail: (error: Error) => void = () => {};
    let asked = 0;
    const commit = vi.fn(() => Promise.resolve());
    const outcome = transactionOutcome(
      () => {
        asked += 1;
        if (asked < last) return Promise.resolve();
        fail(driver('57014'));
        return Promise.reject(prisma('25P02', 'postgres'));
      },
      commit,
      () => Promise.resolve(),
    );
    const source = outcome.observe({
      ...new MemoryAdapter().createDataSource('Row'),
      create: (_data: Record<string, unknown>) =>
        new Promise<never>((_resolve, reject) => (fail = reject)),
    });
    void source.create({ id: 'i' }).catch(() => {});
    await expect(outcome.commit()).rejects.toMatchObject({ reason: 'failed-statement' });
    expect(commit).not.toHaveBeenCalled();
  });

  it('asks again when a call failed while the state was being read', async () => {
    let fail: (error: Error) => void = () => {};
    let asked = 0;
    const commit = vi.fn(() => Promise.resolve());
    const outcome = transactionOutcome(
      async () => {
        asked += 1;
        if (asked > 1) throw prisma('25P02', 'postgres');
        // The statement fails behind this answer, and its call settles before it arrives.
        fail(driver('57014'));
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
      commit,
      () => Promise.resolve(),
    );
    const source = outcome.observe({
      ...new MemoryAdapter().createDataSource('Row'),
      create: (_data: Record<string, unknown>) =>
        new Promise<never>((_resolve, reject) => (fail = reject)),
    });
    void source.create({ id: 'i' }).catch(() => {});
    await expect(outcome.commit()).rejects.toMatchObject({ reason: 'failed-statement' });
    expect(asked).toBe(2);
    expect(commit).not.toHaveBeenCalled();
  });

  it('commits after 64 answers when a call never settles', async () => {
    const check = vi.fn(() => Promise.resolve());
    const commit = vi.fn(() => Promise.resolve());
    const outcome = transactionOutcome(check, commit, () => Promise.resolve());
    const source = outcome.observe({
      ...new MemoryAdapter().createDataSource('Row'),
      create: (_data: Record<string, unknown>) => new Promise<never>(() => {}),
    });
    void source.create({ id: 'i' });
    await outcome.commit();
    expect(check).toHaveBeenCalledTimes(64);
    expect(commit).toHaveBeenCalledOnce();
  });

  describe('when an error can end the transaction', () => {
    const guard = (create: (data: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
      const commit = vi.fn(() => Promise.resolve());
      const rollback = vi.fn(() => Promise.resolve());
      const outcome = transactionOutcome(undefined, commit, rollback, endsMysqlTransaction);
      const source = outcome.observe({ ...new MemoryAdapter().createDataSource('Row'), create });
      return { commit, rollback, outcome, source };
    };
    const ended = { name: 'TransactionRollbackOnlyError', reason: 'failed-statement' };

    it.each([
      ['mysql2', driver('ER_LOCK_DEADLOCK')],
      ['Prisma', prisma('1213', 'mysql')],
      ['mysql2 with a full lock table', driver('ER_LOCK_TABLE_FULL')],
      ['Prisma with a full lock table', prisma('1206', 'mysql')],
    ])('refuses later calls and the commit after a deadlock through %s', async (_label, error) => {
      const create = vi.fn(() => Promise.reject(error));
      const { commit, rollback, outcome, source } = guard(create);
      await expect(source.create({ id: 'a' })).rejects.toBe(error);
      await expect(source.create({ id: 'b' })).rejects.toMatchObject(ended);
      await expect(source.findById('a')).rejects.toMatchObject(ended);
      await expect(outcome.commit()).rejects.toMatchObject(ended);
      expect(create).toHaveBeenCalledOnce();
      expect(rollback).toHaveBeenCalledOnce();
      expect(commit).not.toHaveBeenCalled();
    });

    it.each([
      ['a lock wait timeout', driver('ER_LOCK_WAIT_TIMEOUT')],
      ['a lock wait timeout through Prisma', prisma('1205', 'mysql')],
      ['the number of a deadlock without its driver', driver('1213')],
    ])('goes on after %s', async (_label, error) => {
      expect(endsMysqlTransaction(error)).toBe(false);
      const create = vi.fn((data: Record<string, unknown>) =>
        data['id'] === 'a' ? Promise.reject(error) : Promise.resolve(data),
      );
      const { commit, outcome, source } = guard(create);
      await expect(source.create({ id: 'a' })).rejects.toBe(error);
      expect(await source.create({ id: 'b' })).toEqual({ id: 'b' });
      await outcome.commit();
      expect(commit).toHaveBeenCalledOnce();
    });

    it('runs calls one at a time and waits for them before the commit', async () => {
      const log: string[] = [];
      const { commit, outcome, source } = guard(async (data) => {
        log.push(`start ${String(data['id'])}`);
        await new Promise((resolve) => setTimeout(resolve, 0));
        log.push(`end ${String(data['id'])}`);
        return data;
      });
      commit.mockImplementation(() => Promise.resolve(void log.push('commit')));
      void source.create({ id: 'a' });
      void source.create({ id: 'b' });
      await outcome.commit();
      expect(log).toEqual(['start a', 'end a', 'start b', 'end b', 'commit']);
    });

    it.each([
      ['opens', false],
      ['cannot open', true],
    ])('%s a new transaction once, before the failed call rejects', async (_label, fails) => {
      const log: string[] = [];
      const error = driver('ER_LOCK_DEADLOCK');
      const outcome = transactionOutcome(
        undefined,
        () => Promise.resolve(void log.push('commit')),
        () => Promise.resolve(void log.push('rollback')),
        endsMysqlTransaction,
        () => {
          log.push('restart');
          return fails ? Promise.reject(new Error('connection closed')) : Promise.resolve();
        },
      );
      const source = outcome.observe({
        ...new MemoryAdapter().createDataSource('Row'),
        create: (data) => Promise.reject(data['id'] === 'a' ? new Error('other') : error),
      });
      await expect(source.create({ id: 'a' })).rejects.toThrow('other');
      expect(log).toEqual([]);
      const caught = await source.create({ id: 'b' }).catch((reason: unknown) => {
        log.push('caught');
        return reason;
      });
      expect(caught).toBe(error);
      await expect(source.create({ id: 'c' })).rejects.toMatchObject(ended);
      await expect(outcome.commit()).rejects.toMatchObject(ended);
      expect(log).toEqual(['restart', 'caught', 'rollback']);
    });

    it('opens none once the rollback began, and rolls back after one that is opening', async () => {
      for (const late of [false, true]) {
        const log: string[] = [];
        let fail: () => void = () => {};
        let opened: () => void = () => {};
        const outcome = transactionOutcome(
          undefined,
          () => Promise.resolve(),
          () => Promise.resolve(void log.push('rollback')),
          endsMysqlTransaction,
          () => {
            log.push('restart');
            return new Promise((resolve) => (opened = resolve));
          },
        );
        const source = outcome.observe<IDataSource>({
          ...new MemoryAdapter().createDataSource('Row'),
          create: () =>
            new Promise((_resolve, reject) => (fail = () => reject(driver('ER_LOCK_DEADLOCK')))),
        });
        const call = source.create({ id: 'a' }).catch(() => {});
        await nextTurn();
        if (late) fail();
        await nextTurn();
        const rolledBack = outcome.rollback();
        await nextTurn();
        expect(log).toEqual([late ? 'restart' : 'rollback']);
        if (late) opened();
        else fail();
        await Promise.all([call, rolledBack]);
        expect(log).toEqual(late ? ['restart', 'rollback'] : ['rollback']);
      }
    });

    it('keeps its refusal when the rollback fails too', async () => {
      const { rollback, outcome, source } = guard(() => Promise.reject(driver('ER_LOCK_DEADLOCK')));
      rollback.mockRejectedValue(new Error('connection closed'));
      await expect(source.create({ id: 'a' })).rejects.toThrow();
      await expect(outcome.commit()).rejects.toMatchObject(ended);
    });

    it('runs a call made from inside another one within it', async () => {
      const log: string[] = [];
      const shared = createAsyncContext<never>();
      const other = guard((data) => first.source.create(data));
      const first = guard(async (data) => {
        const id = String(data['id']);
        log.push(`start ${id}`);
        await Promise.resolve();
        // Two calls from inside: they still wait for each other.
        if (id.length < 3) {
          await Promise.all([
            first.source.create({ id: `${id}1` }),
            other.source.create({ id: `${id}2` }),
          ]);
        }
        log.push(`end ${id}`);
        return data;
      });
      first.outcome[CALL_CONTEXT](shared);
      other.outcome[CALL_CONTEXT](shared);
      await Promise.all([first.source.create({ id: 'aa' }), first.source.create({ id: 'bbb' })]);
      await first.outcome.commit();
      expect(log).toEqual([
        ...['start aa', 'start aa1', 'end aa1', 'start aa2', 'end aa2', 'end aa'],
        ...['start bbb', 'end bbb'],
      ]);
    });

    it('waits for a call that outlives the one it was made from', async () => {
      const log: string[] = [];
      const { outcome, source } = guard(async (data) => {
        const id = String(data['id']);
        if (id === 'a') void source.create({ id: 'inside' });
        await new Promise((resolve) => setTimeout(resolve, 0));
        log.push(id);
        return data;
      });
      outcome[CALL_CONTEXT](createAsyncContext());
      await source.create({ id: 'a' });
      await source.create({ id: 'b' });
      await outcome.commit();
      expect(log).toEqual(['a', 'inside', 'b']);
    });

    it('does not keep a finished call for a call it scheduled', async () => {
      const shared = createAsyncContext<{ parent?: unknown }>();
      const parents: unknown[] = [];
      let later: Promise<unknown> | undefined;
      const { outcome, source } = guard((data) => {
        parents.push(shared.get()?.parent);
        if (data['id'] === 'a') {
          later = new Promise((resolve) => setTimeout(resolve, 5)).then(() =>
            source.create({ id: 'b' }),
          );
        }
        return Promise.resolve(data);
      });
      outcome[CALL_CONTEXT](shared as never);
      await source.create({ id: 'a' });
      await later;
      await outcome.commit();
      expect(parents).toEqual([undefined, undefined]);
    });

    it('sends nothing for a call whose turn comes after the rollback', async () => {
      const create = vi.fn(async (data: Record<string, unknown>) => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        return data;
      });
      const { outcome, source } = guard(create);
      const first = source.create({ id: 'a' });
      const second = source.create({ id: 'b' });
      await Promise.resolve();
      await outcome.rollback();
      expect(await first).toEqual({ id: 'a' });
      await expect(second).rejects.toThrow('The transaction has finished');
      expect(create).toHaveBeenCalledOnce();
    });
  });

  it('does not count a call that has finished', async () => {
    const check = vi.fn(() => Promise.resolve());
    const outcome = transactionOutcome(
      check,
      () => Promise.resolve(),
      () => Promise.resolve(),
    );
    await outcome.observe(new MemoryAdapter().createDataSource('Row')).create({ id: 'i' });
    await outcome.commit();
    expect(check).not.toHaveBeenCalled();
  });

  it.each([undefined, driver('08006')])(
    'lets the commit report its own outcome after a probe returning %j',
    async (error) => {
      const check = vi.fn(() => (error === undefined ? Promise.resolve() : Promise.reject(error)));
      const commit = vi.fn(() => Promise.resolve());
      const rollback = vi.fn(() => Promise.resolve());
      const outcome = transactionOutcome(check, commit, rollback);
      outcome.mark();
      await Promise.all([outcome.commit(), outcome.commit()]);
      expect(check).toHaveBeenCalledOnce();
      expect(commit).toHaveBeenCalledOnce();
      expect(rollback).not.toHaveBeenCalled();
    },
  );
});

it.each([
  ['drizzle', driver('23514', 'new row for relation "rows" violates check constraint "rank_ok"')],
  ['drizzle', driver('ER_CHECK_CONSTRAINT_VIOLATED', "Check constraint 'rank_ok' is violated.")],
  ['prisma', prisma('3819', 'mysql', "Check constraint 'rank_ok' is violated.")],
  ['prisma', prisma('4025', 'mysql', 'CONSTRAINT `rank_ok` failed for `db`.`rows`')],
  ['drizzle', driver('ERR_SQLITE_ERROR', 'CHECK constraint failed: rank_ok')],
  ['custom', new Error('D1_ERROR: CHECK constraint failed: rank_ok: SQLITE_CONSTRAINT')],
] as const)('keeps the constraint name in the logged cause (%s %#)', (adapter, error) => {
  const clean = scrubDriverError(error) as Error;
  expect(clean.message).toMatch(/CHECK constraint failed: rank_ok$/);
  expect(clean).not.toHaveProperty('detail');
  expect(classifyDriverError(clean, adapter)).toBe('check');
});

it('gives a Prisma transaction no statement hook, which schema isolation looks for', async () => {
  const adapter = new PrismaAdapter({
    provider: 'postgresql',
    prismaClient: {
      $connect: () => Promise.resolve(),
      $disconnect: () => Promise.resolve(),
      $transaction: <T>(work: (tx: object) => Promise<T>) => work({ $queryRawUnsafe: vi.fn() }),
      $queryRawUnsafe: vi.fn(),
    },
  });
  await adapter.connect();
  const tx = await adapter.beginTransaction();
  expect(TRANSACTION_STATEMENT in tx).toBe(false);
  await expect(runTransactionStatement(tx, 'select 1')).rejects.toThrow(/Drizzle on PostgreSQL/);
  await tx.rollback();
  await adapter.disconnect();
});

it.each([
  { provider: 'postgresql', probes: true },
  { provider: 'cockroachdb', probes: true },
  { provider: undefined, probes: true },
  { provider: 'mysql', probes: false },
  { provider: 'sqlite', probes: false },
] as const)(
  'applies the Prisma probe only to eligible connectors ($provider)',
  async ({ provider, probes }) => {
    const findMany = vi.fn(() => Promise.reject(driver('23514')));
    const query = vi.fn(() => Promise.reject(prisma('25P02', 'postgres')));
    const client = {
      $connect: () => Promise.resolve(),
      $disconnect: () => Promise.resolve(),
      $transaction: <T>(work: (tx: object) => Promise<T>) =>
        work({ row: { findMany }, $queryRawUnsafe: query }),
      $queryRawUnsafe: vi.fn(),
    };
    const adapter = new PrismaAdapter({
      prismaClient: client,
      ...(provider === undefined ? {} : { provider }),
    });
    await adapter.connect();
    const tx = await adapter.beginTransaction();
    try {
      await expect(
        tx.createDataSource('Row').findAll({
          offset: 0,
          limit: 1,
          where: {},
          orderBy: {},
          select: [],
        }),
      ).rejects.toHaveProperty('code', '23514');
      if (probes) {
        await expect(tx.commit()).rejects.toMatchObject({ reason: 'failed-statement' });
        expect(query).toHaveBeenCalledExactlyOnceWith('select 1');
      } else {
        await tx.commit();
        expect(query).not.toHaveBeenCalled();
      }
      expect(client.$queryRawUnsafe).not.toHaveBeenCalled();
    } finally {
      await tx.rollback().catch(() => {});
      await adapter.disconnect();
    }
  },
);
