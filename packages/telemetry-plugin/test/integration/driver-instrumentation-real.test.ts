/**
 * REAL database driver instrumentation: each kind loads against its
 * real driver and runs a query carrying an INLINED literal, and the test
 * asserts what the span records.
 *
 * Each test is guarded on the environment variable the database-plugin tests
 * use: `POSTGRES_URL`, `MYSQL_URL`, and `MONGODB_URI`. Missing URLs and
 * missing optional packages mark the corresponding probes as skipped.
 *
 * Assertions per kind:
 * - pg: the statement text is recorded, and with `enhancedDatabaseReporting`
 *   unset no parameter values are.
 * - mysql2: masking is ON by default — the inlined literal does NOT survive
 *   into the recorded statement.
 * - mongodb: the default serializer masks command values — the inlined literal
 *   does NOT survive into the recorded statement.
 *
 * @module
 * @since 0.14.0
 */
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import {
  closeProbe,
  type ProbeInstrumentation,
  realProvider,
  recordedStatement,
} from '../fixtures/driver-probe.ts';
import { mysql2SpanProcessor } from '../../src/instrumentation/mysql2-span-processor.ts';
import { loadOptionalProbePackage } from '../fixtures/optional-probe-package.ts';

import {
  loadMongoDbInstrumentation,
  loadMysql2Instrumentation,
  loadPgInstrumentation,
  mysql2StatementMasker,
} from '../../src/instrumentation/database-instrumentation.ts';
import {
  loadAsyncLocalStorageContextManager,
  registerContextManager,
} from '../../src/tracing/context-manager.ts';

interface PgProbeClient {
  connect(): Promise<void>;
  query(query: string): Promise<unknown>;
  end(): Promise<void>;
}

const requireDriver = createRequire(import.meta.url);

describe('REAL pg instrumentation', () => {
  it('records the statement text and no parameter values (guarded)', async (ctx) => {
    const url = process.env['POSTGRES_URL'];
    if (url === undefined) {
      ctx.skip();
      return;
    }
    const { exporter, provider } = await realProvider(ctx);
    let instrumentation: ProbeInstrumentation | undefined;
    let client: PgProbeClient | undefined;
    try {
      const { instance } = await loadOptionalProbePackage(
        ctx,
        '@opentelemetry/instrumentation-pg',
        () => loadPgInstrumentation(undefined),
      );
      instrumentation = instance as ProbeInstrumentation;
      instrumentation.setTracerProvider(provider);
      instrumentation.enable();
      // The driver uses a CommonJS entry so the instrumentation can patch it.
      const pg = await loadOptionalProbePackage(
        ctx,
        'pg',
        () =>
          requireDriver('pg') as {
            Client: new (config: { connectionString: string }) => PgProbeClient;
          },
      );
      client = new pg.Client({ connectionString: url });
      await client.connect();
      // The inlined literal: what reaches the span is the probe's subject.
      await client.query('SELECT 42 AS answer');
      // The simple processor ends spans synchronously at end(); read before
      // teardown, which must not race the read.
      const statement = recordedStatement(exporter);
      expect(statement).toBeDefined();
      expect(statement).toContain('42');
      // enhancedDatabaseReporting is off: no parameter values attribute on
      // the span that carries the statement.
      const querySpan = exporter
        .getFinishedSpans()
        .find((span) => Object.hasOwn(span.attributes as Record<string, unknown>, 'db.query.text'));
      expect(querySpan).toBeDefined();
      const attrs = querySpan!.attributes as Record<string, unknown>;
      expect(
        Object.hasOwn(attrs, 'db.query.parameters') || Object.hasOwn(attrs, 'db.parameters'),
      ).toBe(false);
    } finally {
      await closeProbe(provider, instrumentation, () => client?.end());
    }
  });
});

