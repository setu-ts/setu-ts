/**
 * Tests for the database (ioredis) instrumentation loader.
 *
 * @module
 * @since 0.2.0
 */
import { describe, expect, it, vi } from 'vitest';
import { OptionalDependencyUnavailableError } from '@setu-ts/common';
import {
  createIORedisInstrumentation,
  loadIORedisInstrumentation,
  createRedisInstrumentation,
  loadRedisInstrumentation,
  createPgInstrumentation,
  loadPgInstrumentation,
  loadMysql2Instrumentation,
  loadMongoDbInstrumentation,
} from '../../src/instrumentation/database-instrumentation.ts';

describe('database-instrumentation', () => {
  it('should construct IORedisInstrumentation via createIORedisInstrumentation', () => {
    const fakeMod = {
      IORedisInstrumentation: class {
        public configPassed: unknown;
        constructor(config: unknown) {
          this.configPassed = config;
        }
      },
    };

    const instance = createIORedisInstrumentation(fakeMod, { config: { keyPrefix: 'he:' } });
    expect(instance).toBeDefined();
    expect((instance as { configPassed: unknown }).configPassed).toEqual({
      config: { keyPrefix: 'he:' },
    });
  });

  it('should construct IORedisInstrumentation with undefined config', () => {
    const fakeMod = {
      IORedisInstrumentation: class {
        public configPassed: unknown;
        constructor(config: unknown) {
          this.configPassed = config;
        }
      },
    };

    const instance = createIORedisInstrumentation(fakeMod, undefined);
    expect(instance).toBeDefined();
    expect((instance as { configPassed: unknown }).configPassed).toBeUndefined();
  });

  // --- Loader seam: zero-argument importFn (M70e §3.5) ---
  //
  // The default importFn is a real literal `import()`; the guarded
  // `instrumentation-real-import.test.ts` drives it when the package is
  // present. The vacuous `try { … } catch { /* not installed */ }` pair is
  // gone: it passed whether or not the real package loaded.

  it('loadIORedisInstrumentation should use an injected zero-argument importFn', async () => {
    let calls = 0;
    const importFn = () => {
      calls++;
      return Promise.resolve({ IORedisInstrumentation: class {} });
    };
    const result = await loadIORedisInstrumentation(undefined, importFn);
    expect(calls).toBe(1);
    expect(result.instance).toBeDefined();
    expect(result.specifier).toBe('@opentelemetry/instrumentation-ioredis');
  });

  it('loadIORedisInstrumentation should reject when importFn rejects', async () => {
    const importFn = () => Promise.reject(new Error('inject-fail'));
    await expect(loadIORedisInstrumentation(undefined, importFn)).rejects.toThrow('inject-fail');
  });
});

describe('loadIORedisInstrumentation — the guarded default import (M113d §3.1)', () => {
  it('rejects with OptionalDependencyUnavailableError when the package is absent', async () => {
    const { loadIORedisInstrumentation } =
      await import('../../src/instrumentation/database-instrumentation.ts');
    vi.doMock('@opentelemetry/instrumentation-ioredis', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadIORedisInstrumentation(undefined);
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError).toBeInstanceOf(OptionalDependencyUnavailableError);
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@opentelemetry/instrumentation-ioredis');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@opentelemetry/instrumentation-ioredis');
    }
  });
});

describe('database-instrumentation redis', () => {
  it('should construct RedisInstrumentation via createRedisInstrumentation', () => {
    const fakeMod = {
      RedisInstrumentation: class {
        public configPassed: unknown;
        constructor(config: unknown) {
          this.configPassed = config;
        }
      },
    };

    const instance = createRedisInstrumentation(fakeMod, { config: { keyPrefix: 'he:' } });
    expect(instance).toBeDefined();
    expect((instance as { configPassed: unknown }).configPassed).toEqual({
      config: { keyPrefix: 'he:' },
    });
  });

  it('should construct RedisInstrumentation with undefined config', () => {
    const fakeMod = {
      RedisInstrumentation: class {
        public configPassed: unknown;
        constructor(config: unknown) {
          this.configPassed = config;
        }
      },
    };

    const instance = createRedisInstrumentation(fakeMod, undefined);
    expect(instance).toBeDefined();
    expect((instance as { configPassed: unknown }).configPassed).toBeUndefined();
  });

  // --- Loader seam: zero-argument importFn (M70e §3.5) ---
  //
  // The default importFn is a real literal `import()`; the guarded
  // `instrumentation-real-import.test.ts` drives it when the package is
  // present. The vacuous `try { … } catch { /* not installed */ }` pair is
  // gone: it passed whether or not the real package loaded.

  it('loadRedisInstrumentation should use an injected zero-argument importFn', async () => {
    let calls = 0;
    const importFn = () => {
      calls++;
      return Promise.resolve({ RedisInstrumentation: class {} });
    };
    const result = await loadRedisInstrumentation(undefined, importFn);
    expect(calls).toBe(1);
    expect(result.instance).toBeDefined();
    expect(result.specifier).toBe('@opentelemetry/instrumentation-redis');
  });

  it('loadRedisInstrumentation should reject when importFn rejects', async () => {
    const importFn = () => Promise.reject(new Error('inject-fail'));
    await expect(loadRedisInstrumentation(undefined, importFn)).rejects.toThrow('inject-fail');
  });
});

