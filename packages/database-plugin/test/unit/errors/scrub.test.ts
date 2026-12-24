import { describe, expect, it } from 'vitest';
import { serializeError } from '@setu-ts/common';
import { classifyDriverError } from '../../../src/errors/classify.ts';
import { scrubDriverError } from '../../../src/errors/scrub.ts';

function queryError(cause?: unknown): Error & { query: string; params: unknown[] } {
  return Object.assign(
    new Error(
      'Failed query: select $1\nparams: private-email',
      cause === undefined ? undefined : { cause },
    ),
    {
      query: 'select $1',
      params: ['private-email'],
      stack:
        'Error: Failed query: select $1\nparams: private-email\n    at query (driver.js:1:2)\n    at run (app.js:2:3)',
    },
  );
}

function everything(error: unknown): string {
  const parts: string[] = [];
  let node: unknown = error;
  while (node instanceof Error) {
    parts.push(node.message, node.stack ?? '');
    const own: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(node)) {
      if (key !== 'cause') own[key] = (node as unknown as Record<string, unknown>)[key];
    }
    parts.push(JSON.stringify(own));
    const adapterError = (node as unknown as { meta?: { driverAdapterError?: unknown } }).meta
      ?.driverAdapterError;
    if (adapterError instanceof Error) {
      parts.push(adapterError.message, JSON.stringify(adapterError.cause));
    }
    node = node.cause;
  }
  return parts.join('\n');
}

