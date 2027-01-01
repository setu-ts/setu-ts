/**
 * `classifyDriverError` (X38-1/X35-2, M90f) — one case per §3.2 signal-table
 * row against synthetic errors, plus the walk's contract: a cause chain, a
 * frozen error, a cyclic chain, and a thrown non-`Error`.
 *
 * The synthetic cases prove the MAPPING. The LIVE guarded suites
 * (`real-*.test.ts`) prove the drivers actually EMIT the signals — a table
 * asserted only against synthetic errors would survive a driver renaming its
 * `code`.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import {
  classifyDriverError,
  isConnectionLostMidCall,
  isPoolAcquireTimeout,
  isStatementRefusal,
  isUnansweredConnect,
  isLockTimeout,
  refusedInputOf,
  isValueTypeRefusal,
  isUnconfirmedCall,
} from '../../src/errors/classify.ts';
import {
  DatabaseTimeoutError,
  DatabaseUnavailableError,
  SerializationConflictError,
  ForeignKeyViolationError,
  NotNullViolationError,
} from '../../src/errors.ts';
import { refusalErrorOf } from '../../src/errors/refusal.ts';
import { DuplicateKeyError, InvalidFieldValueError } from '@setu-ts/common';
import type { DatabaseAdapterType } from '../../src/interfaces/index.ts';

/** Every new signal has a nearby negative control; sites share this classifier. */
describe('driver condition signals', () => {
  it('passes through both integrity error classes even with a driver cause', () => {
    for (const ErrorClass of [ForeignKeyViolationError, NotNullViolationError]) {
      const error = new ErrorClass('fixed', { cause: { code: '40001' } });
      expect(classifyDriverError(error)).toBeNull();
    }
  });
  const adapterCause = (kind: string, originalCode?: string) => ({
    code: 'P2010',
    meta: {
      driverAdapterError: {
        cause: { kind, ...(originalCode === undefined ? {} : { originalCode }) },
      },
    },
  });
  const rows: readonly (readonly [
    string,
    unknown,
    unknown,
    'timeout' | 'unavailable' | 'foreign-key' | 'not-null' | 'conflict',
    DatabaseAdapterType?,
  ])[] = [
    [
      'smithy bound',
      { name: 'TimeoutError', code: 'ETIMEDOUT' },
      { name: 'Error', code: 'ETIMEDOUT', syscall: 'connect' },
      'timeout',
    ],
    [
      'smithy socket',
      { name: 'TimeoutError', code: 'ECONNRESET' },
      { name: 'Error', code: 'ECONNRESET', syscall: 'connect' },
      'timeout',
    ],
    ['bare timeout', { name: 'TimeoutError' }, { name: 'NotTimeoutError' }, 'timeout'],
    [
      'Cosmos timeout code',
      { code: 'TimeoutError', name: 'TimeoutError' },
      { code: 'NotTimeoutError' },
      'timeout',
      'cosmos',
    ],
    ['Bigtable deadline', { code: 4 }, { code: 5 }, 'timeout', 'bigtable'],
    ...['P1017', 'P1008'].map((code) => [code, { code }, { code: code + 'x' }, 'timeout'] as const),
    ...['ConnectionClosed', 'SocketTimeout'].map(
      (kind) => [kind, adapterCause(kind), adapterCause(kind + 'x'), 'timeout'] as const,
    ),
    ...['DatabaseNotReachable', 'TooManyConnections'].map(
      (kind) => [kind, adapterCause(kind), adapterCause(kind + 'x'), 'unavailable'] as const,
    ),
    ...['P2037', '53300', 'ER_CON_COUNT_ERROR', 'ER_TOO_MANY_USER_CONNECTIONS'].map(
      (code) => [code, { code }, { code: code + 'x' }, 'unavailable'] as const,
    ),
    ...['23503', '23001', 'ER_NO_REFERENCED_ROW_2', 'ER_ROW_IS_REFERENCED_2', 'P2003'].map(
      (code) => [code, { code }, { code: code + 'x' }, 'foreign-key'] as const,
    ),
    ...['ForeignKeyConstraintViolation', 'RestrictViolation'].map(
      (kind) => [kind, adapterCause(kind), adapterCause(kind + 'x'), 'foreign-key'] as const,
    ),
    ...['23502', 'ER_BAD_NULL_ERROR', 'ER_NO_DEFAULT_FOR_FIELD', 'P2011'].map(
      (code) => [code, { code }, { code: code + 'x' }, 'not-null'] as const,
    ),
    [
      'NullConstraintViolation',
      adapterCause('NullConstraintViolation'),
      adapterCause('NullConstraintViolationX'),
      'not-null',
    ],
    ...['', 'D1_ERROR: '].flatMap((prefix) => [
      [
        `${prefix}FK anchor`,
        { message: prefix + 'FOREIGN KEY constraint failed' },
        { message: 'prefix ' + prefix + 'FOREIGN KEY constraint failed' },
        'foreign-key',
      ] as const,
      [
        `${prefix}NOT NULL anchor`,
        { message: prefix + 'NOT NULL constraint failed: t.field' },
        { message: 'prefix ' + prefix + 'NOT NULL constraint failed: t.field' },
        'not-null',
      ] as const,
    ]),
    ...['55P03', 'ER_LOCK_WAIT_TIMEOUT'].map(
      (code) => [code, { code }, { code: code + 'x' }, 'conflict'] as const,
    ),
    ['mariadb lock', adapterCause('mysql', '1205'), { code: '1205' }, 'conflict'],
  ];
  for (const [label, input, negative, expected, backend] of rows) {
    it(`${label} classifies with a negative control`, () => {
      expect(classifyDriverError(input, backend)).toBe(expected);
      expect(classifyDriverError(negative, backend)).not.toBe(expected);
      expect(isLockTimeout(input, backend)).toBe(expected === 'conflict');
      expect(isLockTimeout(negative, backend)).toBe(false);
    });
  }
  it('keeps gRPC namespaces and connection-lost reasons distinct', () => {
    expect(classifyDriverError({ code: 4 }, 'mongodb')).toBeNull();
    for (const code of ['ECONNRESET', 'EPIPE']) {
      expect(isConnectionLostMidCall({ name: 'TimeoutError', code })).toBe(true);
      expect(isConnectionLostMidCall({ code })).toBe(true);
    }
    // The AWS SDK's `requestTimeout`, then a socket timeout the SDK renamed.
    const bound = { name: 'TimeoutError', code: 'ETIMEDOUT' };
    expect(classifyDriverError(bound, 'dynamodb')).toBe('timeout');
    expect(isConnectionLostMidCall(bound, 'dynamodb')).toBe(false);
    expect(isConnectionLostMidCall({ ...bound, syscall: 'read' }, 'dynamodb')).toBe(true);
    expect(isConnectionLostMidCall({ code: 'P1017' })).toBe(true);
    expect(isConnectionLostMidCall(adapterCause('ConnectionClosed'))).toBe(true);
    expect(isConnectionLostMidCall({ code: 'P1008' })).toBe(false);
    expect(isConnectionLostMidCall(adapterCause('SocketTimeout'))).toBe(false);
  });
  it('classifies real Mongo subclasses most-derived first', async () => {
    const { MongoNetworkTimeoutError, MongoOperationTimeoutError } = await import('mongodb');
    // The installed driver keeps this real subclass in an untyped internal module.
    const errorModule = 'mongodb/lib/cmap/errors.js';
    const { PoolClearedOnNetworkError } = (await import(errorModule)) as {
      PoolClearedOnNetworkError: new (pool: { address: string }) => Error;
    };
    const pool = { address: 'localhost:27017' };
    const cleared = new PoolClearedOnNetworkError(pool);
    expect(classifyDriverError(cleared, 'mongodb')).toBe('timeout');
    expect(classifyDriverError(new MongoNetworkTimeoutError('socket'), 'mongodb')).toBe('timeout');
    expect(classifyDriverError(new MongoOperationTimeoutError('operation'), 'mongodb')).toBe(
      'timeout',
    );
    expect(classifyDriverError({ name: 'PoolClearedOnNetworkError' }, 'mongodb')).toBe('timeout');
  });
  it('bounds and guards prototype names', () => {
    const parent = { name: 'MongoNetworkError' };
    expect(classifyDriverError(Object.create(parent) as object)).toBe('timeout');
    const derived = Object.assign(Object.create(parent) as object, {
      name: 'MongoNetworkTimeoutError',
    });
    expect(classifyDriverError(derived)).toBe('timeout');
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('hostile');
        },
      },
    );
    expect(classifyDriverError(hostile)).toBeNull();
    let deep: object = parent;
    for (let i = 0; i < 9; i++) deep = Object.create(deep) as object;
    Object.defineProperty(deep, 'name', { value: 'Unknown' });
    expect(classifyDriverError(deep)).toBeNull();
  });
  for (const [label, input, negative] of [
    ['22001', { code: '22001' }, { code: '22012' }],
    ...['P2000', 'P2020'].map(
      (code) =>
        [
          code,
          { name: 'PrismaClientKnownRequestError', code },
          { name: 'OtherError', code },
        ] as const,
    ),
    ...['LengthMismatch', 'ValueOutOfRange'].map(
      (kind) => [kind, adapterCause(kind), adapterCause(kind + 'x')] as const,
    ),
    ...[
      'ER_DATA_TOO_LONG',
      'ER_WARN_DATA_OUT_OF_RANGE',
      'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
      'ER_TRUNCATED_WRONG_VALUE',
      'ER_WRONG_VALUE',
      'WARN_DATA_TRUNCATED',
    ].map((code) => [code, { code }, { code: code + 'x' }] as const),
    ['adapter originalCode', adapterCause('postgres', '22001'), adapterCause('postgres', '22012')],
    ['mariadb 1265', adapterCause('mysql', '1265'), adapterCause('postgres', '1265')],
    ['mariadb 1366', adapterCause('mysql', '1366'), adapterCause('postgres', '1366')],
    ['mariadb 1292', adapterCause('mysql', '1292'), adapterCause('postgres', '1292')],
    ['mariadb 1525', adapterCause('mysql', '1525'), adapterCause('postgres', '1525')],
  ] as const) {
    it(`value refusal ${label} with a negative control`, () => {
      expect(refusedInputOf(input)).toEqual({ kind: 'value' });
      expect(isValueTypeRefusal(input)).toBe(true);
      expect(refusedInputOf(negative)).toBeNull();
      expect(isValueTypeRefusal(negative)).toBe(false);
    });
  }

  it('reads mariadb value-refusal codes only from the MySQL adapter cause', () => {
    for (const code of ['1265', '1366', '1292', '1525']) {
      expect(isValueTypeRefusal({ code })).toBe(false);
      expect(refusedInputOf({ code })).toBeNull();
    }
  });

  it('classifies a Unicode escape a JSON column cannot take as a refused value', () => {
    // PostgreSQL answers SQLSTATE 22P05 (untranslatable content) for a U+0000
    // escape in a jsonb column. The named-refusal mapping (`refusedInputOf`,
    // which feeds `InvalidFieldValueError`) reads only the refusal-code table,
    // so 22P05 belongs there — the wider class-22 regex in
    // `isValueTypeRefusal` covers it already and answers nothing on its own.
    expect(refusedInputOf({ code: '22P05' })).toEqual({ kind: 'value' });
    // Control: a class-22 sibling outside the table stays unclassified.
    expect(refusedInputOf({ code: '22P06' })).toBeNull();
  });
});

