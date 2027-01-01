/* eslint-disable require-await -- interface methods must be async (IPlugin) */
/**
 * Coverage tests for DatabasePlugin createAdapter branches.
 *
 * Exercises prisma/drizzle adapter selection, missing-client errors,
 * and named-connection token branch to raise database-plugin.ts function
 * coverage to ≥90%.
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { HttpMethod } from '@setu-ts/common';
import { DatabasePlugin, resolveLogger } from '../../src/plugin/database-plugin.ts';
import { createDrizzleDatabase } from '../../src/index.ts';
import type { IDatabaseService } from '../../src/interfaces/index.ts';
import type {
  ICliApi,
  IDecoratorApi,
  IEnvironmentApi,
  IHealthApi,
  ILifecycleApi,
  IMetricsApi,
  IMiddlewareApi,
  IOpenApiApi,
  IPluginContext,
  IRouterApi,
} from '@setu-ts/common';
import type { IConfig, IRuntimeServices, IServiceRegistry, TimerHandle } from '@setu-ts/common';
import { createFakePrismaClient } from '../fixtures/fake-prisma-client.ts';
import {
  createFakeDrizzleInstance,
  createFakeDrizzleTable,
} from '../fixtures/fake-drizzle-instance.ts';
import { FakeMongoClient, fakeObjectIdCtor } from '../fixtures/fake-mongo-client.ts';
import { drizzle as mysqlProxy } from 'drizzle-orm/mysql-proxy';
import { mysqlTable, varchar } from 'drizzle-orm/mysql-core';

function createFakeConfig(): IConfig {
  return {
    get: () => undefined,
    getOrThrow: (key: string) => {
      throw new Error(`Config key '${key}' not found`);
    },
    has: () => false,
  };
}

function createFakeRuntime(): IRuntimeServices {
  return {
    uuid: () => 'test-uuid',
    randomBytes: (n: number) => new Uint8Array(n),
    subtle: {} as SubtleCrypto,
    now: () => 0,
    hrtime: () => 0,
    setTimeout: () => 0 as TimerHandle,
    clearTimeout: () => {},
    setInterval: () => 0 as TimerHandle,
    clearInterval: () => {},
    env: {},
    platform: () => 'deno',
    version: () => '1.0.0',
    hostname: () => 'test-host',
    exit: () => {
      throw new Error('exit called');
    },
    fs: {
      stat: async () => ({ isFile: true, isDirectory: false, size: 0 }),
      readFile: async () => new TextEncoder().encode(''),
      writeFile: async () => {},
      mkdir: async () => {},
      readdir: async () => [],
      rm: async () => {},
    },
  };
}

function createFakeLifecycle(): ILifecycleApi {
  return {
    onRegister: () => {},
    onInit: () => {},
    onBootstrap: () => {},
    onRequest: () => {},
    onResponse: () => {},
    onError: () => {},
    onStopping: () => {},
    onShutdown: () => {},
    onClose: () => {},
  };
}

function createFakeServiceRegistry(): IServiceRegistry {
  const services = new Map<string, unknown>();
  return {
    register<T>(token: string, service: T): void {
      services.set(token, service);
    },
    get<T>(token: string): T {
      const val = services.get(token);
      if (val === undefined) throw new Error(`Service '${token}' not found`);
      return val as T;
    },
    has(token: string): boolean {
      return services.has(token);
    },
    getAll<T>(_token: string): T[] {
      return [];
    },
    unregister(_token: string): boolean {
      return false;
    },
    registerFactory<T>(_token: string, _factory: () => T): void {},
  };
}

function createFakeRouter(): IRouterApi {
  return {
    get: () => {},
    post: () => {},
    put: () => {},
    patch: () => {},
    delete: () => {},
    head: () => {},
    options: () => {},
    group: () => {},
    urlFor: () => '',
    methodFor: () => 'GET' as HttpMethod,
    prefixesVersionsInPaths: () => true,
    listRoutes: () => [],
  };
}

function createFakeContext(): IPluginContext {
  return {
    services: createFakeServiceRegistry(),
    middleware: { add: () => {} } as IMiddlewareApi,
    router: createFakeRouter(),
    config: createFakeConfig(),
    environment: { validate: () => {} } as IEnvironmentApi,
    health: { register: () => {} } as IHealthApi,
    metrics: { register: () => {} } as IMetricsApi,
    openapi: { addSchema: () => {} } as IOpenApiApi,
    decorators: { register: () => {} } as IDecoratorApi,
    cli: { register: () => {} } as ICliApi,
    lifecycle: createFakeLifecycle(),
    runtime: createFakeRuntime(),
    app: {} as never,
  };
}

describe('DatabasePlugin — createAdapter branch coverage', () => {
  describe('memory adapter (default)', () => {
    it('registers and provides database service', async () => {
      const ctx = createFakeContext();
      const plugin = DatabasePlugin();
      await plugin.register!(ctx);
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(db).toBeDefined();
      expect(await db.isHealthy()).toBe(true);
    });
  });

  describe('prisma adapter selection', () => {
    it('builds prisma adapter when client is injected', async () => {
      const ctx = createFakeContext();
      const fakeClient = createFakePrismaClient();
      const plugin = DatabasePlugin({
        type: 'prisma',
        options: { prismaClient: fakeClient },
      });
      await plugin.register!(ctx);
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(db).toBeDefined();
    });

    it('throws a generated-client requirement when no prisma client is injected', async () => {
      const ctx = createFakeContext();
      const plugin = DatabasePlugin({
        type: 'prisma',
        // @ts-expect-error M70j (D7): `prismaClient` is now required by the
        // union. The runtime guard is asserted below because a JavaScript
        // caller still reaches it.
        options: { url: 'postgresql://localhost/test' },
      });
      await expect(plugin.register!(ctx)).rejects.toThrow('requires options.prismaClient');
    });
  });

  describe('drizzle adapter selection', () => {
    it('builds drizzle adapter when instance is injected', async () => {
      const ctx = createFakeContext();
      const fakeDb = createFakeDrizzleInstance();
      const plugin = DatabasePlugin({
        type: 'drizzle',
        options: {
          drizzleInstance: createDrizzleDatabase(fakeDb, (database, work) =>
            database.transaction(work),
          ),
          drizzleTables: { user: createFakeDrizzleTable('user') },
        },
      });
      await plugin.register!(ctx);
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(db).toBeDefined();
    });

    it('throws descriptive error when no drizzle instance', async () => {
      const ctx = createFakeContext();
      const plugin = DatabasePlugin({
        type: 'drizzle',
        // @ts-expect-error M70j (D7): `drizzleInstance` is now required by the
        // union. The runtime guard is asserted below because a JavaScript
        // caller still reaches it.
        options: {
          url: 'postgresql://localhost/test',
          drizzleTables: { user: createFakeDrizzleTable('user') },
        },
      });
      await expect(plugin.register!(ctx)).rejects.toThrow('requires options.drizzleInstance');
    });
  });

  describe('named connection', () => {
    it('registers under database.<name> token', async () => {
      const ctx = createFakeContext();
      const plugin = DatabasePlugin({
        name: 'analytics',
      });
      await plugin.register!(ctx);
      expect(plugin.provides).toEqual([
        'database.analytics',
        'data-changes.analytics',
        'transaction-scope.analytics',
      ]);
    });
  });

  describe('buildAdapterOptions branches', () => {
    it('passes logQueries option through', async () => {
      const ctx = createFakeContext();
      const plugin = DatabasePlugin({
        type: 'memory',
        options: { logQueries: true },
      });
      await plugin.register!(ctx);
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(db).toBeDefined();
    });

    it('passes url option through', async () => {
      const ctx = createFakeContext();
      const plugin = DatabasePlugin({
        type: 'memory',
        options: { url: 'postgresql://localhost/test' },
      });
      await plugin.register!(ctx);
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(db).toBeDefined();
    });
  });

  describe('mongodb adapter selection', () => {
    it('forwards objectIdCtor to an injected Mongo client', async () => {
      const ctx = createFakeContext();
      const client = new FakeMongoClient();
      const plugin = DatabasePlugin({
        type: 'mongodb',
        options: {
          client,
          objectIdCtor: fakeObjectIdCtor,
          database: 'testdb',
        },
      });
      await plugin.register!(ctx);
      const database = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      const widgets = database.getRepository<{ id: string }>('Widget');
      await widgets.create({ id: '507f1f77bcf86cd799439011' });
      const calls = client.databases.get('testdb')!.collection('Widget').calls;
      const document = calls.find((call) => call.method === 'insertOne')!.args[0] as {
        _id: { toString(): string };
      };
      expect(document._id.toString()).toBe('507f1f77bcf86cd799439011');
    });
  });

  describe('resolveLogger — no logger available', () => {
    it('works without logger in context', async () => {
      // createFakeContext does NOT register a logger — covers the undefined path.
      const ctx = createFakeContext();
      const plugin = DatabasePlugin();
      await plugin.register!(ctx);
      // Should register successfully even without logger.
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(db).toBeDefined();
    });
  });

  describe('resolveLogger — logger available', () => {
    it('resolves logger when registered', async () => {
      const logs: string[] = [];
      const ctx = createFakeContext();
      // Register a logger so resolveLogger takes the truthy branch
      ctx.services.register('logger', { debug: (msg: string) => logs.push(msg) });
      const plugin = DatabasePlugin({
        type: 'memory',
        options: { logQueries: true },
      });
      await plugin.register!(ctx);
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(db).toBeDefined();
      // Trigger a CRUD op to exercise the logger debug path
      const repo = db.getRepository('User');
      await repo.create({ id: 'log1', name: 'Logged' });
      expect(logs.length).toBeGreaterThan(0);
    });

    it.each<[string, () => unknown]>([
      [
        'throws',
        () => {
          throw new Error('sink closed');
        },
      ],
      ['rejects', () => Promise.reject(new Error('sink closed'))],
    ])('a logger that %s fails no call and leaves nothing unhandled', async (_how, fail) => {
      const unhandled: unknown[] = [];
      const record = (reason: unknown): void => void unhandled.push(reason);
      process.on('unhandledRejection', record);
      try {
        const calls: string[] = [];
        const line = (message: string): unknown => {
          calls.push(message);
          return fail();
        };
        const ctx = createFakeContext();
        ctx.services.register('logger', { debug: line, warn: line });
        await DatabasePlugin({ type: 'memory', options: { logQueries: true } }).register!(ctx);
        const repo = ctx.services
          .get<IDatabaseService>(CAPABILITIES.DATABASE)
          .getRepository<{ id: string; name: string }>('User');
        await repo.create({ id: 'u1', name: 'Ada' });
        expect(await repo.findById('u1')).toEqual({ id: 'u1', name: 'Ada' });
        resolveLogger(ctx.services)!.warn!('the tenant pool closes too often');
        expect(calls.length).toBeGreaterThan(2);
        expect(calls).toContain('the tenant pool closes too often');
        await new Promise((resolve) => setTimeout(resolve, 10));
      } finally {
        process.off('unhandledRejection', record);
      }
      expect(unhandled).toEqual([]);
    });
  });

  describe('buildAdapterOptions — drizzle options', () => {
    it('passes drizzleInstance through', async () => {
      const ctx = createFakeContext();
      const fakeDb = createFakeDrizzleInstance();
      const plugin = DatabasePlugin({
        type: 'drizzle',
        options: {
          drizzleInstance: createDrizzleDatabase(fakeDb, (database, work) =>
            database.transaction(work),
          ),
          drizzleTables: { user: createFakeDrizzleTable('user') },
        },
      });
      await plugin.register!(ctx);
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(db).toBeDefined();
    });

    it('passes an explicit dialect through, overriding the detected one', async () => {
      // A MySQL instance is detected as 'mysql' (`escape '!'`); the explicit
      // option must reach the adapter and win, so the rendered clause is the
      // PostgreSQL/SQLite backslash form. Dropped at the plugin boundary, the
      // detected dialect would decide instead.
      const ctx = createFakeContext();
      const texts: string[] = [];
      const instance = mysqlProxy(async (text) => {
        texts.push(text);
        return { rows: [] };
      });
      const table = mysqlTable('rows', {
        id: varchar('id', { length: 191 }).primaryKey(),
        name: varchar('name', { length: 191 }),
      });
      const plugin = DatabasePlugin({
        type: 'drizzle',
        options: {
          drizzleInstance: createDrizzleDatabase(instance, (database, work) =>
            database.transaction(work),
          ),
          drizzleTables: { Row: table },
          dialect: 'postgresql',
        },
      });
      await plugin.register!(ctx);
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      await db.getRepository('Row').findAll({
        filter: { type: 'comparison', field: 'name', operator: 'contains', value: 'a' },
      });
      expect(texts.at(-1)).toContain("escape '\\'");
      expect(texts.at(-1)).not.toContain("escape '!'");
    });
  });

  describe('buildAdapterOptions — transactionTimeoutMs', () => {
    it('passes transactionTimeoutMs through', async () => {
      const ctx = createFakeContext();
      const fakeClient = createFakePrismaClient();
      const plugin = DatabasePlugin({
        type: 'prisma',
        options: {
          prismaClient: fakeClient,
          transactionTimeoutMs: 60_000,
        },
      });
      await plugin.register!(ctx);
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      expect(db).toBeDefined();
    });
  });

  describe('createDataSourceFactory — drizzle default path', () => {
    it('uses drizzle adapter createDataSource', async () => {
      const ctx = createFakeContext();
      const fakeDb = createFakeDrizzleInstance();
      const plugin = DatabasePlugin({
        type: 'drizzle',
        options: {
          drizzleInstance: createDrizzleDatabase(fakeDb, (database, work) =>
            database.transaction(work),
          ),
          drizzleTables: { user: createFakeDrizzleTable('user') },
        },
      });
      await plugin.register!(ctx);
      const db = ctx.services.get<IDatabaseService>(CAPABILITIES.DATABASE);
      const repo = db.getRepository('user');
      await repo.create({ id: 'dsf1', name: 'Test' });
    });
  });
});

it('refuses transactionTimeout before registering the database plugin', () => {
  const options = { prismaClient: {}, transactionTimeoutMs: 100, transactionTimeout: undefined };
  expect(() => DatabasePlugin({ type: 'prisma', options })).toThrow(
    /transactionTimeout.*transactionTimeoutMs/,
  );
});