describe('scrubDriverError', () => {
  it('keeps SQL, frames, name and cause, and drops the entire multiline header and params', () => {
    const cause = Object.assign(new Error('driver rejected'), { code: '40001' });
    const original = queryError(cause);
    original.name = 'DrizzleQueryError';
    const clean = scrubDriverError(original) as Error & { query: string };
    expect(clean).not.toBe(original);
    expect(clean.message).toBe('Failed query: select $1');
    expect(clean.stack).toBe(
      'Failed query: select $1\n    at query (driver.js:1:2)\n    at run (app.js:2:3)',
    );
    expect(clean.name).toBe(original.name);
    expect(clean.query).toBe('select $1');
    expect(Object.hasOwn(clean, 'params')).toBe(false);
    expect(clean.cause).toBe(cause);
    expect(original.message).toContain('private-email');
  });

  it('uses just the clean message when frames or stack are absent', () => {
    for (const stack of ['header\nparams: private-email', undefined]) {
      const error = queryError();
      if (stack === undefined) delete error.stack;
      else error.stack = stack;
      expect((scrubDriverError(error) as Error).stack).toBe('Failed query: select $1');
    }
  });

  it('returns non-Drizzle shapes unchanged', () => {
    const inherited = Object.create({ query: 'select $1', params: [] }) as object;
    for (const error of [
      null,
      'failed',
      1,
      {},
      new Error('ordinary'),
      inherited,
      Object.assign(new Error('Failed query: x'), { query: 1, params: [] }),
      Object.assign(new Error('Failed query: x'), { query: 'x', params: 'secret' }),
      Object.assign(new Error('ordinary'), { query: 'x', params: [] }),
      Object.assign(new Error('Failed query: x'), { query: 'x' }),
    ])
      expect(scrubDriverError(error)).toBe(error);
  });

  it('scrubs nested query nodes while retaining ordinary driver nodes', () => {
    const driver = new Error('driver');
    const inner = queryError(driver);
    const outer = queryError(inner);
    const clean = scrubDriverError(outer) as Error;
    expect(clean.cause).not.toBe(inner);
    expect((clean.cause as Error).cause).toBe(driver);
    const wrapper = new Error('wrapper', { cause: queryError(driver) });
    expect(scrubDriverError(wrapper)).toBe(wrapper);
    expect((wrapper.cause as Error).message).toBe('Failed query: select $1');
  });

  it('uses the classifier depth bound and terminates cyclic chains', () => {
    const beyond = queryError();
    let head: Error = beyond;
    for (let n = 0; n < 5; n++) head = new Error('wrapper', { cause: head });
    expect(scrubDriverError(head)).toBe(head);
    expect(beyond.message).toContain('private-email');
    const cyclic = new Error('cycle');
    cyclic.cause = cyclic;
    expect(scrubDriverError(cyclic)).toBe(cyclic);
  });

  it('preserves scalar causes and relinks query cycles exclusively to scrubbed nodes', () => {
    const scalar = scrubDriverError(queryError('driver rejected')) as Error;
    expect(scalar.cause).toBe('driver rejected');
    const self = queryError();
    self.cause = self;
    const clean = scrubDriverError(self) as Error;
    expect(clean.cause).toBe(clean);
    expect(clean.message).not.toContain('private-email');
    const a = queryError();
    const b = queryError(a);
    a.cause = b;
    const pair = scrubDriverError(a) as Error;
    expect((pair.cause as Error).cause).toBe(pair);
    expect((pair.cause as Error).message).not.toContain('private-email');
  });

  it('copies a frozen wrapper instead of throwing, so the error path never becomes the fault', () => {
    const outer = Object.freeze(
      Object.assign(new Error('wrapper', { cause: queryError() }), { code: 'E_WRAP' }),
    );
    const clean = scrubDriverError(outer) as Error & { code?: string };
    expect(clean).not.toBe(outer);
    expect(clean.message).toBe('wrapper');
    expect(clean.code).toBe('E_WRAP');
    expect((clean.cause as Error).message).toBe('Failed query: select $1');
    expect(JSON.stringify(clean.cause)).not.toContain('private-email');
    expect((outer.cause as Error).message).toContain('private-email');
  });

  it('copies a frozen wrapper with an own enumerable name without throwing', () => {
    class Refusal extends Error {
      constructor() {
        super('refused', { cause: queryError() });
        this.name = 'Refusal';
      }
    }
    const outer = Object.freeze(new Refusal());
    const clean = scrubDriverError(outer) as Error;
    expect(clean.name).toBe('Refusal');
    expect(clean.message).toBe('refused');
    expect(JSON.stringify(clean.cause)).not.toContain('private-email');
  });

  it('rebuilds a SQLSTATE class 22 cause from its code, dropping the quoted input', () => {
    const pg = Object.assign(new Error('invalid input syntax for type uuid: "canary-22p02"'), {
      code: '22P02',
      severity: 'ERROR',
      where: "unnamed portal parameter $1 = 'canary-22p02'",
      stack: 'error: invalid input syntax for type uuid: "canary-22p02"\n    at parse (pg.js:1:1)',
    });
    const clean = scrubDriverError(queryError(pg)) as Error;
    const cause = clean.cause as Error & { code?: string; severity?: string };
    expect(cause.message).toBe('Data exception (SQLSTATE 22P02)');
    expect(cause.stack).toBe('Data exception (SQLSTATE 22P02)\n    at parse (pg.js:1:1)');
    expect(cause.code).toBe('22P02');
    expect(cause.severity).toBe('ERROR');
    expect(JSON.stringify({ ...cause, m: cause.message, s: cause.stack })).not.toContain(
      'canary-22p02',
    );
  });

  it('leaves codes outside the scrub rules and code-less errors untouched', () => {
    for (const code of [
      '23505',
      '40001',
      'ER_DATA_TOO_LONG',
      'WARN_DATA_TRUNCATED',
      'ER_LOCK_DEADLOCK',
      '2200',
      '22p02',
    ]) {
      const node = Object.assign(new Error(`keep ${code}`), { code });
      expect(scrubDriverError(node)).toBe(node);
    }
  });

  it('returns normally when a driver error accessor throws (R2-F5)', () => {
    const throwing = (target: Error, key: string): Error =>
      Object.defineProperty(target, key, {
        get() {
          throw new Error(`accessor ${key}`);
        },
      });
    for (const key of ['code', 'stack', 'severity', 'message', 'name']) {
      const node = Object.assign(new Error('invalid input syntax for type uuid: "canary-r2"'), {
        code: '22P02',
        severity: 'ERROR',
      });
      throwing(node, key);
      expect(() => scrubDriverError(queryError(node))).not.toThrow();
    }
    // A data exception whose stack throws still loses the quoted value.
    const stackless = throwing(
      Object.assign(new Error('invalid input syntax for type uuid: "canary-r2"'), {
        code: '22P02',
      }),
      'stack',
    );
    const cause = (scrubDriverError(queryError(stackless)) as Error).cause as Error;
    expect(cause.message).toBe('Data exception (SQLSTATE 22P02)');
    expect(cause.stack).toBe('Data exception (SQLSTATE 22P02)');
    // A Drizzle wrapper whose stack throws is scrubbed with no frames.
    const wrapper = throwing(queryError(), 'stack');
    expect((scrubDriverError(wrapper) as Error).stack).toBe('Failed query: select $1');
    // A frozen wrapper with a throwing own getter is copied without throwing.
    const frozen = Object.freeze(
      Object.defineProperty(new Error('wrapper', { cause: queryError() }), 'detail', {
        enumerable: true,
        get() {
          throw new Error('accessor detail');
        },
      }),
    );
    const copy = scrubDriverError(frozen) as Error & { detail?: unknown };
    expect(copy).not.toBe(frozen);
    expect(copy.detail).toBeUndefined();
  });
});

