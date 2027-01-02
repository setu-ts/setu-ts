import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { ErrorResponse } from '@azure/cosmos';
import { httpStatusHintOf, retryHintOf, withHttpStatusHint, withRetryHint } from '@setu-ts/common';
import type { IDatabaseAdapter, IDataSource } from '@setu-ts/common';
import type { DatabaseAdapterType } from '../../src/interfaces/index.ts';
import { DatabaseService } from '../../src/services/database-service.ts';
import {
  DatabaseTimeoutError,
  DatabaseUnavailableError,
  ForeignKeyViolationError,
  NotNullViolationError,
  SerializationConflictError,
} from '../../src/errors.ts';

const source: IDataSource = {
  findAll: () => Promise.resolve([]),
  findById: () => Promise.resolve(null),
  create: (data) => Promise.resolve(data),
  update: (_id, data) => Promise.resolve(data),
  delete: () => Promise.resolve(false),
  count: () => Promise.resolve(0),
};

function service(
  commitError?: unknown,
  backend: DatabaseAdapterType = 'custom',
  dataSource = source,
): DatabaseService {
  const adapter: IDatabaseAdapter = {
    connect: () => Promise.resolve(),
    disconnect: () => Promise.resolve(),
    isReady: () => true,
    createDataSource: () => dataSource,
    rawQuery: () => Promise.resolve([]),
    beginTransaction: () =>
      Promise.resolve({
        createDataSource: () => source,
        commit: () => (commitError === undefined ? Promise.resolve() : Promise.reject(commitError)),
        rollback: () => Promise.resolve(),
      }),
  };
  return new DatabaseService(adapter, () => dataSource, backend);
}

const adapterCause = (kind: string, originalCode?: string) => ({
  code: 'P2010',
  meta: {
    driverAdapterError: {
      cause: { kind, ...(originalCode === undefined ? {} : { originalCode }) },
    },
  },
});