describe('MongoDB calls the server did not confirm', () => {
  // A write-concern error names what went wrong with the CONCERN; the write was applied,
  // unless its result also lists a write error.
  for (const code of [64, 79, 100, 10107, 11000, 11601, undefined]) {
    it(`a write-concern error with code ${code} is unconfirmed, whatever the code means alone`, async () => {
      const { MongoWriteConcernError } = await import('mongodb');
      const real = new MongoWriteConcernError({
        writeConcernError: { ...(code === undefined ? {} : { code }), errmsg: 'x' },
        ok: 1,
      } as never);
      expect(real.name).toBe('MongoWriteConcernError');
      real.addErrorLabel('TransientTransactionError');
      for (const error of [real, new Error('wrapped', { cause: real })]) {
        expect(classifyDriverError(error, 'mongodb')).toBe('timeout');
        expect(isUnconfirmedCall(error, 'mongodb')).toBe(true);
      }
      expect(classifyDriverError(real, 'mongodb', 'transaction-work')).toBe('timeout');
    });
  }

  it('reads a write refused beside a missed write concern as refused', async () => {
    const { MongoWriteConcernError } = await import('mongodb');
    const refusedWith = (code: number) =>
      new MongoWriteConcernError({
        ok: 1,
        n: 0,
        writeErrors: [{ index: 0, code, errmsg: 'x' }],
        writeConcernError: { code: 100, errmsg: 'x' },
      } as never);
    for (const [code, kind] of [
      [11000, 'duplicate'],
      [121, null],
    ] as const) {
      expect(classifyDriverError(refusedWith(code), 'mongodb')).toBe(kind);
      expect(isUnconfirmedCall(refusedWith(code), 'mongodb')).toBe(false);
    }
  });

  it('reads Interrupted (11601) only under the mongodb adapter', () => {
    expect(classifyDriverError({ code: 11601 }, 'mongodb')).toBe('timeout');
    for (const adapter of [undefined, 'cosmos', 'bigtable', 'drizzle'] as const) {
      expect(classifyDriverError({ code: 11601 }, adapter)).toBeNull();
    }
  });

  it('reads MaxTimeMSExpired (50) only under the mongodb adapter', () => {
    // The server ended the call at its own `maxTimeMS` bound — a bound that
    // elapsed, like PostgreSQL 57014 and MySQL 3024, not a failure to send.
    expect(classifyDriverError({ code: 50 }, 'mongodb')).toBe('timeout');
    expect(classifyDriverError({ code: 50, name: 'MongoServerError' }, 'mongodb')).toBe('timeout');
    for (const adapter of [undefined, 'cosmos', 'bigtable', 'drizzle'] as const) {
      expect(classifyDriverError({ code: 50 }, adapter)).toBeNull();
    }
  });

  it('leaves every other timeout, and an already classified error, alone', () => {
    for (const error of [{ name: 'MongoNetworkTimeoutError' }, { code: 'P1008' }, null, 'x']) {
      expect(isUnconfirmedCall(error, 'mongodb')).toBe(false);
    }
    expect(
      classifyDriverError(
        new DatabaseTimeoutError('x', { cause: { name: 'MongoWriteConcernError' } }),
        'mongodb',
      ),
    ).toBeNull();
  });
});