describe('loadRedisInstrumentation — the guarded default import (M113d §3.1)', () => {
  it('rejects with OptionalDependencyUnavailableError when the package is absent', async () => {
    const { loadRedisInstrumentation } =
      await import('../../src/instrumentation/database-instrumentation.ts');
    vi.doMock('@opentelemetry/instrumentation-redis', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadRedisInstrumentation(undefined);
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string; cause: unknown };
      expect(loadError).toBeInstanceOf(OptionalDependencyUnavailableError);
      expect(loadError.name).toBe('OptionalDependencyUnavailableError');
      expect(loadError.dependency).toBe('@opentelemetry/instrumentation-redis');
      expect(loadError.cause).toBeInstanceOf(Error);
    } finally {
      vi.doUnmock('@opentelemetry/instrumentation-redis');
    }
  });
});

describe('database-instrumentation pg', () => {
  const fakeMod = {
    PgInstrumentation: class {
      readonly configPassed: unknown;
      constructor(config: unknown) {
        this.configPassed = config;
      }
    },
  };

  it('constructs PgInstrumentation with the app config verbatim — nothing defaulted', () => {
    const instance = createPgInstrumentation(fakeMod, { requireParentSpan: true });
    expect((instance as { configPassed: unknown }).configPassed).toEqual({
      requireParentSpan: true,
    });
  });

  it('constructs with undefined config, and never sets enhancedDatabaseReporting', async () => {
    const { instance } = await loadPgInstrumentation(undefined, () =>
      Promise.resolve(fakeMod as Record<string, unknown>),
    );
    expect(instance).toBeDefined();
    expect((instance as { configPassed: unknown }).configPassed).toBeUndefined();
  });

  it('names its package when the guarded default import fails', async () => {
    vi.doMock('@opentelemetry/instrumentation-pg', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadPgInstrumentation(undefined);
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string };
      expect(loadError).toBeInstanceOf(OptionalDependencyUnavailableError);
      expect(loadError.dependency).toBe('@opentelemetry/instrumentation-pg');
    } finally {
      vi.doUnmock('@opentelemetry/instrumentation-pg');
    }
  });
});