/** The database-only signal vocabulary at the transaction-work boundary. */
const IN: readonly (readonly [string, unknown, number])[] = [
  [
    'Mongo numeric code beside conflict label',
    { name: 'MongoServerError', code: 112, errorLabels: ['TransientTransactionError'] },
    409,
  ],
  ['Mongo name beside errno', { name: 'MongoNetworkError', code: 'ECONNRESET' }, 504],
  ['SQLSTATE beside generic timeout name', { name: 'TimeoutError', code: '40001' }, 409],
  ...['40001', '40P01', '55P03', 'P2034', 'ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT'].map(
    (code) => [code, { code }, 409] as const,
  ),
  ['08006', { code: '08006' }, 504],
  ...[
    '57P01',
    '57P03',
    '53300',
    'P1001',
    'P2028',
    'P2037',
    'ER_SERVER_SHUTDOWN',
    'ER_CON_COUNT_ERROR',
    'ER_TOO_MANY_USER_CONNECTIONS',
    'SQLITE_BUSY',
  ].map((code) => [code, { code }, 503] as const),
  ...['08007', 'P1017', 'P1008', 'PROTOCOL_CONNECTION_LOST'].map(
    (code) => [code, { code }, 504] as const,
  ),
  ...[
    '23505',
    'P2002',
    'ER_DUP_ENTRY',
    '23503',
    '23001',
    'P2003',
    'ER_NO_REFERENCED_ROW_2',
    'ER_ROW_IS_REFERENCED_2',
  ].map((code) => [code, { code }, 409] as const),
  ...['23502', 'P2011', 'ER_BAD_NULL_ERROR', 'ER_NO_DEFAULT_FOR_FIELD'].map(
    (code) => [code, { code }, 400] as const,
  ),
  ...(
    [
      'UniqueConstraintViolation',
      'TransactionWriteConflict',
      'ForeignKeyConstraintViolation',
      'RestrictViolation',
    ] as const
  ).map((kind) => [kind, adapterCause(kind), 409] as const),
  ['NullConstraintViolation', adapterCause('NullConstraintViolation'), 400],
  ...['ConnectionClosed', 'SocketTimeout'].map((kind) => [kind, adapterCause(kind), 504] as const),
  ...['DatabaseNotReachable', 'TooManyConnections'].map(
    (kind) => [kind, adapterCause(kind), 503] as const,
  ),
  ...['45028', '45013', '1053'].map(
    (code) => ['mariadb ' + code, adapterCause('mysql', code), 503] as const,
  ),
  ['mariadb closed', adapterCause('mysql', '45009'), 504],
  ['mariadb lock', adapterCause('mysql', '1205'), 409],
  ['Mongo label', { errorLabels: ['TransientTransactionError'] }, 409],
  ['Dynamo name', { name: 'TransactionConflictException' }, 409],
  ...['MongoPoolClearedError', 'MongoServerSelectionError', 'MongoWaitQueueTimeoutError'].map(
    (name) => [name, { name }, 503] as const,
  ),
  ...['MongoNetworkError', 'MongoNetworkTimeoutError', 'MongoOperationTimeoutError'].map(
    (name) => [name, { name }, 504] as const,
  ),
  ['pg pool', new Error('timeout exceeded when trying to connect'), 503],
  ['pg handshake', new Error('Connection terminated due to connection timeout'), 503],
  ['pg query', new Error('Query read timeout'), 504],
  ['pg lost', new Error('Connection terminated unexpectedly'), 504],
  ...[
    "Can't add new command when connection is in closed state",
    'Client has encountered a connection error and is not queryable',
    'Client was closed and is not queryable',
  ].map((message) => [message, new Error(message), 503] as const),
  ...['', 'D1_ERROR: '].flatMap((prefix) => [
    [prefix + 'unique', new Error(prefix + 'UNIQUE constraint failed: t.id'), 409] as const,
    [prefix + 'FK', new Error(prefix + 'FOREIGN KEY constraint failed'), 409] as const,
    [
      prefix + 'not null',
      Object.assign(new Error(prefix + 'NOT NULL constraint failed: t.value'), {
        code: 'ERR_SQLITE_ERROR',
      }),
      400,
    ] as const,
  ]),
];