describe('MySQL driver signals', () => {
  for (const [kind, originalCode, expected] of [
    ['UniqueConstraintViolation', '1062', 'duplicate'],
    ['UniqueConstraintViolation', '23505', 'duplicate'],
    ['TransactionWriteConflict', '1213', 'conflict'],
    ['TransactionWriteConflict', '40P01', 'conflict'],
    ['mysql', '1213', null],
  ] as const) {
    it(`classifies Prisma P2010 ${kind}/${originalCode}`, () => {
      expect(
        classifyDriverError(
          { code: 'P2010', meta: { driverAdapterError: { cause: { kind, originalCode } } } },
          'prisma',
        ),
      ).toBe(expected);
    });
  }
  it('classifies a deadlock and a command refused by a closed mysql2 connection', () => {
    expect(classifyDriverError({ code: 'ER_LOCK_DEADLOCK' }, 'drizzle')).toBe('conflict');
    const message = "Can't add new command when connection is in closed state";
    expect(classifyDriverError(new Error(message), 'drizzle')).toBe('unavailable');
    expect(classifyDriverError({ message: 'prefix ' + message }, 'drizzle')).toBeNull();
    expect(classifyDriverError({ message, code: 'UNRECOGNIZED' }, 'drizzle')).toBeNull();
  });
});

describe('classifyDriverError — conflict signals (409)', () => {
  it('PostgreSQL SQLSTATE class 40 (40001 serialization_failure)', () => {
    expect(classifyDriverError({ code: '40001' })).toBe('conflict');
  });

  it('PostgreSQL SQLSTATE class 40 (40P01 deadlock_detected)', () => {
    expect(classifyDriverError({ code: '40P01' })).toBe('conflict');
  });

  it('MongoDB TransientTransactionError label', () => {
    expect(
      classifyDriverError({ name: 'MongoError', errorLabels: ['TransientTransactionError'] }),
    ).toBe('conflict');
  });

  it('DynamoDB TransactionConflictException', () => {
    expect(classifyDriverError({ name: 'TransactionConflictException' })).toBe('conflict');
  });

  it('Bigtable gRPC ABORTED (10)', () => {
    expect(classifyDriverError({ code: 10 }, 'bigtable')).toBe('conflict');
  });

  it('Cosmos DB 449 Retry With', () => {
    expect(classifyDriverError({ code: 449 }, 'cosmos')).toBe('conflict');
  });

  it('a MongoServerError with BOTH a numeric code and the label still classifies', () => {
    // Measured on a real replica set: `MongoServerError code=112
    // codeName=WriteConflict errorLabels=["TransientTransactionError"]`. An
    // unmatched numeric code must not veto the structured label signal.
    expect(
      classifyDriverError({
        name: 'MongoServerError',
        code: 112,
        codeName: 'WriteConflict',
        errorLabels: ['TransientTransactionError'],
      }),
    ).toBe('conflict');
  });
});

describe('classifyDriverError — unavailable signals (503)', () => {
  it('an application code is not a five-character SQLSTATE class 08 code', () => {
    // Class 08 is a five-character SQLSTATE; an application code is not one.
    for (const code of ['08-PHONE-INVALID', '080', '08abc']) {
      expect(classifyDriverError({ code })).toBeNull();
      expect(classifyDriverError({ code }, 'custom', 'transaction-work')).toBeNull();
    }
  });

  it('PostgreSQL 57P03 cannot_connect_now', () => {
    expect(classifyDriverError({ code: '57P03' })).toBe('unavailable');
  });

  it('the pg pool timeout anchor, which carries no code', () => {
    expect(classifyDriverError(new Error('timeout exceeded when trying to connect'))).toBe(
      'unavailable',
    );
  });

  it('MongoDB MongoNetworkError by name', () => {
    expect(classifyDriverError({ name: 'MongoNetworkError' })).toBe('timeout');
  });

  it('MongoDB MongoServerSelectionError by name', () => {
    expect(classifyDriverError({ name: 'MongoServerSelectionError' })).toBe('unavailable');
  });

  it('MongoDB server selection answers by its cause: a reset is a timeout, a refusal is not', async () => {
    const { MongoNetworkError, MongoServerSelectionError } = await import('mongodb');
    for (const [code, syscall, expected] of [
      ['ECONNRESET', 'read', 'timeout'],
      ['ECONNREFUSED', 'connect', 'unavailable'],
    ] as const) {
      const socket = Object.assign(new Error(code), { code, syscall });
      for (const cause of [socket, new MongoNetworkError(code, { cause: socket })]) {
        const real = new MongoServerSelectionError('Server selection timed out', {
          error: cause,
        } as never);
        expect(real.cause).toBe(cause);
        expect(classifyDriverError(real, 'mongodb'), `${code} under ${cause.name}`).toBe(expected);
      }
    }
  });

  it('the AWS SDK network-error names', () => {
    expect(classifyDriverError({ name: 'TimeoutError' })).toBe('timeout');
    expect(classifyDriverError({ name: 'NetworkingError' })).toBe('unavailable');
  });

  it('Cosmos DB 429 and 503', () => {
    expect(classifyDriverError({ code: 429 }, 'cosmos')).toBe('unavailable');
    expect(classifyDriverError({ code: 503 }, 'cosmos')).toBe('unavailable');
  });
});

describe('PostgreSQL transactions whose resolution is unknown', () => {
  const prismaAdapterWith = (originalCode: string) => ({
    code: 'P2039',
    meta: { driverAdapterError: { cause: { kind: 'postgres', originalCode } } },
  });

  it('SQLSTATE 08007 (transaction resolution unknown) is an unconfirmed timeout', () => {
    const shapes: unknown[] = [
      { code: '08007' },
      new Error('Failed query: insert into "accounts" …', { cause: { code: '08007' } }),
      prismaAdapterWith('08007'),
    ];
    for (const error of shapes) {
      expect(classifyDriverError(error)).toBe('timeout');
      expect(isUnconfirmedCall(error)).toBe(true);
    }
  });

  it('an application code such as 08007-X is not read', () => {
    expect(classifyDriverError({ code: '08007-X' })).toBeNull();
    expect(isUnconfirmedCall({ code: '08007-X' })).toBe(false);
  });
});