describe('database-instrumentation mysql2', () => {
  const fakeMod = {
    MySQL2Instrumentation: class {
      readonly configPassed: unknown;
      constructor(config: unknown) {
        this.configPassed = config;
      }
    },
  };

  it.each([
    [undefined, true],
    [{ maskStatement: undefined }, true],
    [{ maskStatement: false }, false],
  ])('uses config %j to set statement masking to %s', async (config, maskStatement) => {
    const { instance } = await loadMysql2Instrumentation(config, () => Promise.resolve(fakeMod));
    expect((instance as { configPassed: unknown }).configPassed).toMatchObject({ maskStatement });
  });

  it.each([
    [
      'UPDATE credentials SET token=0xDEADBEEF WHERE id=1',
      'UPDATE credentials SET token=? WHERE id=?',
    ],
    ['SELECT 0b1010, 1e5, 1.5e-3, -42', 'SELECT ?, ?, ?, ?'],
    ['SELECT .5, 2., +3E+9', 'SELECT ?, ?, ?'],
    [`SELECT 'it''s', "x", 'escaped\\'quote'`, 'SELECT ?, ?, ?'],
    [
      "SELECT 1 /* don't cache */ FROM users WHERE password = 'hunter2'",
      'SELECT ? /* ? */ FROM users WHERE password = ?',
    ],
    [
      "SELECT 1 --\x01'hunter2'\nFROM users WHERE pw = 'hunter2'",
      'SELECT ? -- ?\nFROM users WHERE pw = ?',
    ],
    ['SELECT 1 --', 'SELECT ? -- ?'],
    ['SELECT * FROM t WHERE 1e5OR 0', 'SELECT * FROM t WHERE ?OR ?'],
    ['SELECT * FROM t WHERE .123456AND 1', 'SELECT * FROM t WHERE ?AND ?'],
    ['SELECT * FROM t WHERE 1234.5678OR 0', 'SELECT * FROM t WHERE ?OR ?'],
    ['SELECT 1e+5abc', 'SELECT ?abc'],
    // The server reads these two as identifiers; masking their leading digits is deliberate.
    ['SELECT 0x41zz, 12345678abc', 'SELECT ?zz, ?abc'],
    ['SELECT 1+2, 3-4, 5e-3', 'SELECT ?+?, ?-?, ?'],
    ["SELECT 1 /*!, '*/', 'secret' AS v */", 'SELECT ? /* ? */'],
    ["SELECT 1 /*M!100000 'secret' */", 'SELECT ? /* ? */'],
    ["SELECT /*+ QB_NAME(`a*/`) */ 1, 'secret' AS v", 'SELECT /* ? */'],
    ["SELECT `unclosed, 'secret'", 'SELECT ?'],
    ["SELECT 'unclosed, secret", 'SELECT ?'],
    ["SELECT 1 # a\r'\n, 'secret'", 'SELECT ? # ?\n, ?'],
    ["SELECT 1 -- a\r'\n, 'secret'", 'SELECT ? -- ?\n, ?'],
    ["SELECT 1--\u0085'sec\nret'", 'SELECT ?-- ??'],
    ["SELECT 1--\u00a0'sec\nret'", 'SELECT ?-- ??'],
    ['SELECT \u0127ZQXSECRET987654321\u0127', 'SELECT ?'],
    ["SELECT 1 --\u00a0it's\n, 'ZQXSECRET', 987654321", 'SELECT ? -- ??'],
    ["SELECT 't1' AS \u00e9t\u00e9, 42", 'SELECT ? AS ?'],
    [
      "SELECT 1 -- it's hunter2\nFROM users WHERE pw = 'hunter2'",
      'SELECT ? -- ?\nFROM users WHERE pw = ?',
    ],
    [
      "SELECT 1 # Bob's hunter2\nFROM users WHERE pw = 'hunter2'",
      'SELECT ? # ?\nFROM users WHERE pw = ?',
    ],
    ['SELECT `col``1` FROM t /* unterminated hunter2', 'SELECT `col``1` FROM t /* ? */'],
    ['SELECT col_2 FROM table1 t1 WHERE t1.id = 7', 'SELECT col_2 FROM table1 t1 WHERE t1.id = ?'],
  ])('masks literals in %s', async (query, expected) => {
    const { instance } = await loadMysql2Instrumentation(undefined, () => Promise.resolve(fakeMod));
    const { maskStatementHook } = (
      instance as {
        configPassed: { maskStatementHook: (query: string) => string };
      }
    ).configPassed;
    expect(typeof maskStatementHook).toBe('function');
    expect(maskStatementHook(query)).toBe(expected);
  });

  it('passes through an application masking hook and other options', async () => {
    const maskStatementHook = () => 'masked';
    const custom = await loadMysql2Instrumentation(
      { maskStatementHook, addSqlCommenterCommentToQueries: true },
      () => Promise.resolve(fakeMod as Record<string, unknown>),
    );
    expect((custom.instance as { configPassed: unknown }).configPassed).toEqual({
      maskStatement: true,
      maskStatementHook,
      addSqlCommenterCommentToQueries: true,
    });
  });

  it('enhancedDatabaseReporting stays off unless the app sets it', async () => {
    const { instance } = await loadMysql2Instrumentation(undefined, () =>
      Promise.resolve(fakeMod as Record<string, unknown>),
    );
    expect(
      Object.hasOwn(
        (instance as { configPassed: Record<string, unknown> }).configPassed,
        'enhancedDatabaseReporting',
      ),
    ).toBe(false);
    const set = await loadMysql2Instrumentation({ enhancedDatabaseReporting: true }, () =>
      Promise.resolve(fakeMod as Record<string, unknown>),
    );
    expect((set.instance as { configPassed: Record<string, unknown> }).configPassed).toMatchObject({
      maskStatement: true,
      enhancedDatabaseReporting: true,
    });
  });

  it('names its package when the guarded default import fails', async () => {
    vi.doMock('@opentelemetry/instrumentation-mysql2', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadMysql2Instrumentation(undefined);
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string };
      expect(loadError).toBeInstanceOf(OptionalDependencyUnavailableError);
      expect(loadError.dependency).toBe('@opentelemetry/instrumentation-mysql2');
    } finally {
      vi.doUnmock('@opentelemetry/instrumentation-mysql2');
    }
  });
});