describe('transaction work classification', () => {
  it('Mongo UnknownTransactionCommitResult keeps the original even beside a conflict label', async () => {
    const error = {
      name: 'MongoServerError',
      code: 112,
      errorLabels: ['TransientTransactionError', 'UnknownTransactionCommitResult'],
    };
    await expect(service(error, 'mongodb').transaction(() => Promise.resolve())).rejects.toBe(
      error,
    );
    await expect(
      service({ ...error, errorLabels: ['TransientTransactionError'] }, 'mongodb').transaction(() =>
        Promise.resolve(),
      ),
    ).rejects.toBeInstanceOf(SerializationConflictError);
  });
  for (const error of [
    { name: 'MongoWriteConcernError', code: 64 },
    { name: 'MongoWriteConcernError', errorLabels: ['UnknownTransactionCommitResult'] },
    { name: 'MongoServerError', code: 11601 },
  ]) {
    it(`a MongoDB commit nobody confirmed answers 504: ${JSON.stringify(error)}`, async () => {
      const thrown = await service(error, 'mongodb')
        .transaction(() => Promise.resolve())
        .catch((value: unknown) => value);
      expect(thrown).toMatchObject({
        name: 'DatabaseTimeoutError',
        reason: 'unconfirmed',
        message: 'The database did not confirm the call; the outcome is unknown.',
      });
      expect(httpStatusHintOf(thrown)).toMatchObject({
        status: 504,
        detail: 'The database did not confirm the call.',
        problem: { type: 'https://setu-ts.dev/errors/database-unconfirmed' },
      });
    });
  }
  it('a Bigtable commit ABORTED is a verdict while UNAVAILABLE has an unknown outcome', async () => {
    await expect(
      service({ code: 10 }, 'bigtable').transaction(() => Promise.resolve()),
    ).rejects.toBeInstanceOf(SerializationConflictError);
    const thrown = await service({ code: 14 }, 'bigtable')
      .transaction(() => Promise.resolve())
      .catch((value: unknown) => value);
    expect(thrown).toMatchObject({ name: 'DatabaseTimeoutError', reason: 'unconfirmed' });
    expect(httpStatusHintOf(thrown)?.status).toBe(504);
  });
  it('ignores deeper signals and reasons even when the thrown error has its own database name', async () => {
    const error = Object.assign(new Error('driver', { cause: { code: '40001' } }), {
      name: 'MongoNetworkError',
    });
    const result = await service(undefined, 'mongodb')
      .transaction(() => Promise.reject(error))
      .catch((value: unknown) => value);
    expect(httpStatusHintOf(result)?.status).toBe(504);
    const conflict = Object.assign(new Error('driver', { cause: { code: '55P03' } }), {
      code: '40001',
    });
    const refused = await service()
      .transaction(() => Promise.reject(conflict))
      .catch((value: unknown) => value);
    expect(refused).toHaveProperty('reason', 'write-conflict');
  });
  it('constructs each reason from the raw signal before diagnostic scrubbing', async () => {
    for (const [input, reason, slug] of [
      [
        new Error('timeout exceeded when trying to connect'),
        'pool-saturated',
        'database-pool-saturated',
      ],
      [adapterCause('mysql', '45028'), 'unreachable', 'database-unavailable'],
      [adapterCause('ConnectionClosed'), 'connection-lost', 'database-connection-lost'],
      [{ name: 'TimeoutError', code: 'ECONNRESET' }, 'connection-lost', 'database-connection-lost'],
      [{ code: 'P1008' }, 'bound', 'database-timeout'],
      [{ code: '40001' }, 'write-conflict', 'write-conflict'],
      [{ code: '55P03' }, 'lock-timeout', 'lock-timeout'],
    ] as const) {
      const adapter: IDatabaseAdapter = {
        connect: () => Promise.resolve(),
        disconnect: () => Promise.resolve(),
        isReady: () => true,
        createDataSource: () => source,
        rawQuery: () => Promise.reject(input),
        beginTransaction: () => Promise.reject(input),
      };
      const db = new DatabaseService(adapter, () => source, 'custom');
      for (const call of [
        () => db.query('select'),
        () => db.transaction(() => Promise.resolve()),
      ]) {
        const error = await call().catch((value: unknown) => value);
        expect(error).toHaveProperty('reason', reason);
        expect(httpStatusHintOf(error)?.problem?.type).toBe(`https://setu-ts.dev/errors/${slug}`);
      }
    }
  });
  it('preserves classified errors and keeps the entity on constraint refusals', async () => {
    for (const ErrorClass of [ForeignKeyViolationError, NotNullViolationError]) {
      const original = new ErrorClass('fixed', { cause: { code: '40001' } });
      await expect(service().transaction(() => Promise.reject(original))).rejects.toBe(original);
      const code = ErrorClass === ForeignKeyViolationError ? '23503' : '23502';
      const adapter: IDatabaseAdapter = {
        connect: () => Promise.resolve(),
        disconnect: () => Promise.resolve(),
        isReady: () => true,
        createDataSource: () => source,
        rawQuery: () => Promise.resolve([]),
        beginTransaction: () => Promise.reject(new Error('unused')),
      };
      const db = new DatabaseService(
        adapter,
        () => ({ ...source, create: () => Promise.reject({ code }) }),
        'custom',
      );
      const thrown = await db
        .getRepository('Account')
        .create({ id: 'private' })
        .catch((value: unknown) => value);
      expect(thrown).toBeInstanceOf(ErrorClass);
      expect(thrown).toHaveProperty('entity', 'Account');
    }
    for (const original of [
      new DatabaseTimeoutError('fixed'),
      new DatabaseUnavailableError('fixed'),
      new SerializationConflictError('fixed'),
    ]) {
      await expect(service(original).transaction(() => Promise.resolve())).rejects.toBe(original);
    }
  });
  for (const [label, error, status] of IN) {
    it(`in: ${label}, direct and Drizzle query wrapper`, async () => {
      for (const rejection of [
        error,
        Object.assign(new Error('Failed query', { cause: error }), {
          query: 'select 1',
          params: [],
        }),
      ]) {
        const thrown = await service()
          .transaction(() => Promise.reject(rejection))
          .catch((value: unknown) => value);
        expect(thrown).not.toBe(rejection);
        expect(httpStatusHintOf(thrown)?.status).toBe(status);
      }
    });
  }
  const hintedQuery = withHttpStatusHint(
    new Error('Application refusal', {
      cause: new DrizzleQueryError(
        'insert into accounts values ($1)',
        ['bound-secret'],
        new Error('driver'),
      ),
    }),
    { status: 422, title: 'Application', detail: 'Application refusal.' },
  );
  const OUT: readonly (readonly [string, unknown, DatabaseAdapterType?])[] = [
    ['hinted app error with a private Drizzle cause', hintedQuery],
    ...[
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EPIPE',
    ].map((code) => [code, { code }] as const),
    ...[
      'ECONNREFUSED',
      'ECONNRESET',
      'ETIMEDOUT',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ENOTFOUND',
      'EAI_AGAIN',
      'EPIPE',
    ].flatMap((code) =>
      ['connect', 'getaddrinfo', 'read', 'write'].map(
        (syscall) => [`${code} at ${syscall}`, { code, syscall }] as const,
      ),
    ),
    ...['TimeoutError', 'NetworkingError'].map((name) => [name, { name }] as const),
    ['smithy code', { name: 'TimeoutError', code: 'ECONNRESET' }],
    ['Cosmos timeout', { code: 'TimeoutError', name: 'TimeoutError' }, 'cosmos'],
    ...[4, 10, 14].map((code) => ['gRPC ' + code, { code }, 'bigtable'] as const),
    ...[409, 429, 449, 503].map((code) => ['Cosmos ' + code, { code }, 'cosmos'] as const),
    ['Mongo numeric', { code: 11000 }, 'mongodb'],
    ['Mongo primary verdict', { code: 10107 }, 'mongodb'],
    ['bare mariadb', { code: '1205' }],
    ['app cause', new Error('application', { cause: { code: '40001' } })],
    [
      'app status',
      withHttpStatusHint(new Error('application', { cause: { code: '40001' } }), {
        status: 422,
        title: 'Application',
        detail: 'Application refusal.',
      }),
    ],
    ['lookalike wrapper', { query: 'select', params: [], cause: { code: '40001' } }],
    [
      'wrong params',
      Object.assign(new Error('application', { cause: { code: '40001' } }), {
        query: 'select',
        params: {},
      }),
    ],
    ['raw value', { code: '22001' }],
    [
      'hostile wrapper',
      new Proxy(
        {},
        {
          get() {
            throw new Error('hostile');
          },
        },
      ),
    ],
    ['unknown', new Error('application')],
  ];
  for (const [label, error, backend] of OUT) {
    it(`out: ${label} stays itself`, async () => {
      await expect(
        service(undefined, backend).transaction(() => Promise.reject(error)),
      ).rejects.toBe(error);
      if (error === hintedQuery) {
        expect(hintedQuery.cause).not.toHaveProperty('params');
        expect((hintedQuery.cause as Error).message).toBe(
          'Failed query: insert into accounts values ($1)',
        );
        expect((hintedQuery.cause as Error).stack).not.toContain('bound-secret');
        expect(JSON.stringify(hintedQuery)).not.toContain('bound-secret');
        expect(httpStatusHintOf(hintedQuery)?.status).toBe(422);
      }
    });
  }
  for (const [label, error, status] of IN.filter(
    ([, , status]) => status === 409 || status === 400,
  )) {
    it(`commit verdict: ${label}`, async () => {
      const thrown = await service(error)
        .transaction(() => Promise.resolve())
        .catch((value: unknown) => value);
      expect(httpStatusHintOf(thrown)?.status).toBe(status);
    });
  }
  it.each(['EHOSTUNREACH', 'ENETUNREACH'])(
    'distinguishes %s during a commit from failure to connect',
    async (code) => {
      for (const syscall of ['read', 'write', 'connect']) {
        const thrown: unknown = await service({ code, syscall })
          .transaction(() => Promise.resolve())
          .catch((value: unknown) => value);
        if (syscall === 'connect') {
          expect(thrown).toBeInstanceOf(DatabaseUnavailableError);
          expect(httpStatusHintOf(thrown)?.status).toBe(503);
        } else {
          expect(thrown).toBeInstanceOf(DatabaseTimeoutError);
          expect(thrown).toMatchObject({ reason: 'unconfirmed' });
          expect(httpStatusHintOf(thrown)?.status).toBe(504);
        }
      }
    },
  );
  it.each(['08006', '08007'])(
    'a commit that fails with SQLSTATE %s gives the same unconfirmed timeout as a statement',
    async (code) => {
      const error = { code };
      const thrown = await service(error)
        .transaction(() => Promise.resolve())
        .catch((value: unknown) => value);
      expect(thrown).toMatchObject({
        name: 'DatabaseTimeoutError',
        reason: 'unconfirmed',
        message: 'The database did not confirm the call; the outcome is unknown.',
      });
      expect(httpStatusHintOf(thrown)).toMatchObject({
        status: 504,
        detail: 'The database did not confirm the call.',
        problem: { type: 'https://setu-ts.dev/errors/database-unconfirmed' },
      });
    },
  );
  for (const error of [
    { code: 'ECONNRESET' },
    { code: 'P1017' },
    { code: '53300' },
    { code: '40001', errorLabels: ['UnknownTransactionCommitResult'] },
    { code: '23503', cause: { errorLabels: ['UnknownTransactionCommitResult'] } },
  ]) {
    it(`commit unknown outcome stays itself: ${JSON.stringify(error)}`, async () => {
      await expect(service(error).transaction(() => Promise.resolve())).rejects.toBe(error);
    });
  }
});