describe('classifyDriverError — outcome-unknown answers (504)', () => {
  // A class 08 code can arrive after a write was sent, so every code of the
  // class except the three that mean no connection existed is outcome
  // unknown. The three stay "not applied" (503).
  it.each([
    ['08000', 'timeout', true],
    ['08001', 'unavailable', false],
    ['08003', 'unavailable', false],
    ['08004', 'unavailable', false],
    ['08006', 'timeout', true],
    ['08P01', 'timeout', true],
    ['08S01', 'timeout', true],
    ['08007', 'timeout', true],
  ] as const)('SQLSTATE %s answers %s, unconfirmed %j', (code, kind, unconfirmed) => {
    expect(classifyDriverError({ code })).toBe(kind);
    expect(isUnconfirmedCall({ code })).toBe(unconfirmed);
  });

  // Measured with the real client: these texts say nothing was sent, so the
  // call stayed unavailable. Each also stands without its `14 UNAVAILABLE: `
  // prefix, and the anchor is at the start either way.
  it.each([
    ['14 UNAVAILABLE: No connection established. ChannelCredentials'],
    ['14 UNAVAILABLE: Name resolution failed for target'],
    ['14 UNAVAILABLE: Stream refused by server'],
    ['No connection established.'],
    ['Name resolution failed for target'],
    ['Stream refused by server'],
  ] as const)('Bigtable gRPC 14 with nothing-sent text %j stays unavailable', (message) => {
    const error = { code: 14, message };
    expect(classifyDriverError(error, 'bigtable')).toBe('unavailable');
    expect(isUnconfirmedCall(error, 'bigtable')).toBe(false);
  });

  // A dropped connection, any other text and no text leave the outcome
  // unknown: the write may have reached the server.
  it.each([
    ['14 UNAVAILABLE: Connection dropped'],
    ['14 UNAVAILABLE: something else entirely'],
    ['other text without the prefix'],
  ] as const)('Bigtable gRPC 14 with other text %j is unconfirmed', (message) => {
    const error = { code: 14, message };
    expect(classifyDriverError(error, 'bigtable')).toBe('timeout');
    expect(isUnconfirmedCall(error, 'bigtable')).toBe(true);
  });

  it('Bigtable gRPC 14 with no text is unconfirmed', () => {
    expect(classifyDriverError({ code: 14 }, 'bigtable')).toBe('timeout');
    expect(isUnconfirmedCall({ code: 14 }, 'bigtable')).toBe(true);
  });

  it('gRPC 14 is read only in the Bigtable namespace', () => {
    expect(classifyDriverError({ code: 14 })).toBeNull();
    expect(classifyDriverError({ code: 14 }, 'drizzle')).toBeNull();
    expect(isUnconfirmedCall({ code: 14 })).toBe(false);
  });

  it('mysql2 PROTOCOL_SEQUENCE_TIMEOUT is a bound, not a lost connection', () => {
    // The driver gave up waiting for an answer; the statement may have run,
    // so the class is the same but the reason is the bound, not a lost call.
    const error = { code: 'PROTOCOL_SEQUENCE_TIMEOUT', fatal: false };
    expect(classifyDriverError(error)).toBe('timeout');
    expect(isUnconfirmedCall(error)).toBe(false);
    expect(isConnectionLostMidCall(error)).toBe(false);
  });
});

/**
 * Every duplicate-key signal, as data. Each row's error is shaped like the
 * driver's real rejection, measured against the real engine (the guarded
 * live suites prove the drivers still emit them).
 */
const DUPLICATE_SIGNALS: ReadonlyArray<{
  readonly backend: string;
  readonly error: unknown;
  readonly adapterType?: DatabaseAdapterType;
}> = [
  {
    backend: "PostgreSQL SQLSTATE 23505, under drizzle's wrapper",
    error: Object.assign(new Error('Failed query: insert into "accounts" …'), {
      cause: Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505',
      }),
    }),
    adapterType: 'drizzle',
  },
  {
    backend: 'Prisma P2002',
    error: Object.assign(new Error('Unique constraint failed on the constraint'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2002',
    }),
    adapterType: 'prisma',
  },
  {
    backend: 'MySQL ER_DUP_ENTRY',
    error: Object.assign(new Error("Duplicate entry 'x' for key 'accounts.email'"), {
      code: 'ER_DUP_ENTRY',
      errno: 1062,
    }),
    adapterType: 'drizzle',
  },
  {
    backend: 'MongoDB 11000',
    error: Object.assign(new Error('E11000 duplicate key error collection'), {
      name: 'MongoServerError',
      code: 11000,
    }),
    adapterType: 'mongodb',
  },
  {
    backend: 'Cosmos DB 409',
    error: Object.assign(new Error('The document already exists in the collection.'), {
      code: 409,
    }),
    adapterType: 'cosmos',
  },
  {
    backend: 'Cloudflare D1, which carries no code (measured on workerd)',
    error: new Error(
      'D1_ERROR: UNIQUE constraint failed: a.id: SQLITE_CONSTRAINT ' +
        '(extended: SQLITE_CONSTRAINT_PRIMARYKEY)',
    ),
    adapterType: 'custom',
  },
  {
    backend: 'node:sqlite',
    error: Object.assign(new Error('UNIQUE constraint failed: a.email'), {
      code: 'ERR_SQLITE_ERROR',
      errcode: 2067,
    }),
  },
];

describe('classifyDriverError — duplicate-key signals (409, not retryable)', () => {
  it('classifies a real node:sqlite duplicate even with its string code', () => {
    const database = new DatabaseSync(':memory:');
    try {
      database.exec('CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1)');
      let error: unknown;
      try {
        database.exec('INSERT INTO t VALUES (1)');
      } catch (caught) {
        error = caught;
      }
      expect(error).toMatchObject({
        message: 'UNIQUE constraint failed: t.id',
        code: 'ERR_SQLITE_ERROR',
        errcode: 1555,
      });
      expect(classifyDriverError(error, 'drizzle')).toBe('duplicate');
      expect(classifyDriverError(new Error('Failed query', { cause: error }))).toBe('duplicate');
    } finally {
      database.close();
    }
  });

  for (const anchor of [
    'UNIQUE constraint failed',
    'UNIQUE constraint failed: t.id',
    'D1_ERROR: UNIQUE constraint failed: t.id',
  ]) {
    it(`does not classify quoted SQLite anchor ${anchor} as a duplicate`, () => {
      const driver = Object.assign(
        new Error(`invalid input syntax for type integer: "${anchor}"`),
        { code: '22P02' },
      );
      for (const error of [
        driver,
        new Error(`Failed query: insert into "numbers" values ($1)\nparams: ${anchor}`, {
          cause: driver,
        }),
        new Error(`Failed query: insert into "numbers" values ($1)\nparams: ${anchor}`),
      ]) {
        expect(classifyDriverError(error, 'drizzle')).toBeNull();
      }
    });
  }

  for (const { backend, error, adapterType } of DUPLICATE_SIGNALS) {
    it(backend, () => {
      expect(classifyDriverError(error, adapterType)).toBe('duplicate');
    });
  }

  it('reads MongoDB 11000 and Cosmos 409 only under their own adapter', () => {
    // Numeric codes are backend-local: Bigtable's gRPC 11 or an HTTP-ish 409
    // from another backend must not read as a duplicate key.
    expect(classifyDriverError({ code: 11000 }, 'cosmos')).toBeNull();
    expect(classifyDriverError({ code: 11000 }, 'bigtable')).toBeNull();
    expect(classifyDriverError({ code: 409 }, 'mongodb')).toBeNull();
    expect(classifyDriverError({ code: 409 })).toBeNull();
  });

  it('maps NOT NULL and CHECK constraint failures', () => {
    expect(classifyDriverError(new Error('NOT NULL constraint failed: a.email'))).toBe('not-null');
    expect(classifyDriverError(new Error('CHECK constraint failed: positive'))).toBe('check');
  });

  it('a duplicate signal outranks a retryable label beside it', () => {
    expect(
      classifyDriverError(
        {
          code: 11000,
          errorLabels: ['TransientTransactionError'],
        },
        'mongodb',
      ),
    ).toBe('duplicate');
  });
});