describe('scrubDriverError — MySQL messages that quote the input', () => {
  function mysqlError(code: string, errno: number, message: string): Error {
    return Object.assign(new Error(message), {
      code,
      errno,
      sqlState: 'HY000',
      sqlMessage: message,
      sql: "insert into `users` (`email`) values ('private-canary')",
      stack: `Error: ${message}\n    at PromisePool.query (mysql2.js:1:2)`,
    });
  }

  function drizzleError(cause: unknown): Error {
    const query = 'insert into `users` (`email`) values (?)';
    return Object.assign(new Error(`Failed query: ${query}\nparams: private-canary`, { cause }), {
      query,
      params: ['private-canary'],
    });
  }

  it('rebuilds a 1366 wrong-type error without the quoted value, sqlMessage or sql', () => {
    const original = drizzleError(
      mysqlError(
        'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
        1366,
        "Incorrect integer value: 'private-canary' for column 'qty' at row 1",
      ),
    );
    expect(everything(original)).toContain('private-canary');
    const clean = scrubDriverError(original) as Error;
    expect(everything(clean)).not.toContain('private-canary');
    const cause = clean.cause as Error & { code?: string; errno?: number };
    expect(cause.message).toBe('Refused value (MySQL ER_TRUNCATED_WRONG_VALUE_FOR_FIELD)');
    expect(cause.stack).toBe(
      'Refused value (MySQL ER_TRUNCATED_WRONG_VALUE_FOR_FIELD)\n    at PromisePool.query (mysql2.js:1:2)',
    );
    expect(cause.code).toBe('ER_TRUNCATED_WRONG_VALUE_FOR_FIELD');
    expect(cause.errno).toBe(1366);
    expect(Object.hasOwn(cause, 'sql')).toBe(false);
    expect(Object.hasOwn(cause, 'sqlMessage')).toBe(false);
  });

  for (const [code, errno, form, message] of [
    [
      'ER_TRUNCATED_WRONG_VALUE',
      1292,
      'datetime',
      "Incorrect datetime value: 'private-canary' for column 'd' at row 1",
    ],
    [
      'ER_TRUNCATED_WRONG_VALUE',
      1292,
      'double',
      "Truncated incorrect DOUBLE value: 'private-canary'",
    ],
    ['ER_WRONG_VALUE', 1525, 'timestamp', "Incorrect TIMESTAMP value: 'private-canary'"],
    [
      'ER_WRONG_VALUE_FOR_TYPE',
      1411,
      'function',
      "Incorrect datetime value: 'private-canary' for function str_to_date",
    ],
    [
      'ER_NO_PARTITION_FOR_GIVEN_VALUE',
      1526,
      'partition',
      'Table has no partition for value private-canary',
    ],
    [
      'ER_DATA_OUT_OF_RANGE',
      1690,
      'expression',
      "BIGINT value is out of range in '(private-canary + 1)'",
    ],
    [
      'ER_CANNOT_CONVERT_STRING',
      3854,
      'charset',
      "Cannot convert string 'private-canary' from utf8mb4 to latin1",
    ],
  ] as const) {
    it(`rebuilds a ${errno} refused-value error (${form}) without the quoted value`, () => {
      const original = drizzleError(mysqlError(code, errno, message));
      expect(everything(original)).toContain('private-canary');
      const clean = scrubDriverError(original) as Error;
      expect(everything(clean)).not.toContain('private-canary');
      const cause = clean.cause as Error & { code?: string; errno?: number };
      expect(cause.message).toBe(`Refused value (MySQL ${code})`);
      expect(cause.stack).toBe(
        `Refused value (MySQL ${code})\n    at PromisePool.query (mysql2.js:1:2)`,
      );
      expect(cause.code).toBe(code);
      expect(cause.errno).toBe(errno);
      expect(Object.hasOwn(cause, 'sql')).toBe(false);
      expect(Object.hasOwn(cause, 'sqlMessage')).toBe(false);
    });
  }

  it('rebuilds a 1062 duplicate entry keeping the key name but not the value', () => {
    const original = drizzleError(
      mysqlError('ER_DUP_ENTRY', 1062, "Duplicate entry 'private-canary' for key 'users.email'"),
    );
    expect(everything(original)).toContain('private-canary');
    const clean = scrubDriverError(original) as Error;
    expect(everything(clean)).not.toContain('private-canary');
    const cause = clean.cause as Error & { code?: string; errno?: number };
    expect(cause.message).toBe("Duplicate entry for key 'users.email' (MySQL ER_DUP_ENTRY)");
    expect(cause.stack).toBe(
      "Duplicate entry for key 'users.email' (MySQL ER_DUP_ENTRY)\n    at PromisePool.query (mysql2.js:1:2)",
    );
    expect(cause.code).toBe('ER_DUP_ENTRY');
    expect(cause.errno).toBe(1062);
    expect(Object.hasOwn(cause, 'sql')).toBe(false);
    expect(Object.hasOwn(cause, 'sqlMessage')).toBe(false);
  });

  it('reads the key only from the anchored suffix and only identifier characters', () => {
    const imitated = drizzleError(
      mysqlError(
        'ER_DUP_ENTRY',
        1062,
        "Duplicate entry 'x' for key 'private-canary' for key 'users.email'",
      ),
    );
    const cleanImitated = scrubDriverError(imitated) as Error;
    expect((cleanImitated.cause as Error).message).toBe(
      "Duplicate entry for key 'users.email' (MySQL ER_DUP_ENTRY)",
    );
    expect(everything(cleanImitated)).not.toContain('private-canary');
    const accented = drizzleError(
      mysqlError('ER_DUP_ENTRY', 1062, "Duplicate entry 'private-canary' for key 'clé'"),
    );
    const cleanAccented = scrubDriverError(accented) as Error;
    expect((cleanAccented.cause as Error).message).toBe('Duplicate entry (MySQL ER_DUP_ENTRY)');
    expect(everything(cleanAccented)).not.toContain('private-canary');
  });

  it('leaves a data-too-long error untouched under the Drizzle wrapper', () => {
    const inner = mysqlError('ER_DATA_TOO_LONG', 1406, "Data too long for column 'name' at row 1");
    const clean = scrubDriverError(drizzleError(inner)) as Error;
    expect(clean.cause).toBe(inner);
    expect(inner.message).toBe("Data too long for column 'name' at row 1");
  });

  it('keeps no own errno when the 1366 error has none', () => {
    const inner = mysqlError(
      'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD',
      1366,
      "Incorrect integer value: 'private-canary' for column 'qty' at row 1",
    );
    delete (inner as { errno?: number }).errno;
    const clean = scrubDriverError(drizzleError(inner)) as Error;
    expect(Object.hasOwn(clean.cause as Error, 'errno')).toBe(false);
  });
});