describe('a tagged driver error that the scrub replaces keeps its status', () => {
  const tagged = (): Error =>
    withHttpStatusHint(
      Object.assign(new Error('invalid input syntax for type integer: "tagged-secret"'), {
        code: '22P02',
      }),
      { status: 400, title: 'Bad Request', detail: 'The value is not a number.' },
    );
  const check = (thrown: unknown): void => {
    expect(httpStatusHintOf(thrown)?.status).toBe(400);
    expect((thrown as Error).message).not.toContain('tagged-secret');
    expect(String((thrown as Error).stack)).not.toContain('tagged-secret');
  };
  it('from transaction work', async () => {
    const thrown = await service()
      .transaction(() => Promise.reject(tagged()))
      .catch((error: unknown) => error);
    check(thrown);
  });
  it('from commit', async () => {
    const thrown = await service(tagged())
      .transaction(() => Promise.resolve())
      .catch((error: unknown) => error);
    check(thrown);
  });
  it('from a repository call', async () => {
    const failing: IDataSource = { ...source, findAll: () => Promise.reject(tagged()) };
    const adapter: IDatabaseAdapter = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      createDataSource: () => failing,
      rawQuery: () => Promise.resolve([]),
      beginTransaction: () => Promise.reject(new Error('unused')),
    };
    const thrown = await new DatabaseService(adapter, () => failing, 'custom')
      .getRepository('Item')
      .findAll()
      .catch((error: unknown) => error);
    check(thrown);
  });
});