describe('database-instrumentation mongodb', () => {
  const fakeMod = {
    MongoDBInstrumentation: class {
      readonly configPassed: unknown;
      constructor(config: unknown) {
        this.configPassed = config;
      }
    },
  };

  it('passes the app config verbatim — masking is the library default, nothing is named', async () => {
    const { instance } = await loadMongoDbInstrumentation(undefined, () =>
      Promise.resolve(fakeMod as Record<string, unknown>),
    );
    expect((instance as { configPassed: unknown }).configPassed).toBeUndefined();
    const configured = await loadMongoDbInstrumentation({ requireParentSpan: true }, () =>
      Promise.resolve(fakeMod as Record<string, unknown>),
    );
    expect((configured.instance as { configPassed: unknown }).configPassed).toEqual({
      requireParentSpan: true,
    });
    // The value-recording switch is never defaulted on.
    const recording = await loadMongoDbInstrumentation({ enhancedDatabaseReporting: true }, () =>
      Promise.resolve(fakeMod as Record<string, unknown>),
    );
    expect((recording.instance as { configPassed: Record<string, unknown> }).configPassed).toEqual({
      enhancedDatabaseReporting: true,
    });
  });

  it('names its package when the guarded default import fails', async () => {
    vi.doMock('@opentelemetry/instrumentation-mongodb', () => {
      throw new Error('Cannot find package');
    });
    try {
      let caught: unknown;
      try {
        await loadMongoDbInstrumentation(undefined);
      } catch (error) {
        caught = error;
      }
      const loadError = caught as Error & { dependency: string };
      expect(loadError).toBeInstanceOf(OptionalDependencyUnavailableError);
      expect(loadError.dependency).toBe('@opentelemetry/instrumentation-mongodb');
    } finally {
      vi.doUnmock('@opentelemetry/instrumentation-mongodb');
    }
  });
});

describe('instrumentation registry dispatches the SQL kinds', () => {
  it('the registry dispatches every configured SQL kind as data, Node-gated', async () => {
    const { buildInstrumentationRegistry } =
      await import('../../src/instrumentation/instrumentation-registry.ts');
    const runtime = {
      platform: () => 'node',
    } as never;
    const constructed: string[] = [];
    const loaderFor = (name: string) => () => {
      constructed.push(name);
      return Promise.resolve({
        instance: { setTracerProvider() {}, enable() {} },
        specifier: name,
      });
    };
    const handle = await buildInstrumentationRegistry(
      { pg: true, mysql2: true, mongodb: true },
      runtime,
      { marker: 'provider' },
      undefined,
      {
        http: loaderFor('http'),
        fetch: loaderFor('fetch'),
        ioredis: loaderFor('ioredis'),
        redis: loaderFor('redis'),
        amqplib: loaderFor('amqplib'),
        kafkajs: loaderFor('kafkajs'),
        pg: loaderFor('pg'),
        mysql2: loaderFor('mysql2'),
        mongodb: loaderFor('mongodb'),
      },
    );
    await handle.shutdown();
    expect(constructed).toEqual(['pg', 'mysql2', 'mongodb']);
    expect(handle.outcomes.map((o) => `${o.kind}:${o.enabled}`)).toEqual([
      'pg:true',
      'mysql2:true',
      'mongodb:true',
    ]);
  });

  it('the SQL kinds stay Node-only through the platform gate', async () => {
    const { buildInstrumentationRegistry } =
      await import('../../src/instrumentation/instrumentation-registry.ts');
    const runtime = {
      platform: () => 'bun',
    } as never;
    const handle = await buildInstrumentationRegistry(
      { pg: true, mysql2: true, mongodb: true },
      runtime,
      { marker: 'provider' },
    );
    expect(handle.outcomes.map((o) => `${o.kind}:${o.enabled}`)).toEqual([
      'pg:false',
      'mysql2:false',
      'mongodb:false',
    ]);
    for (const outcome of handle.outcomes) {
      expect(outcome.reason).toBe('unsupported platform');
    }
  });
});