describe("scrubDriverError — MongoDB's duplicate key", () => {
  function mongoDuplicate(message: string, code: unknown = 11000): Error {
    return Object.assign(new Error(message), {
      name: 'MongoServerError',
      code,
      keyPattern: { email: 1 },
      keyValue: { email: 'private-canary' },
      errorResponse: { errmsg: message, keyValue: { email: 'private-canary' } },
      stack: `MongoServerError: ${message}\n    at Connection.command (connection.js:1:2)`,
    });
  }

  it('keeps the code, the name, the frames and the index, and drops the value', () => {
    const original = mongoDuplicate(
      'E11000 duplicate key error collection: app.users index: email_1 dup key: { email: "private-canary" }',
    );
    expect(everything(original)).toContain('private-canary');
    const clean = scrubDriverError(original) as Error & { code?: unknown };
    expect(everything(clean)).not.toContain('private-canary');
    expect(clean.message).toBe("Duplicate key for index 'email_1' (MongoDB 11000)");
    expect(clean.name).toBe('MongoServerError');
    expect(clean.stack).toBe(
      "Duplicate key for index 'email_1' (MongoDB 11000)\n    at Connection.command (connection.js:1:2)",
    );
    expect(clean.code).toBe(11000);
    for (const field of ['keyValue', 'errorResponse']) {
      expect(Object.hasOwn(clean, field)).toBe(false);
    }
    expect(classifyDriverError(clean, 'mongodb')).toBe('duplicate');
  });

  for (const [shape, message, expected] of [
    [
      'a server prefix',
      'Plan executor error during findAndModify :: caused by :: E11000 duplicate key error collection: app.users index: email_1 dup key: { email: "private-canary" }',
      "Duplicate key for index 'email_1' (MongoDB 11000)",
    ],
    [
      'a collation',
      'E11000 duplicate key error collection: app.users index: email_1 collation: { locale: "en", strength: 2 } dup key: { email: "private-canary" }',
      "Duplicate key for index 'email_1' (MongoDB 11000)",
    ],
    [
      'an index name with a space',
      'E11000 duplicate key error collection: app.users index: by email dup key: { email: "private-canary" }',
      "Duplicate key for index 'by email' (MongoDB 11000)",
    ],
    [
      'a value that imitates the message',
      'E11000 duplicate key error collection: app.users index: email_1 dup key: { email: "E11000 duplicate key error collection: a index: private-canary dup key: " }',
      "Duplicate key for index 'email_1' (MongoDB 11000)",
    ],
    [
      'no index before the values',
      'E11000 duplicate key error dup key: { email: " index: private-canary dup key: " }',
      'Duplicate key (MongoDB 11000)',
    ],
    [
      'no marker before the values',
      'E11000 duplicate key error index: private-canary',
      'Duplicate key (MongoDB 11000)',
    ],
  ] as const) {
    it(`reads the index only from the server's own text: ${shape}`, () => {
      const clean = scrubDriverError(mongoDuplicate(message)) as Error;
      expect(clean.message).toBe(expected);
      expect(everything(clean)).not.toContain('private-canary');
    });
  }

  it('cleans one behind an application error and leaves look-alikes alone', () => {
    const wrapped = new Error('sign-up failed', {
      cause: mongoDuplicate('E11000 duplicate key error index: x dup key: { : "private-canary" }'),
    });
    expect(everything(scrubDriverError(wrapped))).not.toContain('private-canary');
    const otherCode = mongoDuplicate('E11000 duplicate key error', 121);
    expect(scrubDriverError(otherCode)).toBe(otherCode);
    const otherText = mongoDuplicate('order 11000 is closed');
    expect(scrubDriverError(otherText)).toBe(otherText);
  });
});