describe('an HTTP-layer error under a Drizzle wrapper is not classified', () => {
  it('a wrapped cause with a numeric statusCode stays unclassified', async () => {
    for (const cause of [
      Object.assign(new Error('NOT NULL constraint failed: items.name'), { statusCode: 503 }),
      Object.assign(new Error('upstream'), { statusCode: 503, code: '23503' }),
    ]) {
      const wrapped = new DrizzleQueryError('insert into items values ($1)', ['v'], cause);
      const thrown = await service()
        .transaction(() => Promise.reject(wrapped))
        .catch((error: unknown) => error);
      expect(httpStatusHintOf(thrown)).toBeUndefined();
    }
  });
  it('the same causes without statusCode are classified', async () => {
    for (const [cause, status] of [
      [new Error('NOT NULL constraint failed: items.name'), 400],
      [Object.assign(new Error('fk'), { code: '23503' }), 409],
    ] as const) {
      const wrapped = new DrizzleQueryError('insert into items values ($1)', ['v'], cause);
      const thrown = await service()
        .transaction(() => Promise.reject(wrapped))
        .catch((error: unknown) => error);
      expect(httpStatusHintOf(thrown)?.status).toBe(status);
    }
  });
});

describe("mysql2's pool refusal texts on an application's own error", () => {
  class NoSeatsError extends Error {}

  it.each(['Queue limit reached.', 'No connections available.'])(
    'an application error saying "%s" reaches the caller as itself',
    async (message) => {
      const error = new NoSeatsError(message);
      await expect(
        service(undefined, 'drizzle').transaction(() => Promise.reject(error)),
      ).rejects.toBe(error);
    },
  );

  it('the coded refusal is still an outage', async () => {
    const error = Object.assign(new Error('Queue limit reached.'), { code: 'POOL_ENQUEUELIMIT' });
    const thrown = await service(undefined, 'drizzle')
      .transaction(() => Promise.reject(error))
      .catch((caught: unknown) => caught);
    expect(httpStatusHintOf(thrown)?.status).toBe(503);
  });

  // A Drizzle custom column's converter throws from inside the repository call.
  it.each(['Queue limit reached.', 'No connections available.'])(
    'a repository call that throws "%s" reaches the caller as itself, in a transaction or not',
    async (message) => {
      const error = new NoSeatsError(message);
      const failing: IDataSource = { ...source, findAll: () => Promise.reject(error) };
      const adapter: IDatabaseAdapter = {
        connect: () => Promise.resolve(),
        disconnect: () => Promise.resolve(),
        isReady: () => true,
        createDataSource: () => failing,
        rawQuery: () => Promise.resolve([]),
        beginTransaction: () =>
          Promise.resolve({
            createDataSource: () => failing,
            commit: () => Promise.resolve(),
            rollback: () => Promise.resolve(),
          }),
      };
      const database = new DatabaseService(adapter, () => failing, 'drizzle');
      await expect(database.getRepository('Item').findAll()).rejects.toBe(error);
      await expect(database.transaction((uow) => uow.getRepository('Item').findAll())).rejects.toBe(
        error,
      );
    },
  );
});