describe('classifyDriverError — the walk', () => {
  it('reads a TWO-DEEP cause chain — drizzle wraps the pg error one level down', () => {
    const driver = { code: '40001', message: 'could not serialize access' };
    const wrapper = new Error('Failed query: update x38.account set …', { cause: driver });
    expect(classifyDriverError(wrapper)).toBe('conflict');
  });

  it('prefers a code found DEEPER in the chain over a generic name at the top', () => {
    // A generic `TimeoutError` name at the top must not stop the walk from
    // finding the typed signal underneath.
    const top = new Error('Failed query: …', {
      cause: { code: '40001', name: 'SomethingElse' },
    });
    top.name = 'TimeoutError';
    expect(classifyDriverError(top)).toBe('conflict');
  });

  it('a FROZEN error still classifies — the walk reads, it never brands', () => {
    const frozen = Object.freeze(
      new Error('Failed query: …', {
        cause: { code: '40001' },
      }),
    );
    expect(classifyDriverError(frozen)).toBe('conflict');
  });

  it('a cyclic cause chain terminates instead of hanging', () => {
    const a: { cause?: unknown } = { cause: undefined };
    const b: { cause?: unknown } = { cause: undefined };
    a.cause = b;
    b.cause = a; // two-node loop
    expect(classifyDriverError(a)).toBe(null);
  });

  it('a self-caused error terminates', () => {
    const self: { cause?: unknown; code?: string } = {};
    self.cause = self;
    expect(classifyDriverError(self)).toBe(null);
  });

  it('a thrown string returns null', () => {
    expect(classifyDriverError('total meltdown')).toBe(null);
    expect(classifyDriverError(42)).toBe(null);
    expect(classifyDriverError(null)).toBe(null);
    expect(classifyDriverError(undefined)).toBe(null);
  });

  it('an unrecognised error returns null — it keeps the masked 500', () => {
    expect(classifyDriverError(new Error('something unrelated'))).toBe(null);
    expect(classifyDriverError({ code: '23502' })).toBe('not-null');
    expect(classifyDriverError({ code: '40003' })).toBe(null); // completion unknown
  });

  it('does not read backend-local numeric codes under the wrong adapter', () => {
    expect(classifyDriverError({ code: 10 }, 'mongodb')).toBe(null);
    expect(classifyDriverError({ code: 14 }, 'mongodb')).toBe(null);
    expect(classifyDriverError({ code: 449 }, 'bigtable')).toBe(null);
  });

  it('a hostile getter reads as no signal, never throws', () => {
    const hostile = {
      get code(): string {
        throw new TypeError('boom');
      },
    };
    expect(classifyDriverError(hostile)).toBe(null);
  });
});

describe('classifyDriverError — already-classified errors', () => {
  it('a package-owned SerializationConflictError returns null — pass through untouched', () => {
    const mine = new SerializationConflictError('rejected by the backend');
    expect(classifyDriverError(mine)).toBe(null);
    // Even one whose CAUSE carries a fresh signal: re-wrapping would put the
    // first wrapper into the caller's `cause` chain.
    const wrapping = new SerializationConflictError('again', { cause: { code: '40001' } });
    expect(classifyDriverError(wrapping)).toBe(null);
  });

  it('a DuplicateKeyError returns null — the adapters raise it themselves', () => {
    expect(
      classifyDriverError(new DuplicateKeyError('dup', { cause: { code: '23505' } })),
    ).toBeNull();
  });

  it('a package-owned DatabaseUnavailableError returns null too', () => {
    const mine = new DatabaseUnavailableError('pool exhausted', { cause: { code: '08006' } });
    expect(classifyDriverError(mine)).toBe(null);
  });
});

describe('M113g measured pg timeout signals', () => {
  for (const [message, expected] of [
    ['timeout exceeded when trying to connect', 'unavailable'],
    ['Connection terminated due to connection timeout', 'unavailable'],
    ['Query read timeout', 'timeout'],
  ] as const) {
    it(`classifies ${message} including Drizzle wrappers`, () => {
      const error = new Error(message);
      expect(classifyDriverError(error, 'drizzle')).toBe(expected);
      expect(classifyDriverError(new Error('Failed query', { cause: error }), 'drizzle')).toBe(
        expected,
      );
      expect(isUnansweredConnect(error)).toBe(true);
      expect(isUnansweredConnect(new Error('Failed query', { cause: error }))).toBe(true);
    });
    it(`does not classify client text quoting ${message} as a pg timeout`, () => {
      const driver = Object.assign(
        new Error(`invalid input syntax for type integer: "${message}"`),
        { code: '22P02' },
      );
      const wrapper = new Error(
        `Failed query: insert into "numbers" values ($1)\nparams: ${message}`,
        {
          cause: driver,
        },
      );
      for (const error of [
        driver,
        wrapper,
        new Error(`prefix ${message}`),
        new Error(`${message}\n`),
      ]) {
        expect(classifyDriverError(error, 'drizzle')).toBeNull();
        expect(isUnansweredConnect(error)).toBe(false);
      }
    });
    it(`a string code anywhere in the chain vetoes the exact pg message ${message}`, () => {
      for (const code of ['22P02', '']) {
        for (const error of [
          Object.assign(new Error(message), { code }),
          new Error(message, { cause: { code } }),
          Object.assign(new Error('Failed query', { cause: new Error(message) }), { code }),
        ]) {
          expect(classifyDriverError(error, 'drizzle')).toBeNull();
          expect(isUnansweredConnect(error)).toBe(false);
        }
      }
      const numericCode = Object.assign(new Error(message), { code: 123 });
      expect(classifyDriverError(numericCode, 'drizzle')).toBe(expected);
      expect(isUnansweredConnect(numericCode)).toBe(true);
    });
  }
  it('passes already classified timeouts through without rewrapping', () => {
    expect(
      classifyDriverError(
        new DatabaseTimeoutError('bounded', { cause: new Error('Query read timeout') }),
      ),
    ).toBeNull();
    expect(isUnansweredConnect({ code: 'ECONNREFUSED' })).toBe(false);
  });
});

describe('DynamoDB key refusals', () => {
  it.each([
    'The provided key element does not match the schema',
    'One or more parameter values were invalid: Type mismatch for key pk expected: S actual: N',
    'One or more parameter values were invalid: Condition parameter type does not match schema type',
  ])('is a refused value: %s', (message) => {
    const error = Object.assign(new Error(message), { name: 'ValidationException' });
    expect(refusedInputOf(error)).toEqual({ kind: 'value' });
    expect(refusedInputOf(new Error(message))).toBeNull();
  });

  it('leaves any other validation failure an internal fault', () => {
    for (const message of [
      'ExpressionAttributeValues must not be empty',
      'Query condition missed key schema element: pk',
    ]) {
      const error = Object.assign(new Error(message), { name: 'ValidationException' });
      expect(refusedInputOf(error)).toBeNull();
    }
  });
});

describe('M119e refusedInputOf', () => {
  it('matches the PostgreSQL refusal table, including bounded nested causes', async () => {
    const { refusedInputOf } = await import('../../src/errors/classify.ts');
    const cases: readonly (readonly [unknown, unknown])[] = [
      ...['22P02', '22003', '22007', '22008', '22021'].map(
        (code) => [{ code }, { kind: 'value' }] as const,
      ),
      [{ cause: { code: '22P02' } }, { kind: 'value' }],
      [{ code: '22012' }, null],
      [{ code: '23505' }, null],
      [{ code: 'P2007' }, null],
      [null, null],
      ['foreign', null],
    ];
    for (const [input, expected] of cases) expect(refusedInputOf(input)).toEqual(expected);
  });
});