describe('scrubDriverError — Prisma errors that embed the driver message', () => {
  function rawStatementError(
    originalCode: string,
    kind: string,
    originalMessage: string,
  ): Error & { code: string; meta: { driverAdapterError: Error } } {
    const message =
      '\nInvalid `prisma.$queryRawUnsafe()` invocation:\n\n\n' +
      `Raw query failed. Code: \`${originalCode}\`. Message: \`${originalMessage}\``;
    const driverAdapterError = new Error('Driver adapter error', {
      cause: { originalCode, originalMessage, kind },
    });
    driverAdapterError.name = 'DriverAdapterError';
    return Object.assign(new Error(message), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      clientVersion: '7.10.1',
      meta: { driverAdapterError },
      stack: `PrismaClientKnownRequestError: ${message}\n    at handleRequestError (runtime.js:1:2)`,
    });
  }

  it('rebuilds the wrapper when the driver error quotes the value, keeping classification', () => {
    const cases = [
      [
        '1062',
        'UniqueConstraintViolation',
        "Duplicate entry 'private-canary' for key 'account.PRIMARY'",
        "Raw query failed (P2010): Duplicate entry for key 'account.PRIMARY' (MySQL ER_DUP_ENTRY)",
        'duplicate',
      ],
      [
        '1366',
        'mysql',
        "Incorrect integer value: 'private-canary' for column 'qty' at row 1",
        'Raw query failed (P2010): Refused value (MySQL ER_TRUNCATED_WRONG_VALUE_FOR_FIELD)',
        null,
      ],
      [
        '1292',
        'mysql',
        "Incorrect datetime value: 'private-canary' for column 'd' at row 1",
        'Raw query failed (P2010): Refused value (MySQL ER_TRUNCATED_WRONG_VALUE)',
        null,
      ],
      [
        '1525',
        'mysql',
        "Incorrect TIMESTAMP value: 'private-canary'",
        'Raw query failed (P2010): Refused value (MySQL ER_WRONG_VALUE)',
        null,
      ],
      [
        '1411',
        'mysql',
        "Incorrect datetime value: 'private-canary' for function str_to_date",
        'Raw query failed (P2010): Refused value (MySQL ER_WRONG_VALUE_FOR_TYPE)',
        null,
      ],
      [
        '1526',
        'mysql',
        'Table has no partition for value private-canary',
        'Raw query failed (P2010): Refused value (MySQL ER_NO_PARTITION_FOR_GIVEN_VALUE)',
        null,
      ],
      [
        '1690',
        'mysql',
        "BIGINT value is out of range in '(private-canary + 1)'",
        'Raw query failed (P2010): Refused value (MySQL ER_DATA_OUT_OF_RANGE)',
        null,
      ],
      [
        '3854',
        'mysql',
        "Cannot convert string 'private-canary' from utf8mb4 to latin1",
        'Raw query failed (P2010): Refused value (MySQL ER_CANNOT_CONVERT_STRING)',
        null,
      ],
      [
        '22003',
        'ValueOutOfRange',
        'value "private-canary" is out of range for type integer',
        'Raw query failed (P2010): Data exception (SQLSTATE 22003)',
        null,
      ],
    ] as const;
    for (const [originalCode, kind, originalMessage, expected, expectedClass] of cases) {
      const original = rawStatementError(originalCode, kind, originalMessage);
      expect(everything(original)).toContain('private-canary');
      const clean = scrubDriverError(original) as Error & { code?: string };
      expect(clean).not.toBe(original);
      expect(everything(clean)).not.toContain('private-canary');
      expect(clean.message).toBe(expected);
      expect(clean.name).toBe('PrismaClientKnownRequestError');
      expect(clean.code).toBe('P2010');
      expect(clean.stack).toBe(`${expected}\n    at handleRequestError (runtime.js:1:2)`);
      expect(classifyDriverError(clean, 'prisma')).toBe(classifyDriverError(original, 'prisma'));
      expect(classifyDriverError(clean, 'prisma')).toBe(expectedClass);
    }
  });

  it('leaves driver codes outside the scrub rules on the same object', () => {
    const cases = [
      ['1406', 'LengthMismatch', "Data too long for column 'code' at row 1"],
      [
        '1213',
        'TransactionWriteConflict',
        'Deadlock found when trying to get lock; try restarting transaction',
      ],
    ] as const;
    for (const [originalCode, kind, originalMessage] of cases) {
      const original = rawStatementError(originalCode, kind, originalMessage);
      const clean = scrubDriverError(original) as Error;
      expect(clean).toBe(original);
      expect(clean.message).toContain(originalMessage);
    }
  });

  it('leaves a P2002 unique violation untouched even with a 1062 adapter cause', () => {
    const original = rawStatementError(
      '1062',
      'UniqueConstraintViolation',
      "Duplicate entry 'private-canary' for key 'account.PRIMARY'",
    );
    original.code = 'P2002';
    expect(scrubDriverError(original)).toBe(original);
    expect(original.message).toContain('private-canary');
  });

  it('rebuilds a P2039 model-query error with the database-error prefix', () => {
    const original = rawStatementError(
      '1366',
      'mysql',
      "Incorrect integer value: 'private-canary' for column 'qty' at row 1",
    );
    original.code = 'P2039';
    original.message = original.message.replace('Raw query failed.', 'Database error.');
    original.stack = `PrismaClientKnownRequestError: ${original.message}\n    at handleRequestError (runtime.js:1:2)`;
    expect(everything(original)).toContain('private-canary');
    const clean = scrubDriverError(original) as Error & { code?: string };
    expect(everything(clean)).not.toContain('private-canary');
    expect(clean.message).toBe(
      'Database error (P2039): Refused value (MySQL ER_TRUNCATED_WRONG_VALUE_FOR_FIELD)',
    );
    expect(clean.code).toBe('P2039');
  });

  for (const [originalCode, message, driverName] of [
    ['1292', "Truncated incorrect DOUBLE value: 'private-canary'", 'ER_TRUNCATED_WRONG_VALUE'],
    ['1525', "Incorrect TIMESTAMP value: 'private-canary'", 'ER_WRONG_VALUE'],
  ] as const) {
    it(`rebuilds a P2039 model-query error over a ${originalCode} refused value`, () => {
      const original = rawStatementError(originalCode, 'mysql', message);
      original.code = 'P2039';
      original.message = original.message.replace('Raw query failed.', 'Database error.');
      original.stack = `PrismaClientKnownRequestError: ${original.message}\n    at handleRequestError (runtime.js:1:2)`;
      expect(everything(original)).toContain('private-canary');
      const clean = scrubDriverError(original) as Error & { code?: string };
      expect(everything(clean)).not.toContain('private-canary');
      expect(clean.message).toBe(`Database error (P2039): Refused value (MySQL ${driverName})`);
      expect(clean.code).toBe('P2039');
    });
  }

  it('leaves a P2010 whose adapter cause carries only a kind untouched', () => {
    const original = rawStatementError(
      '1062',
      'UniqueConstraintViolation',
      "Duplicate entry 'private-canary' for key 'account.PRIMARY'",
    );
    original.meta.driverAdapterError.cause = { kind: 'SocketTimeout' };
    expect(scrubDriverError(original)).toBe(original);
  });

  it('rebuilds without a kind when the adapter cause carries none', () => {
    const original = rawStatementError(
      '1062',
      'UniqueConstraintViolation',
      "Duplicate entry 'private-canary' for key 'account.PRIMARY'",
    );
    original.meta.driverAdapterError.cause = {
      originalCode: '1062',
      originalMessage: "Duplicate entry 'private-canary' for key 'account.PRIMARY'",
    };
    const clean = scrubDriverError(original) as Error & {
      meta: { driverAdapterError: { cause: Record<string, unknown> } };
    };
    expect(clean.message).toBe(
      "Raw query failed (P2010): Duplicate entry for key 'account.PRIMARY' (MySQL ER_DUP_ENTRY)",
    );
    expect(Object.hasOwn(clean.meta.driverAdapterError.cause, 'kind')).toBe(false);
    expect(everything(clean)).not.toContain('private-canary');
  });

  it('returns a P2010 whose meta accessor throws without throwing', () => {
    const original = rawStatementError(
      '1062',
      'UniqueConstraintViolation',
      "Duplicate entry 'private-canary' for key 'account.PRIMARY'",
    );
    Object.defineProperty(original, 'meta', {
      get() {
        throw new Error('accessor meta');
      },
    });
    expect(() => scrubDriverError(original)).not.toThrow();
    expect(scrubDriverError(original)).toBe(original);
  });
});