describe('a real Cosmos SDK error keeps its classification', () => {
  const cosmosError = (code: number): Error =>
    Object.assign(new ErrorResponse('Request rate is large'), {
      code,
      headers: { 'x-ms-activity-id': 'activity' },
      activityId: 'activity',
      substatus: 0,
    });
  it('carries no statusCode, so the HTTP-layer rule never reads it', () => {
    expect(cosmosError(449)).not.toHaveProperty('statusCode');
  });
  it('thrown from transaction work stays itself, as numeric codes are not read there', async () => {
    const error = cosmosError(449);
    await expect(
      service(undefined, 'cosmos').transaction(() => Promise.reject(error)),
    ).rejects.toBe(error);
  });
  it('from a unit-of-work repository call is still a write conflict', async () => {
    const failing: IDataSource = { ...source, findAll: () => Promise.reject(cosmosError(449)) };
    const adapter: IDatabaseAdapter = {
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      isReady: () => true,
      createDataSource: () => failing,
      rawQuery: () => Promise.resolve([]),
      beginTransaction: () =>
        Promise.resolve({
          createDataSource: () => failing,
          commit: () => Promise.resolve(),
          rollback: () => Promise.resolve(),
        }),
    };
    const thrown = await new DatabaseService(adapter, () => failing, 'cosmos')
      .transaction((uow) => uow.getRepository('Item').findAll())
      .catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(SerializationConflictError);
    expect(httpStatusHintOf(thrown)?.status).toBe(409);
  });
});