// Exact Prisma 7 diagnostics measured by the M119e real-backend probe.
const PRISMA_REFUSALS = [
  {
    label: 'malformed uuid findById',
    name: 'PrismaClientKnownRequestError',
    code: 'P2007',
    message:
      '\nInvalid `client.portableValue.findUnique()` invocation in\n/app/prisma-probe.mts:12:60\n\n   9 const client = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });\n  10 try {\n  11   for (const [label, work] of [\n\u2192 12     [\'malformed uuid findById\', () => client.portableValue.findUnique(\nInvalid input value: invalid input syntax for type uuid: "abc"',
  },
  {
    label: 'mistyped integer create',
    name: 'PrismaClientValidationError',
    code: null,
    message:
      "\nInvalid `client.portableValue.create()` invocation in\n/app/prisma-probe.mts:13:60\n\n  10 try {\n  11   for (const [label, work] of [\n  12     ['malformed uuid findById', () => client.portableValue.findUnique({ where: { id: 'abc' } })],\n\u2192 13     ['mistyped integer create', () => client.portableValue.create({\n           data: {\n             id: \"70d0c8db-60af-4860-a55a-15fa81559b2f\",\n             age: \"canary-value\"\n                  ~~~~~~~~~~~~~~\n           }\n         })\n\nArgument `age`: Invalid value provided. Expected Int, provided String.",
  },
  {
    label: 'unknown field create',
    name: 'PrismaClientValidationError',
    code: null,
    message:
      "\nInvalid `client.portableValue.create()` invocation in\n/app/prisma-probe.mts:14:57\n\n  11 for (const [label, work] of [\n  12   ['malformed uuid findById', () => client.portableValue.findUnique({ where: { id: 'abc' } })],\n  13   ['mistyped integer create', () => client.portableValue.create({ data: { id: crypto.randomUUID(), age: 'canary-value' } })],\n\u2192 14   ['unknown field create', () => client.portableValue.create({\n         data: {\n           id: \"8d6f99f1-a5af-4b82-ab4a-eee97d5a5fd8\",\n           age: 1,\n           surprise: \"canary-value\"\n           ~~~~~~~~\n         }\n       })\n\nUnknown argument `surprise`. Available options are marked with ?.",
  },
];

describe('M119e measured Prisma input refusals', () => {
  for (const [index, row] of PRISMA_REFUSALS.entries()) {
    it(row.label, async () => {
      const { refusedInputOf } = await import('../../src/errors/classify.ts');
      const error = Object.assign(new Error(row.message), {
        name: row.name,
        ...(row.code === null ? {} : { code: row.code }),
      });
      const expected =
        index === 2 ? { kind: 'unknown-field', field: 'surprise' } : { kind: 'value' };
      expect(refusedInputOf(error)).toEqual(expected);
      expect(refusedInputOf(new Error('wrapper', { cause: error }))).toEqual(expected);
    });
  }
  it('matches P2007 only on known-request errors and leaves other codes alone', async () => {
    const { refusedInputOf } = await import('../../src/errors/classify.ts');
    expect(refusedInputOf({ name: 'PrismaClientKnownRequestError', code: 'P2007' })).toEqual({
      kind: 'value',
    });
    expect(refusedInputOf({ name: 'OtherError', code: 'P2007' })).toBeNull();
    // P2023 also reports stored data Prisma cannot read: a server fault, kept unmapped.
    expect(refusedInputOf({ name: 'PrismaClientKnownRequestError', code: 'P2023' })).toBeNull();
    expect(refusedInputOf({ name: 'PrismaClientKnownRequestError', code: 'P2002' })).toBeNull();
    expect(refusedInputOf({ name: 'PrismaClientValidationError' })).toEqual({ kind: 'value' });
    expect(refusedInputOf({ message: 'Unknown argument `surprise`' })).toBeNull();
  });
  it('names the key from Prisma summary line, never from a rendered payload value (audit F-2)', async () => {
    const { refusedInputOf } = await import('../../src/errors/classify.ts');
    // The measured shape, with a payload value carrying the summary text: the
    // rendered value sits indented after its key, above Prisma's own line.
    const message =
      '\nInvalid `client.portableValue.create()` invocation:\n\n{\n  data: {\n' +
      '    id: "Unknown argument `forged_by_value`",\n    age: 1,\n' +
      '    real_unknown_key: 2\n    ~~~~~~~~~~~~~~~~\n  }\n}\n\n' +
      'Unknown argument `real_unknown_key`. Available options are marked with ?.';
    const error = Object.assign(new Error(message), { name: 'PrismaClientValidationError' });
    expect(refusedInputOf(error)).toEqual({ kind: 'unknown-field', field: 'real_unknown_key' });
    // A value alone, with no summary line of Prisma's, names no field.
    const valueOnly = Object.assign(
      new Error('\n  data: {\n    id: "Unknown argument `forged_by_value`"\n  }\n'),
      { name: 'PrismaClientValidationError' },
    );
    expect(refusedInputOf(valueOnly)).toEqual({ kind: 'value' });
  });
});

/**
 * The X94 connection-loss signals (M128, plan §3.2), as data. Each row is the
 * shape MEASURED on a real backend on 2026-11-01 (or read from the driver's
 * source, where noted), with the class the status rule gives it: a server
 * verdict or a refusal before sending → `unavailable` (503, not applied); a
 * connection lost under an in-flight statement → `timeout` (504, outcome
 * unknown). The pg and Mongo rows are also pinned by the guarded live suites.
 */
const prismaAdapterError = (prismaCode: string, kind: string, originalCode: string) => ({
  name: 'PrismaClientKnownRequestError',
  code: prismaCode,
  meta: { driverAdapterError: { name: 'DriverAdapterError', cause: { kind, originalCode } } },
});
const drizzleWrapped = (cause: object) =>
  Object.assign(new Error('Failed query: select 1\nparams: '), { cause });
const CONNECTION_LOSS_SIGNALS: readonly {
  readonly signal: string;
  readonly error: unknown;
  readonly adapterType?: DatabaseAdapterType;
  readonly expected: 'unavailable' | 'timeout';
}[] = [
  {
    signal: 'pg 57P01, in-flight kill',
    error: drizzleWrapped({ code: '57P01' }),
    expected: 'unavailable',
  },
  {
    signal: 'pg not queryable after an idle-in-transaction kill',
    error: drizzleWrapped(
      new Error('Client has encountered a connection error and is not queryable'),
    ),
    expected: 'unavailable',
  },
  {
    signal: 'pg closed client (source: client.js)',
    error: new Error('Client was closed and is not queryable'),
    expected: 'unavailable',
  },
  {
    signal: 'pg connection ended under a statement',
    error: drizzleWrapped(new Error('Connection terminated unexpectedly')),
    expected: 'timeout',
  },
  {
    signal: 'Prisma P1001 unreachable',
    error: { name: 'PrismaClientKnownRequestError', code: 'P1001' },
    expected: 'unavailable',
  },
  {
    signal: 'Prisma P2028 transaction start timed out',
    error: { name: 'PrismaClientKnownRequestError', code: 'P2028' },
    expected: 'unavailable',
  },
  {
    signal: 'Prisma P2039 over adapter-pg 57P01',
    error: prismaAdapterError('P2039', 'postgres', '57P01'),
    expected: 'unavailable',
  },
  {
    signal: 'Prisma P2010 raw over adapter-pg 57P01',
    error: prismaAdapterError('P2010', 'postgres', '57P01'),
    expected: 'unavailable',
  },
  {
    signal: 'Prisma over mariadb 45028 pool timeout',
    error: prismaAdapterError('P2039', 'mysql', '45028'),
    expected: 'unavailable',
  },
  {
    signal: 'Prisma over mariadb 45013 closed connection',
    error: prismaAdapterError('P2039', 'mysql', '45013'),
    expected: 'unavailable',
  },
  {
    signal: 'Prisma over mariadb 1053 shutdown',
    error: prismaAdapterError('P2039', 'mysql', '1053'),
    expected: 'unavailable',
  },
  {
    signal: 'Prisma over mariadb 45009 socket closed',
    error: prismaAdapterError('P2039', 'mysql', '45009'),
    expected: 'timeout',
  },
  {
    signal: 'mysql2 PROTOCOL_CONNECTION_LOST',
    error: drizzleWrapped({ code: 'PROTOCOL_CONNECTION_LOST', fatal: true }),
    expected: 'timeout',
  },
  {
    signal: 'mysql2 ER_SERVER_SHUTDOWN (source: constants/errors.js)',
    error: { code: 'ER_SERVER_SHUTDOWN', errno: 1053 },
    expected: 'unavailable',
  },
  {
    signal: 'libsql SQLITE_BUSY',
    error: Object.assign(new Error('SQLITE_BUSY: database is locked'), {
      name: 'LibsqlError',
      code: 'SQLITE_BUSY',
      cause: { name: 'SqliteError', code: 'SQLITE_BUSY' },
    }),
    expected: 'unavailable',
  },
  {
    signal: 'Mongo wait-queue timeout',
    error: { name: 'MongoWaitQueueTimeoutError' },
    adapterType: 'mongodb',
    expected: 'unavailable',
  },
  {
    signal: 'Mongo pool cleared',
    error: { name: 'MongoPoolClearedError' },
    adapterType: 'mongodb',
    expected: 'unavailable',
  },
  {
    signal: 'Mongo NotWritablePrimary 10107',
    error: { name: 'MongoServerError', code: 10107 },
    adapterType: 'mongodb',
    expected: 'unavailable',
  },
];