describe('scrubDriverError — a frame-shaped line inside a bound value (M113g audit L6)', () => {
  const forgedValue = 'x\n    at FORGED_FRAME (evil.js:1:1)';

  it('drops a forged frame and every later header line, keeping the real frames', () => {
    const message = `Failed query: select $1, $2\nparams: ${forgedValue},private-key`;
    const original = Object.assign(new Error(message), {
      query: 'select $1, $2',
      params: [forgedValue, 'private-key'],
      stack: `DrizzleQueryError: ${message}\n    at query (driver.js:1:2)`,
    });
    const clean = scrubDriverError(original) as Error;
    expect(clean.stack).toBe('Failed query: select $1, $2\n    at query (driver.js:1:2)');
    expect(clean.stack).not.toContain('FORGED_FRAME');
    expect(clean.stack).not.toContain('private-key');
  });

  it('drops a forged frame from a class 22 data exception header', () => {
    const message = `invalid input syntax for type integer: "${forgedValue}"`;
    const pg = Object.assign(new Error(message), {
      code: '22P02',
      stack: `error: ${message}\n    at parse (pg.js:3:4)`,
    });
    const clean = scrubDriverError(pg) as Error;
    expect(clean.stack).toBe('Data exception (SQLSTATE 22P02)\n    at parse (pg.js:3:4)');
  });

  it('keeps no frames when the original message is not on the stack', () => {
    const pg = Object.assign(new Error('value "private"'), {
      code: '22P02',
      stack: 'unrelated header\n    at parse (pg.js:3:4)',
    });
    expect((scrubDriverError(pg) as Error).stack).toBe('Data exception (SQLSTATE 22P02)');
  });

  it('keeps the frames of an error whose message is empty', () => {
    const pg = Object.assign(new Error(''), {
      code: '22P02',
      stack: 'error\n    at parse (pg.js:3:4)',
    });
    expect((scrubDriverError(pg) as Error).stack).toBe(
      'Data exception (SQLSTATE 22P02)\n    at parse (pg.js:3:4)',
    );
  });

  it('scrubs the members of a grouped error, in place and under a cause', () => {
    const ordinary = new Error('ordinary');
    const group = new AggregateError([queryError(), ordinary, 'text', queryError()], 'all failed');
    expect(scrubDriverError(group)).toBe(group);
    expect(
      group.errors.map((member: Error | string) =>
        typeof member === 'string' ? member : member.message,
      ),
    ).toEqual(['Failed query: select $1', 'ordinary', 'text', 'Failed query: select $1']);
    expect(group.errors[1]).toBe(ordinary);
    expect(Object.keys(group)).not.toContain('errors');
    expect(JSON.stringify(serializeError(group))).not.toContain('private-email');

    const nested = new Error('wrapper', {
      cause: new AggregateError([new AggregateError([queryError()], 'inner')], 'outer'),
    });
    expect(JSON.stringify(serializeError(scrubDriverError(nested)))).not.toContain('private-email');
  });

  it('copies a frozen group as a group, and leaves a clean one alone', () => {
    const frozen = Object.freeze(new AggregateError([queryError()], 'all failed'));
    const clean = scrubDriverError(frozen) as AggregateError;
    expect(clean).not.toBe(frozen);
    expect(clean).toBeInstanceOf(AggregateError);
    expect(clean.message).toBe('all failed');
    expect((clean.errors[0] as Error).message).toBe('Failed query: select $1');

    const members = [new Error('a')];
    const untouched = new AggregateError(members, 'all failed');
    const before = untouched.errors;
    expect(scrubDriverError(untouched)).toBe(untouched);
    expect(untouched.errors).toBe(before);
  });

  it('links a replaced error that two members share', () => {
    const shared = Object.freeze(new Error('wrapper', { cause: queryError() }));
    const group = new AggregateError(
      [new Error('a', { cause: shared }), new Error('b', { cause: shared })],
      'all failed',
    );
    scrubDriverError(group);
    for (const member of group.errors as Error[]) {
      expect(((member.cause as Error).cause as Error).message).toBe('Failed query: select $1');
    }
  });

  it('cleans a large group up to the budget, and keeps the members past it', () => {
    const group = new AggregateError(
      Array.from({ length: 5000 }, () => queryError()),
      'all failed',
    );
    scrubDriverError(group);
    const messages = group.errors.map((member: Error) => member.message);
    const cleaned = 8 + 4096;
    expect(messages).toHaveLength(5000);
    expect(new Set(messages.slice(0, cleaned))).toEqual(new Set(['Failed query: select $1']));
    expect(messages[cleaned]).toContain('private-email');
  });

  it('leaves an application error with thousands of items as it is', () => {
    class ImportError extends Error {
      constructor(readonly errors: readonly unknown[]) {
        super('import failed');
      }
    }
    for (const rows of [
      new Array<string>(5000).fill('text'),
      Array.from({ length: 5000 }, (_, row) => ({ row })),
    ]) {
      for (const error of [new ImportError(rows), Object.freeze(new ImportError(rows))]) {
        expect(scrubDriverError(error)).toBe(error);
        expect(error.errors).toBe(rows);
      }
    }
  });

  it('bounds the work for an errors array of absurd length', () => {
    const members: unknown[] = [queryError()];
    members.length = 4_000_000_000;
    const error = Object.assign(new Error('grouped'), { errors: members });
    scrubDriverError(error);
    expect((error.errors[0] as Error).message).toBe('Failed query: select $1');
    expect(error.errors).toHaveLength(8 + 4096 + 100_000);
  });

  it('cleans what a log prints after a large nested group', () => {
    const inner = new AggregateError(
      Array.from({ length: 9000 }, () => queryError()),
      'inner',
    );
    const second = new AggregateError([queryError()], 'second');
    const outer = new AggregateError([inner, second], 'outer');
    scrubDriverError(outer);
    expect((second.errors[0] as Error).message).toBe('Failed query: select $1');
    expect(JSON.stringify(serializeError(outer))).not.toContain('private-email');
  });

  it('cleans an error first reached at the depth limit and again nearer the root', () => {
    for (const deepFirst of [true, false]) {
      const shared = new Error('shared', { cause: queryError() });
      let wrapped = shared;
      for (const name of ['w1', 'w2', 'w3']) wrapped = new Error(name, { cause: wrapped });
      const members = deepFirst ? [wrapped, shared] : [shared, wrapped];
      const group = new AggregateError(members, 'all failed');
      expect(JSON.stringify(serializeError(scrubDriverError(group)))).not.toContain(
        'private-email',
      );
    }
  });

  it('cleans the readable members beside one that throws', () => {
    const members: unknown[] = [queryError(), queryError()];
    Object.defineProperty(members, 0, {
      get: () => {
        throw new Error('hostile');
      },
    });
    const error = Object.assign(new Error('grouped'), { errors: members });
    scrubDriverError(error);
    expect((error.errors[1] as Error).message).toBe('Failed query: select $1');
  });

  it('never iterates what an errors array returns from its own methods', () => {
    const members = Object.assign([queryError()], { slice: () => 5, map: () => 5 });
    const error = Object.assign(new Error('grouped'), { errors: members as unknown[] });
    expect(scrubDriverError(error)).toBe(error);
    expect((error.errors[0] as Error).message).toBe('Failed query: select $1');
  });

  it('copies a frozen group that its own member points back at', () => {
    const member = new Error('member') as Error & { cause?: unknown };
    const group = new AggregateError([member, queryError()], 'all failed');
    member.cause = group;
    const clean = scrubDriverError(Object.freeze(group)) as AggregateError;
    expect(clean).not.toBe(group);
    expect(clean.errors[0]).toBe(member);
    expect(member.cause).toBe(clean);
    expect(JSON.stringify(serializeError(clean))).not.toContain('private-email');
  });

  it('keeps an errors field that is not a group on a copied error', () => {
    const form = Object.freeze(
      Object.assign(new Error('form', { cause: queryError() }), { errors: { email: 'taken' } }),
    );
    const clean = scrubDriverError(form) as Error & { errors: unknown };
    expect(clean).not.toBe(form);
    expect(clean.errors).toEqual({ email: 'taken' });
    expect((clean.cause as Error).message).toBe('Failed query: select $1');
  });

  it('does not make the errors of a copied application error printable', () => {
    const form = Object.freeze(
      Object.assign(new Error('form', { cause: queryError() }), { errors: ['canary taken'] }),
    );
    expect(JSON.stringify(serializeError(form))).not.toContain('canary');
    const clean = scrubDriverError(form) as Error & { errors: unknown };
    expect(clean).not.toBe(form);
    expect(clean).not.toBeInstanceOf(AggregateError);
    expect(clean.errors).toEqual(['canary taken']);
    expect(JSON.stringify(serializeError(clean))).not.toContain('canary');
  });

  it('writes the cleaned error over an accessor that builds a new one on each read', () => {
    class Wrapping extends Error {
      override get cause(): unknown {
        return new Error('wrapped', { cause: queryError() });
      }
    }
    class Grouping extends AggregateError {
      constructor(message: string) {
        super([], message);
        Object.defineProperty(this, 'errors', {
          configurable: true,
          get: () => [new Error('wrapped', { cause: queryError() })],
        });
      }
    }
    for (const error of [
      new Wrapping('outer'),
      new Grouping('outer'),
      Object.freeze(new Wrapping('outer')),
      Object.freeze(new Grouping('outer')),
    ]) {
      expect(JSON.stringify(serializeError(error))).toContain('private-email');
      const clean = JSON.stringify(serializeError(scrubDriverError(error)));
      expect(clean).toContain('Failed query: select $1');
      expect(clean).not.toContain('private-email');
    }
  });

  it('keeps the redact-cause brand on a copied error', () => {
    const branded = new Error('body', {
      cause: Object.freeze(new Error('wrap', { cause: queryError() })),
    });
    Object.defineProperty(branded, Symbol.for('setu.serialize.redact-cause'), { value: true });
    const before = JSON.stringify(serializeError(branded));
    const clean = scrubDriverError(Object.freeze(branded));
    expect(clean).not.toBe(branded);
    expect(JSON.stringify(serializeError(clean))).toBe(before);
  });

  it('keeps the duplicate key name on a copy of an already scrubbed error', () => {
    const duplicate = scrubDriverError(
      Object.assign(new Error("Duplicate entry 'private-canary' for key 'users.email'"), {
        code: 'ER_DUP_ENTRY',
      }),
    ) as Error & { cause?: unknown };
    duplicate.cause = queryError();
    const copy = scrubDriverError(Object.freeze(duplicate)) as Error;
    expect(copy).not.toBe(duplicate);
    expect((scrubDriverError(copy) as Error).message).toBe(
      "Duplicate entry for key 'users.email' (MySQL ER_DUP_ENTRY)",
    );
  });

  it('keeps the duplicate key name when an error is scrubbed twice', () => {
    const once = scrubDriverError(
      queryError(
        Object.assign(new Error("Duplicate entry 'private-canary' for key 'users.email'"), {
          code: 'ER_DUP_ENTRY',
          errno: 1062,
        }),
      ),
    ) as Error;
    const twice = scrubDriverError(new Error('rolled back', { cause: once })) as Error;
    expect(((twice.cause as Error).cause as Error).message).toBe(
      "Duplicate entry for key 'users.email' (MySQL ER_DUP_ENTRY)",
    );
  });

  it('never throws for a proxy that refuses to be read', () => {
    const revoked = (target: object): object => {
      const { proxy, revoke } = Proxy.revocable(target, {});
      revoke();
      return proxy;
    };
    const value = revoked(new Error('gone'));
    expect(scrubDriverError(value)).toBe(value);

    const wrapper = new Error('wrapper', { cause: value });
    expect(scrubDriverError(wrapper)).toBe(wrapper);
    const group = new AggregateError([value, queryError()], 'all failed');
    scrubDriverError(group);
    expect(group.errors[0]).toBe(value);
    expect((group.errors[1] as Error).message).toBe('Failed query: select $1');

    const withRevokedFields = Object.assign(new Error('Failed query: x'), {
      query: 'x',
      params: revoked([]),
      errors: revoked([]),
    });
    expect(scrubDriverError(withRevokedFields)).toBe(withRevokedFields);

    // Readable, but it refuses to be relinked or listed, so it is copied.
    const sealed = new Proxy(new Error('sealed', { cause: queryError() }), {
      defineProperty: () => false,
      ownKeys: () => {
        throw new Error('hostile');
      },
    });
    const copy = scrubDriverError(sealed) as Error;
    expect(copy.message).toBe('sealed');
    expect((copy.cause as Error).message).toBe('Failed query: select $1');
  });
});