it.each([
  ['read', DatabaseTimeoutError, 'connection-lost'],
  ['connect', DatabaseUnavailableError, 'unreachable'],
] as const)(
  'keeps the driver decision for a direct updateWhere reset at %s',
  async (syscall, ErrorClass, reason) => {
    const driver = withRetryHint(
      Object.assign(new Error('socket'), {
        code: 'ECONNRESET',
        syscall,
        status: 418,
      }),
      { retryable: false },
    );
    const outer = new Error('outer', { cause: driver });
    const db = service(undefined, 'custom', {
      ...source,
      updateWhere: () => Promise.reject(outer),
    });
    const run = () =>
      db.getRepository<Record<string, unknown>, number>('Note').updateWhere!(
        1,
        { name: 'old' },
        { name: 'new' },
      );
    const error = await run().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ErrorClass);
    expect(error).toHaveProperty('reason', reason);
    expect(retryHintOf(error)).toEqual({ retryable: false });
    expect(error).not.toHaveProperty('status');
    expect(error).toHaveProperty('cause.cause.status', 418);
    withRetryHint(outer, { retryable: true });
    expect(retryHintOf(await run().catch((failure: unknown) => failure))).toBeUndefined();
  },
);

it('keeps the socket stage on a scrubbed commit failure', async () => {
  const driver = Object.assign(new Error('socket'), { code: 'ENETUNREACH', syscall: 'write' });
  const outer = new DrizzleQueryError('UPDATE notes SET name = ?', ['new'], driver);
  const failure = await service(outer)
    .transaction(() => Promise.resolve())
    .catch((error: unknown) => error);
  expect(failure).toHaveProperty('cause.cause.syscall', 'write');
  expect(httpStatusHintOf(failure)?.status).toBe(504);
});

it('keeps a non-enumerable socket stage when a frozen commit error needs a new cause', async () => {
  const query = new DrizzleQueryError('UPDATE notes SET name = ?', ['new']);
  const original = Object.assign(new Error('socket', { cause: query }), { code: 'EHOSTUNREACH' });
  Object.defineProperty(original, 'syscall', { value: 'read' });
  Object.freeze(original);
  const failure = await service(original)
    .transaction(() => Promise.resolve())
    .catch((error: unknown) => error);
  expect(failure).not.toBe(original);
  expect(failure).toHaveProperty('cause.syscall', 'read');
  expect(httpStatusHintOf(failure)?.status).toBe(504);
});

it.each([DatabaseUnavailableError, DatabaseTimeoutError])(
  'scrubs the cause of a %o an adapter throws, and keeps its status and retry decision',
  async (ErrorClass) => {
    const query = new DrizzleQueryError('UPDATE notes SET name = ?', ['bound-value']);
    const thrown = withRetryHint(new ErrorClass('adapter', { cause: query }), { retryable: false });
    const db = service(undefined, 'custom', {
      ...source,
      findAll: () => Promise.reject(thrown),
    });
    const error = await db
      .getRepository('Note')
      .findAll()
      .catch((failure: unknown) => failure);
    expect(inspect(error, { depth: null })).not.toContain('bound-value');
    expect(httpStatusHintOf(error)).toEqual(httpStatusHintOf(thrown));
    expect(retryHintOf(error)).toEqual({ retryable: false });
  },
);
