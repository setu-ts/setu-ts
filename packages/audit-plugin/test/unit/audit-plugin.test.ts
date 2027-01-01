/**
 * Tests for AuditPlugin factory + createStorage.
 */
import { describe, expect, it, vi } from 'vitest';
import { AuditPlugin, createStorage } from '../../src/plugin/audit-plugin.ts';
import { MemoryAuditStorage } from '../../src/storage/memory-audit.ts';
import { LogAuditStorage } from '../../src/storage/log-audit.ts';
import { DatabaseAuditStorage } from '../../src/storage/database-audit.ts';
import { FileAuditStorage } from '../../src/storage/file-audit.ts';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type { ILogger, IPluginContext } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import type { IAuditDbClient, IAuditStorage } from '../../src/interfaces/index.ts';
import manifest from '../../deno.json' with { type: 'json' };

describe('createStorage', () => {
  const fakeContext = {
    services: {
      get: () => ({}),
      has: () => false,
    },
    runtime: {
      fs: undefined,
      env: {},
    } as unknown as IRuntimeServices,
    logger: undefined,
    health: { register: () => {} },
    lifecycle: { onClose: () => {} },
  } as unknown as IPluginContext;

  it('memory type builds MemoryAuditStorage', () => {
    const storage = createStorage('memory', {}, fakeContext);
    expect(storage instanceof MemoryAuditStorage).toBe(true);
  });

  it('log type builds LogAuditStorage with injected logger', () => {
    const fakeLogger = {
      level: 'info' as const,
      fatal: () => {},
      error: () => {},
      warn: () => {},
      info: () => {},
      debug: () => {},
      trace: () => {},
      child: () => fakeLogger,
    };
    const storage = createStorage('log', { logger: fakeLogger }, fakeContext);
    expect(storage instanceof LogAuditStorage).toBe(true);
  });

  it('database type builds DatabaseAuditStorage', () => {
    const fakeClient: IAuditDbClient = {
      insert: () => Promise.resolve(),
      select: () => Promise.resolve([]),
    };
    const storage = createStorage('database', { client: fakeClient }, fakeContext);
    expect(storage instanceof DatabaseAuditStorage).toBe(true);
  });

  it('file type builds FileAuditStorage with fs', () => {
    const fakeFs = {
      readFile: () => Promise.resolve(new Uint8Array()),
      writeFile: () => Promise.resolve(),
      stat: () => Promise.resolve({ isFile: false, isDirectory: false, size: 0 }),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };
    const ctx = {
      ...fakeContext,
      runtime: { ...fakeContext.runtime, fs: fakeFs },
    } as unknown as IPluginContext;
    const storage = createStorage('file', { path: './test.log' }, ctx);
    expect(storage instanceof FileAuditStorage).toBe(true);
  });

  it('file type with custom path sets options', () => {
    const fakeFs = {
      readFile: () => Promise.resolve(new TextEncoder().encode('')),
      writeFile: () => Promise.resolve(),
      stat: () => Promise.resolve({ isFile: false, isDirectory: false, size: 0 }),
      readdir: () => Promise.resolve([]),
      mkdir: () => Promise.resolve(),
      rm: () => Promise.resolve(),
    };
    const ctx = {
      ...fakeContext,
      runtime: { ...fakeContext.runtime, fs: fakeFs },
    } as unknown as IPluginContext;
    const storage = createStorage('file', { path: './custom-audit.log' }, ctx);
    expect(storage instanceof FileAuditStorage).toBe(true);
    // The path option should have been passed through (internal check via storage.path)
    expect((storage as { path?: string }).path).toBe('./custom-audit.log');
  });

  it('log type with level option sets log level', async () => {
    const fakeLogger = {
      level: 'info' as const,
      fatal: () => {},
      error: () => {},
      warn: () => {},
      info: () => {},
      debug: () => {},
      trace: () => {},
      child: () => fakeLogger,
    };
    const storage = createStorage('log', { logger: fakeLogger, level: 'warn' }, fakeContext);
    expect(storage instanceof LogAuditStorage).toBe(true);
    // setLogLevel was called internally; verify by appending
    await storage.append({
      id: '1',
      timestamp: 100,
      action: 'a',
      resource: 'r',
      result: 'success',
    });
    // The internal _level should be 'warn'
    expect((storage as { _level?: string })._level).toBe('warn');
  });

  it('unknown type throws', () => {
    // biome-ignore lint/suspicious/noExplicitAny: testing unknown storage type
    expect(() => createStorage('bogus' as never, {}, fakeContext)).toThrow();
  });

  it('default is memory', () => {
    const storage = createStorage('memory', {}, fakeContext);
    expect(storage instanceof MemoryAuditStorage).toBe(true);
  });

  it('log without logger throws', () => {
    expect(() => createStorage('log', {}, fakeContext)).toThrow(
      'LogAuditStorage requires the logger capability',
    );
  });

  it('starts when the logger that should carry a warning throws', () => {
    const warn = vi.fn(() => {
      throw new Error('logger');
    });
    const logger = { level: 'warn', warn } as unknown as ILogger;
    const quiet = {
      ...fakeContext,
      logger,
      services: { get: () => logger, has: () => true },
      runtime: { ...fakeContext.runtime, fs: {} },
    } as unknown as IPluginContext;
    // Entries are written at the logger's own level, so nothing is hidden.
    expect(createStorage('log', {}, quiet)).toBeInstanceOf(LogAuditStorage);
    // The filesystem cannot append.
    expect(createStorage('file', {}, quiet)).toBeInstanceOf(FileAuditStorage);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('file without fs throws', () => {
    expect(() => createStorage('file', {}, fakeContext)).toThrow(
      'FileAuditStorage requires runtime.fs',
    );
  });
});

describe('AuditPlugin', () => {
  it('returns plugin descriptor with correct properties', () => {
    const plugin = AuditPlugin();
    expect(plugin.name).toBe('audit-plugin');
    expect(plugin.version).toBe(manifest.version);
    expect(plugin.provides).toEqual([CAPABILITIES.AUDIT]);
    expect(plugin.priority).toBe(PLUGIN_PRIORITY.NORMAL);
    expect(plugin.optionalDependencies).toEqual(['logger']);
  });

  it('register() resolves IAuditLogger under CAPABILITIES.AUDIT', async () => {
    const registeredServices: Record<string, unknown> = {};
    const healthIndicators: Record<string, () => Promise<{ status: string }>> = {};
    const closeHooks: Array<() => Promise<void>> = [];
    const fakeRuntime: IRuntimeServices = {
      platform: () => 'node' as never,
      version: () => '1.0.0',
      hostname: () => 'localhost',
      uuid: () => 'test-uuid',
      randomBytes: () => new Uint8Array(),
      subtle: {} as SubtleCrypto,
      now: () => 1700000000000,
      hrtime: () => 0,
      setTimeout: () => 1 as never,
      clearTimeout: () => {},
      setInterval: () => 2 as never,
      clearInterval: () => {},
      env: {},
      exit: () => {
        throw new Error('exit');
      },
    };
    const services = {
      get: (token: string) => registeredServices[token],
      has: (token: string) => token in registeredServices,
      register: (token: string, service: unknown) => {
        registeredServices[token] = service;
      },
    };
    const ctx = {
      services,
      runtime: fakeRuntime,
      health: {
        register: (name: string, indicator: () => Promise<{ status: string }>) => {
          healthIndicators[name] = indicator;
        },
      },
      lifecycle: {
        onClose: (fn: () => Promise<void>) => closeHooks.push(fn),
      },
    } as unknown as IPluginContext;

    const plugin = AuditPlugin();
    await plugin.register!(ctx);

    // Check service registration.
    const auditService = registeredServices[CAPABILITIES.AUDIT];
    expect(auditService).not.toBeUndefined();
    expect(typeof (auditService as { log?: () => unknown }).log).toBe('function');

    // Check health indicator.
    const healthResult = await healthIndicators['audit']!();
    expect(healthResult.status).toBe('up');

    // Check lifecycle hook.
    expect(closeHooks.length).toBe(1);
  });
});

describe('AuditPlugin integrity validation', () => {
  /** A key of the declared shape and length — the same convention the integrity tests use. */
  const SECRET = 'integrity-secret-that-is-at-least-32-bytes';

  it('refuses an empty key set when the factory is called', () => {
    expect(() => AuditPlugin({ integrity: { keys: {}, current: 'k1' } })).toThrow(
      'AuditPlugin integrity requires at least one key',
    );
  });

  it('refuses a current that names no key when the factory is called', () => {
    expect(() => AuditPlugin({ integrity: { keys: { k1: SECRET }, current: 'nope' } })).toThrow(
      "AuditPlugin integrity current key 'nope' is not one of the configured keys",
    );
  });
});

describe('application-owned storage options', () => {
  function context(): IPluginContext {
    return {
      services: { get: () => ({}), register: () => {} },
      runtime: { env: {} },
      health: { register: vi.fn() },
      lifecycle: { onClose: vi.fn() },
      logger: { warn: vi.fn() },
    } as unknown as IPluginContext;
  }

  const methods = {
    append: () => Promise.resolve(),
    query: () => Promise.resolve([]),
    isReady: () => true,
    close: () => Promise.resolve(),
  };

  it.each(['append', 'query', 'isReady', 'close'])('requires %s on a supplied store', (method) => {
    const broken = { ...methods, [method]: null };
    const missing: Record<string, unknown> = { ...methods };
    delete missing[method];
    for (const invalid of [broken, missing]) {
      expect(() => AuditPlugin({ storage: invalid as never })).toThrow(
        new RegExp(`storage\\.${method}`),
      );
    }
  });

  it.each(['appendIn', 'isHealthy'])('checks optional %s when present', (method) => {
    expect(() => AuditPlugin({ storage: { ...methods, [method]: null } })).toThrow(
      new RegExp(`storage\\.${method}`),
    );
  });

  it.each(['appendIn', 'isHealthy'])('accepts an optional %s set to undefined', (method) => {
    expect(() =>
      AuditPlugin({ storage: { ...methods, [method]: undefined } as IAuditStorage }),
    ).not.toThrow();
  });

  it('checks the factory result at synchronous registration', () => {
    const bad = AuditPlugin({ storage: () => ({ ...methods, close: 1 }) as never });
    const missing = AuditPlugin({ storage: () => null as never });
    const valid = AuditPlugin({ storage: () => methods });
    expect(() => bad.register(context())).toThrow(/storage\.close/);
    expect(() => missing.register(context())).toThrow(TypeError);
    expect(valid.register(context())).toBeUndefined();
    expect(valid.optionalDependencies).toContain(CAPABILITIES.DATABASE);
  });

  it('rejects an asynchronous factory and observes its rejection', async () => {
    const failure = Promise.reject(new Error('could not open the store'));
    const plugin = AuditPlugin({ storage: () => failure as never });
    expect(() => plugin.register(context())).toThrow(/storage.*object, not a promise/);
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it('names the new forms when a storage name is unknown', () => {
    expect(() => AuditPlugin({ storage: 'unavailable' as never })).toThrow(
      /'storage' must be one of.*IAuditStorage object.*registry factory/,
    );
  });

  it('preserves a class instance and reports unknown reachability', async () => {
    class OwnStore {
      #closed = false;
      append(): Promise<void> {
        return Promise.resolve();
      }
      query(): Promise<[]> {
        return Promise.resolve([]);
      }
      isReady(): boolean {
        return !this.#closed;
      }
      close(): Promise<void> {
        this.#closed = true;
        return Promise.resolve();
      }
    }
    const storage = new OwnStore();
    const plugin = AuditPlugin({ storage, options: { level: 'warn', path: './unused' } });
    const ctx = context();
    expect(plugin.optionalDependencies).not.toContain(CAPABILITIES.DATABASE);
    expect(plugin.register(ctx)).toBeUndefined();
    expect(ctx.logger?.warn).not.toHaveBeenCalled();
    const indicator = vi.mocked(ctx.health.register).mock.calls[0]?.[1];
    expect(await indicator?.()).toEqual({
      status: 'up',
      data: { storage: 'custom', reachable: 'unknown' },
    });
    await vi.mocked(ctx.lifecycle.onClose).mock.calls[0]?.[0]();
    expect(storage.isReady()).toBe(false);
  });
});