describe('classifyDriverError — X94 connection-loss signals (M128)', () => {
  for (const { signal, error, adapterType, expected } of CONNECTION_LOSS_SIGNALS) {
    it(`${signal} → ${expected}`, () => {
      expect(classifyDriverError(error, adapterType)).toBe(expected);
    });
  }

  it('reads mariadb codes only from the MySQL adapter cause', () => {
    for (const code of ['45028', '45013', '1053', '45009']) {
      expect(classifyDriverError({ code })).toBeNull();
      expect(classifyDriverError(prismaAdapterError('P2039', 'postgres', code))).toBeNull();
    }
  });

  it('reads Mongo 10107 only under the mongodb adapter', () => {
    expect(classifyDriverError({ code: 10107 })).toBeNull();
    expect(classifyDriverError({ code: 10107 }, 'bigtable')).toBeNull();
  });

  it('a string code outranks the pg message anchors', () => {
    for (const message of [
      'Client has encountered a connection error and is not queryable',
      'Connection terminated unexpectedly',
    ]) {
      expect(classifyDriverError(Object.assign(new Error(message), { code: 'XX000' }))).toBeNull();
    }
  });

  it('a malformed or hostile adapter cause reads as no signal', () => {
    const hostile = {
      name: 'PrismaClientKnownRequestError',
      code: 'P2039',
      get meta(): never {
        throw new Error('getter');
      },
    };
    for (const error of [
      hostile,
      { code: 'P2039', meta: null },
      { code: 'P2039', meta: { driverAdapterError: null } },
      { code: 'P2039', meta: { driverAdapterError: { cause: null } } },
      { code: 'P2039', meta: { driverAdapterError: { cause: { originalCode: 57 } } } },
    ]) {
      expect(classifyDriverError(error)).toBeNull();
    }
  });

  it('isUnansweredConnect is unchanged by the connection-loss anchors', () => {
    expect(isUnansweredConnect(new Error('Connection terminated unexpectedly'))).toBe(false);
    expect(isUnansweredConnect(new Error('Client was closed and is not queryable'))).toBe(false);
  });
});

describe('isConnectionLostMidCall (M139f V12-50)', () => {
  // The same table: every `'timeout'` row in it is a connection lost under a
  // statement, so the helper must be true for exactly those rows.
  for (const { signal, error, adapterType, expected } of CONNECTION_LOSS_SIGNALS) {
    it(`${signal} → ${expected === 'timeout'}`, () => {
      expect(isConnectionLostMidCall(error, adapterType)).toBe(expected === 'timeout');
    });
  }

  it('is false for a timeout that a bound produced, not a lost connection', () => {
    expect(classifyDriverError(new Error('Query read timeout'))).toBe('timeout');
    expect(isConnectionLostMidCall(new Error('Query read timeout'))).toBe(false);
  });

  it('is false for mariadb 45009 outside the MySQL adapter cause', () => {
    expect(isConnectionLostMidCall({ code: '45009' })).toBe(false);
    expect(isConnectionLostMidCall(prismaAdapterError('P2039', 'postgres', '45009'))).toBe(false);
  });

  it('is false for an unknown error', () => {
    expect(isConnectionLostMidCall(new Error('boom'))).toBe(false);
  });
});

describe('isPoolAcquireTimeout (M139f V8-3)', () => {
  it('is true for the pg pool anchor, bare or one level down', () => {
    expect(isPoolAcquireTimeout(new Error('timeout exceeded when trying to connect'))).toBe(true);
    expect(
      isPoolAcquireTimeout(drizzleWrapped(new Error('timeout exceeded when trying to connect'))),
    ).toBe(true);
  });

  it('is false for the new-connection and query-read anchors', () => {
    expect(isPoolAcquireTimeout(new Error('Connection terminated due to connection timeout'))).toBe(
      false,
    );
    expect(isPoolAcquireTimeout(new Error('Query read timeout'))).toBe(false);
  });

  it('is false when a string code is on the chain', () => {
    expect(
      isPoolAcquireTimeout(
        Object.assign(new Error('timeout exceeded when trying to connect'), { code: 'XX000' }),
      ),
    ).toBe(false);
  });
});

describe('mysql2 pool refusals are saturation', () => {
  for (const [code, message] of [
    ['POOL_ENQUEUELIMIT', 'Queue limit reached.'],
    ['POOL_CONNLIMIT', 'No connections available.'],
  ] as const) {
    for (const [shape, error] of [
      ['bare', Object.assign(new Error(message), { code })],
      ['drizzleWrapped', drizzleWrapped(Object.assign(new Error(message), { code }))],
    ] as const) {
      it(`${code} ${shape} is unavailable saturation the probe rethrows`, () => {
        expect(classifyDriverError(error, 'drizzle')).toBe('unavailable');
        expect(isPoolAcquireTimeout(error)).toBe(true);
        expect(isUnansweredConnect(error)).toBe(true);
      });
    }
  }

  // Any error can carry these words: an application's, a trigger's, or the
  // refusal of a mysql2 before 3.26.7, which gave it no code.
  it.each(['Queue limit reached.', 'No connections available.'])(
    'does not read the words "%s" as a refusal without the code',
    (message) => {
      for (const members of [{}, { code: 'E_OTHER' }, { errno: 30001, sqlState: '45000' }]) {
        const worded = Object.assign(new Error(message), members);
        for (const error of [worded, drizzleWrapped(worded)]) {
          expect(classifyDriverError(error, 'drizzle')).toBeNull();
          expect(isPoolAcquireTimeout(error)).toBe(false);
          expect(isUnansweredConnect(error)).toBe(false);
        }
      }
    },
  );

  it('leaves another POOL_ code alone', () => {
    const error = { code: 'POOL_OTHER' };
    expect(classifyDriverError(error)).toBeNull();
    expect(isPoolAcquireTimeout(error)).toBe(false);
    expect(isUnansweredConnect(error)).toBe(false);
  });
});