describe('REAL mysql2 instrumentation', () => {
  it('sanitizes a finished SDK span before export', async (ctx) => {
    const { exporter, provider } = await realProvider(ctx, [mysql2SpanProcessor(undefined)]);
    try {
      const tracer = provider.getTracer('@opentelemetry/instrumentation-mysql2');
      const span = tracer.startSpan("select\n'private literal'");
      span.setStatus({ code: 2, message: "Duplicate entry 'private-duplicate'" });
      span.end();
      const exported = exporter.getFinishedSpans()[0];
      expect(exported?.name).toBe('SELECT');
      expect(exported?.status.message).toBe('Duplicate entry ?');
    } finally {
      await provider.shutdown();
    }
  });

  it('masks literals in statements, span names and error statuses (guarded)', async (ctx) => {
    const url = process.env['MYSQL_URL'];
    if (url === undefined) {
      ctx.skip();
      return;
    }
    const { exporter, provider } = await realProvider(ctx, [mysql2SpanProcessor(undefined)]);
    let instrumentation: ProbeInstrumentation | undefined;
    let connection: import('mysql2/promise').Connection | undefined;
    try {
      const { instance } = await loadOptionalProbePackage(
        ctx,
        '@opentelemetry/instrumentation-mysql2',
        () => loadMysql2Instrumentation(undefined),
      );
      instrumentation = instance as ProbeInstrumentation;
      instrumentation.setTracerProvider(provider);
      instrumentation.enable();
      const mysql = await loadOptionalProbePackage(
        ctx,
        'mysql2/promise',
        () => requireDriver('mysql2/promise') as typeof import('mysql2/promise'),
      );
      connection = await mysql.createConnection({ uri: url, allowPublicKeyRetrieval: true });
      // The inlined literal must NOT survive: masking is on by default.
      await connection.query(
        "SELECT\n'private literal' AS marker, 42 AS answer, 0xDEADBEEF AS token",
      );
      const statement = recordedStatement(exporter, 'full_query_text');
      expect(statement).toBeDefined();
      expect(statement).not.toContain('42');
      expect(statement).not.toMatch(/deadbeef/i);
      expect(statement).toContain('?');
      expect(exporter.getFinishedSpans()[0]?.name).toBe('SELECT');
      await connection.query(
        'CREATE TEMPORARY TABLE telemetry_probe (token VARCHAR(64) PRIMARY KEY)',
      );
      const insert = "INSERT INTO telemetry_probe VALUES ('private-duplicate')";
      await connection.query(insert);
      await expect(connection.query(insert)).rejects.toThrow('private-duplicate');
      const errorSpan = exporter.getFinishedSpans().find((span) => span.status.code === 2);
      expect(errorSpan?.status.message).toContain('Duplicate entry ?');
      expect(errorSpan?.status.message).not.toContain('private-duplicate');
      await expect(connection.query("SELECT * FRM users WHERE pw = 'hunter2'")).rejects.toThrow(
        'hunter2',
      );
      const syntaxError = exporter
        .getFinishedSpans()
        .filter((span) => span.status.code === 2)
        .at(-1);
      expect(syntaxError?.status.message).toMatch(/near \?$/);
      expect(syntaxError?.status.message).not.toContain('hunter2');
    } finally {
      await closeProbe(provider, instrumentation, () => connection?.end());
    }
  });

  // Each statement returns the string 'secret' as a column value on a real
  // server, so the masker must have seen it as a literal and replaced it.
  it.for([
    "SELECT 1 # a\r'\n, 'secret' AS v",
    "SELECT 1 -- a\r'\n, 'secret' AS v",
    "SELECT 1 --\x01'\n, 'secret' AS v",
    "SELECT 1 /* don't */, 'secret' AS v",
    "SELECT 1 /*!, '*/', 'secret' AS v */",
    "SELECT 'it''s', 'secret' AS v",
    "SELECT 'back\\'slash', 'secret' AS v",
    'SELECT "dq""x", \'secret\' AS v',
    "SELECT `id``x` FROM (SELECT 1 AS `id``x`) t WHERE 'secret' = 'secret'",
  ])('masks every literal the server reads in %j (guarded)', async (query, ctx) => {
    const url = process.env['MYSQL_URL'];
    if (url === undefined) {
      ctx.skip();
      return;
    }
    const mysql = await loadOptionalProbePackage(
      ctx,
      'mysql2/promise',
      () => requireDriver('mysql2/promise') as typeof import('mysql2/promise'),
    );
    const connection = await mysql.createConnection({ uri: url, allowPublicKeyRetrieval: true });
    try {
      const [rows] = await connection.query(query);
      expect(JSON.stringify(rows)).toMatch(/secret|"id`x"/);
    } finally {
      await connection.end();
    }
    expect(mysql2StatementMasker(undefined)!(query)).not.toContain('secret');
  });

  // The server reads each statement's number as a literal followed by another
  // token, and the query succeeds, so no digit of that number may be recorded.
  it.for([
    ['SELECT 1 AS x FROM (SELECT 1) t WHERE 1e5OR 0', '1e5'],
    ['SELECT 1 AS x FROM (SELECT 1) t WHERE .123456AND 1', '123456'],
    ['SELECT 1 AS x FROM (SELECT 1) t WHERE 1234.5678OR 0', '5678'],
    ['SELECT 1e+5abc', '1e'],
  ] as const)(
    'masks the number the server reads in %j (guarded)',
    async ([query, literal], ctx) => {
      const url = process.env['MYSQL_URL'];
      if (url === undefined) {
        ctx.skip();
        return;
      }
      const mysql = await loadOptionalProbePackage(
        ctx,
        'mysql2/promise',
        () => requireDriver('mysql2/promise') as typeof import('mysql2/promise'),
      );
      const connection = await mysql.createConnection({ uri: url, allowPublicKeyRetrieval: true });
      try {
        await connection.query(query);
      } finally {
        await connection.end();
      }
      expect(mysql2StatementMasker(undefined)!(query)).not.toContain(literal);
    },
  );

  // latin1 encodes U+00A0, and the server reads it after `--` as a space.
  it('masks a latin1 statement whose comment ends at U+00A0 (guarded)', async (ctx) => {
    const url = process.env['MYSQL_URL'];
    if (url === undefined) {
      ctx.skip();
      return;
    }
    const query = "SELECT 1 --\u00a0it's\n, 'ZQXSECRET' AS v";
    const mysql = await loadOptionalProbePackage(
      ctx,
      'mysql2/promise',
      () => requireDriver('mysql2/promise') as typeof import('mysql2/promise'),
    );
    const connection = await mysql.createConnection({
      uri: url,
      charset: 'LATIN1_SWEDISH_CI',
      allowPublicKeyRetrieval: true,
    });
    try {
      const [rows] = await connection.query(query);
      expect(JSON.stringify(rows)).toContain('ZQXSECRET');
    } finally {
      await connection.end();
    }
    expect(mysql2StatementMasker(undefined)!(query)).not.toContain('ZQXSECRET');
  });

  // latin1 cannot encode U+0127. mysql2 before 3.26.0 sent only its low byte, which
  // the server read as a quote; 3.26.0 and later send `?`, so the statement fails to
  // parse. The masker still masks it, for applications on an older driver.
  it('masks a latin1 statement with a character latin1 cannot encode (guarded)', async (ctx) => {
    const url = process.env['MYSQL_URL'];
    if (url === undefined) {
      ctx.skip();
      return;
    }
    const query = 'SELECT \u0127ZQXSECRET987654321\u0127 AS v';
    const mysql = await loadOptionalProbePackage(
      ctx,
      'mysql2/promise',
      () => requireDriver('mysql2/promise') as typeof import('mysql2/promise'),
    );
    const connection = await mysql.createConnection({
      uri: url,
      charset: 'LATIN1_SWEDISH_CI',
      allowPublicKeyRetrieval: true,
    });
    try {
      await expect(connection.query(query)).rejects.toMatchObject({
        code: 'ER_PARSE_ERROR',
        sqlMessage: expect.stringContaining('?ZQXSECRET987654321?'),
      });
    } finally {
      await connection.end();
    }
    expect(mysql2StatementMasker(undefined)!(query)).not.toContain('ZQXSECRET987654321');
  });

  // The `maskStatement: false` override has its own file
  // (`driver-instrumentation-mysql2-override.test.ts`): require-in-the-middle
  // caches a patched driver module for the life of the process, so a second
  // instrumentation for the SAME module never re-patches it. Each mysql2
  // scenario therefore needs its own process.
});