describe('isStatementRefusal: the server answered with its own refusal', () => {
  for (const code of [
    // PostgreSQL class 22 and 23
    '22P02',
    '22012',
    '23505',
    '23503',
    '23502',
    '23514',
    '23P01',
    '54000',
    'P0001',
    // mysql2
    'ER_DUP_ENTRY',
    'ER_NO_REFERENCED_ROW',
    'ER_NO_REFERENCED_ROW_2',
    'ER_ROW_IS_REFERENCED',
    'ER_ROW_IS_REFERENCED_2',
    'ER_BAD_NULL_ERROR',
    'ER_NO_DEFAULT_FOR_FIELD',
    'ER_CHECK_CONSTRAINT_VIOLATED',
    'ER_SIGNAL_EXCEPTION',
    'ER_WRONG_VALUE_FOR_TYPE',
    'ER_NO_PARTITION_FOR_GIVEN_VALUE',
    'ER_DATA_OUT_OF_RANGE',
    'ER_CANNOT_CONVERT_STRING',
    'ER_INVALID_JSON_TEXT',
    'ER_INVALID_JSON_TEXT_IN_PARAM',
    'ER_JSON_KEY_TOO_BIG',
    'ER_JSON_DOCUMENT_TOO_DEEP',
    'WARN_DATA_TRUNCATED',
    'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
    'ER_TRUNCATED_WRONG_VALUE',
    'ER_WRONG_VALUE',
    'ER_DATA_TOO_LONG',
    'ER_WARN_DATA_OUT_OF_RANGE',
  ]) {
    it(`${code} is one, bare and behind Drizzle's wrapper`, () => {
      const error = Object.assign(new Error('refused'), { code });
      expect(isStatementRefusal(error)).toBe(true);
      expect(isStatementRefusal(drizzleWrapped(error))).toBe(true);
    });
  }

  for (const [reason, error] of [
    ['a pool refusal', { code: 'POOL_CONNLIMIT' }],
    ["a trigger's own ERRCODE", { code: 'PX001' }],
    ['a cancelled statement', { code: '57014' }],
    ['MariaDB error 4025', { code: 'ER_INNODB_AUTOEXTEND_SIZE_OUT_OF_RANGE' }],
    ['a full pool queue', { code: 'POOL_ENQUEUELIMIT' }],
    ['a pg-pool acquire timeout', new Error('timeout exceeded when trying to connect')],
    ['a pg client read timeout', new Error('Query read timeout')],
    ['a lost connection', { code: 'PROTOCOL_CONNECTION_LOST' }],
    ['a query timeout', { code: 'PROTOCOL_SEQUENCE_TIMEOUT' }],
    ['a refused connection', { code: 'ECONNREFUSED' }],
    ['a connection exception', { code: '08006' }],
    ['a longer code that starts alike', { code: '23505-ORDER' }],
    ['an ordinary error', new Error('no')],
    ['nothing', undefined],
  ] as const) {
    it(`${reason} is not one`, () => {
      expect(isStatementRefusal(error)).toBe(false);
    });
  }
});

describe('socket call stages', () => {
  it.each(
    [
      'ECONNRESET',
      'EPIPE',
      'ETIMEDOUT',
      'EHOSTUNREACH',
      'ENETUNREACH',
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
    ].flatMap((code) =>
      [undefined, 'connect', 'getaddrinfo', 'read', 'write'].map((syscall) => ({
        code,
        syscall,
        lost: ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(code)
          ? syscall !== 'connect' && syscall !== 'getaddrinfo'
          : ['EHOSTUNREACH', 'ENETUNREACH'].includes(code) &&
            (syscall === 'read' || syscall === 'write'),
      })),
    ),
  )('classifies $code at $syscall', ({ code, syscall, lost }) => {
    const error = Object.assign(new Error('socket'), { code, syscall });
    expect(classifyDriverError(error)).toBe(lost ? 'timeout' : 'unavailable');
    expect(isConnectionLostMidCall(error)).toBe(lost);
  });

  it.each(['ECONNRESET', 'EPIPE', 'ETIMEDOUT'])(
    'treats aggregate %s as a failed connect',
    (code) => {
      const error = Object.assign(new AggregateError([]), { code });
      expect(classifyDriverError(error)).toBe('unavailable');
      expect(isConnectionLostMidCall(error)).toBe(false);
    },
  );

  it('reads a Mongo network loss and lets handshake and pool errors outrank the socket cause', async () => {
    const { MongoNetworkError, MongoNetworkTimeoutError } = await import('mongodb');
    const errorModule = 'mongodb/lib/cmap/errors.js';
    const { PoolClearedError, PoolClearedOnNetworkError } = (await import(errorModule)) as {
      PoolClearedError: new (pool: { address: string }) => Error;
      PoolClearedOnNetworkError: new (pool: { address: string }) => Error;
    };
    const cause = Object.assign(new Error('socket'), { code: 'ECONNRESET', syscall: 'read' });
    const error = new MongoNetworkError('lost', { cause });
    expect(classifyDriverError(new MongoNetworkError('lost'))).toBe('timeout');
    expect(isConnectionLostMidCall(error)).toBe(true);
    error.addErrorLabel('HandshakeError');
    expect(classifyDriverError(new Error('outer', { cause: error }))).toBe('unavailable');
    expect(isConnectionLostMidCall(error)).toBe(false);
    const refused = Object.assign(new PoolClearedError({ address: 'local' }), {
      cause,
    });
    expect(classifyDriverError(refused)).toBe('unavailable');
    expect(isConnectionLostMidCall(refused)).toBe(false);
    const interrupted = new PoolClearedOnNetworkError({ address: 'local' });
    expect(classifyDriverError(interrupted)).toBe('timeout');
    expect(isConnectionLostMidCall(interrupted)).toBe(true);
    // As the driver raises it: the monitor's timeout is the cause.
    const monitored = Object.assign(new PoolClearedOnNetworkError({ address: 'local' }), {
      cause: new MongoNetworkTimeoutError('monitor timed out'),
    });
    expect(classifyDriverError(monitored)).toBe('timeout');
    expect(isConnectionLostMidCall(monitored)).toBe(true);
  });

  it('reads a socket closed before the TLS setup ended as a failed connect', () => {
    const error = Object.assign(
      new Error('Client network socket disconnected before secure TLS connection was established'),
      { code: 'ECONNRESET' },
    );
    expect(classifyDriverError(error)).toBe('unavailable');
    expect(isConnectionLostMidCall(error)).toBe(false);
  });
});

describe('MySQL JSON depth refusals', () => {
  it.each([
    {
      name: 'PrismaClientKnownRequestError',
      code: 'P2039',
      meta: {
        driverAdapterError: {
          cause: {
            originalCode: '3157',
            originalMessage: 'The JSON document exceeds the maximum depth.',
            kind: 'mysql',
            code: 3157,
            state: '22032',
          },
        },
      },
    },
    Object.assign(new Error('The JSON document exceeds the maximum depth.'), {
      code: 'ER_JSON_DOCUMENT_TOO_DEEP',
    }),
  ])('reports a refused value for $code', (error) => {
    expect(refusalErrorOf(error, 'Doc')).toBeInstanceOf(InvalidFieldValueError);
    expect(isStatementRefusal(error)).toBe(true);
  });

  it('leaves a bare adapter number unclassified', () => {
    expect(refusalErrorOf({ code: '3157' }, 'Doc')).toBeUndefined();
  });
});