describe('REAL mongodb instrumentation', () => {
  it('masks command values by default (guarded)', async (ctx) => {
    const uri = process.env['MONGODB_URI'];
    if (uri === undefined) {
      ctx.skip();
      return;
    }
    const { exporter, provider } = await realProvider(ctx);
    let instrumentation: ProbeInstrumentation | undefined;
    let client: import('mongodb').MongoClient | undefined;
    try {
      const { instance } = await loadOptionalProbePackage(
        ctx,
        '@opentelemetry/instrumentation-mongodb',
        () => loadMongoDbInstrumentation(undefined),
      );
      instrumentation = instance as ProbeInstrumentation;
      instrumentation.setTracerProvider(provider);
      instrumentation.enable();
      const { context, trace } = await loadOptionalProbePackage(
        ctx,
        '@opentelemetry/api',
        () => import('@opentelemetry/api'),
      );
      const contextManager = await loadOptionalProbePackage(
        ctx,
        '@opentelemetry/context-async-hooks',
        loadAsyncLocalStorageContextManager,
      );
      const activation = await registerContextManager(context, () =>
        Promise.resolve(contextManager),
      );
      expect(activation.activated).toBe(true);
      const mongo = await loadOptionalProbePackage(
        ctx,
        'mongodb',
        () => requireDriver('mongodb') as typeof import('mongodb'),
      );
      client = new mongo.MongoClient(uri);
      await client.connect();
      const collection = client.db().collection('telemetry_probe');
      // The instrumentation defaults to `requireParentSpan: true`: it only
      // records a command span when the command runs inside an existing trace,
      // exactly as a real request handler would. Run the probe inside a parent
      // span so the (masked) command span is recorded under the default config.
      const parent = provider.getTracer('driver-probe').startSpan('request');
      try {
        await context.with(trace.setSpan(context.active(), parent), async () => {
          await collection.findOne({ probe: 'literal-42' });
        });
      } finally {
        parent.end();
      }
      const statement = recordedStatement(exporter, 'db.statement');
      expect(statement).toBeDefined();
      expect(statement).not.toContain('literal-42');
      expect(statement).toContain('?');
    } finally {
      await closeProbe(provider, instrumentation, () => client?.close());
    }
  });
});
