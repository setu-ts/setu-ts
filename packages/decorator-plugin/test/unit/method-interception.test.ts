/**
 * Method interception for `@Transactional`, `@Cacheable` and `@CacheEvict`:
 * the plugin binds every instance it builds to its own application, an
 * unbound instance refuses before the body runs, stacked decorators compose
 * bottom-up, and a decorator whose provider is absent or shape-mismatched
 * refuses the start.
 *
 * @module
 */
/* eslint-disable require-await -- test fixtures use sync methods matching async interface signatures */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, PLUGIN_PRIORITY } from '@setu-ts/common';
import type {
  ICacheService,
  ICacheStore,
  IContainer,
  IPlugin,
  IPluginContext,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { DiPlugin } from '@setu-ts/di-plugin';
import { overrideProvider } from '@setu-ts/testing';
import type { IDatabaseService, IUnitOfWork } from '@setu-ts/database-plugin';

import {
  Cacheable,
  CacheEvict,
  Controller,
  Cron,
  DecoratedMethodUnboundError,
  DecoratorPlugin,
  Get,
  Injectable,
  Module,
  Transactional,
} from '../../src/index.ts';
import type { CacheableOptions, CacheEvictOptions } from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';
import {
  bindByRuntimeConstructor,
  bindIfDecoratedInstance,
  bindInstance,
  carriesInterceptedMethods,
  interceptedMethodsOf,
  labelOf,
  requireBinding,
  runtimeConstructorOf,
} from '../../src/metadata/method-binding.ts';
import type { BindingResolver } from '../../src/metadata/method-binding.ts';

/**
 * A recording `IDatabaseService` double whose `transaction` is the one
 * `@Transactional` calls — begin/commit/rollback brackets around the work.
 * The unit-of-work argument the real interface passes is accepted and unused:
 * the decorated replacement's work closure takes no argument.
 */
function runnerDouble(events: string[]): IDatabaseService {
  const unusedUow = {} as IUnitOfWork;
  return {
    getRepository(): never {
      throw new Error('no repository configured');
    },
    transaction: async <T>(work: (uow: IUnitOfWork) => Promise<T>): Promise<T> => {
      events.push('tx:begin');
      try {
        const result = await work(unusedUow);
        events.push('tx:commit');
        return result;
      } catch (error) {
        events.push('tx:rollback');
        throw error;
      }
    },
    query: (): Promise<never> => Promise.reject(new Error('no query configured')),
    migrate: (): Promise<never> => Promise.reject(new Error('migrations unsupported')),
    isHealthy: () => Promise.resolve(true),
    close: () => Promise.resolve(),
  };
}

/** A recording cache double: an `ICacheStore` that also serves `getOrSet`. */
function cacheDouble(events: string[]): ICacheStore & Pick<ICacheService, 'getOrSet'> {
  const store = new Map<string, unknown>();
  return {
    get: async <T>(key: string): Promise<T | null> =>
      store.has(key) ? (store.get(key) as T) : null,
    set: async (key: string, value: unknown): Promise<void> => {
      store.set(key, value);
    },
    delete: async (key: string): Promise<boolean> => store.delete(key),
    has: async (key: string): Promise<boolean> => store.has(key),
    clear: async (): Promise<void> => store.clear(),
    getOrSet: async <T>(key: string, factory: () => Promise<T>): Promise<T> => {
      events.push('cache:getOrSet');
      const existing = store.get(key);
      if (existing !== undefined && existing !== null) {
        return existing as T;
      }
      const value = await factory();
      store.set(key, value);
      return value;
    },
  };
}

/** Registers one service object under one token, in the kernel registry. */
function providerPlugin(name: string, token: string, service: object): IPlugin {
  return {
    name,
    version: '0.0.0',
    provides: [token],
    register(ctx: IPluginContext): void {
      ctx.services.register(token, service);
    },
  };
}

describe('@Transactional/@Cacheable/@CacheEvict method interception', () => {
  it('intercepts a decorated method on a service the registry built', async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'ledger' })
    class Ledger {
      @Transactional()
      async record(value: string): Promise<string> {
        events.push(`record:${value}`);
        return value;
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ services: [Ledger] }),
      ],
    });
    await app.start();
    try {
      const ledger = app.services.get<object>('ledger') as Ledger;
      expect(await ledger.record('x')).toBe('x');
      // The replacement ran the method as `transaction()`'s work.
      expect(events).toEqual(['tx:begin', 'record:x', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('resolves the class token and the class itself to ONE bound instance under DI', async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'di-ledger' })
    class DiLedger {
      @Transactional()
      async record(): Promise<string> {
        events.push('record');
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ services: [DiLedger] }),
      ],
    });
    await app.start();
    try {
      const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
      const viaToken = container.resolve<DiLedger>('di-ledger');
      const viaClass = container.resolve<DiLedger>(DiLedger);
      expect(viaToken).toBe(viaClass);
      events.length = 0;
      expect(await viaToken.record()).toBe('ok');
      expect(events).toEqual(['tx:begin', 'record', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('binds and intercepts an overrideProvider instance that is an instance of the class', async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'overridden-ledger' })
    class OverriddenLedger {
      @Transactional()
      async record(): Promise<string> {
        events.push('record');
        return 'ok';
      }
    }

    const overrideInstance = new OverriddenLedger();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        overrideProvider('overridden-ledger', { useValue: overrideInstance }),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ services: [OverriddenLedger] }),
      ],
    });
    await app.start();
    try {
      const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
      const resolved = container.resolve<OverriddenLedger>('overridden-ledger');
      expect(resolved).toBe(overrideInstance);
      expect(await resolved.record()).toBe('ok');
      expect(events).toEqual(['tx:begin', 'record', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('refuses to bind an instance already bound to another application', async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'shared-ledger' })
    @Controller('/shared')
    class SharedLedger {
      @Transactional()
      async record(): Promise<string> {
        events.push('record');
        return 'ok';
      }
    }

    const first = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('fake-database-a', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ services: [SharedLedger], controllers: [SharedLedger] }),
      ],
    });
    await first.start();
    try {
      const sharedInstance = first.services.get<object>('shared-ledger');
      // The class doubles as a controller, so the second application's
      // registration path RESOLVES it: the registry already holds the first
      // application's bound instance under the token.
      const second = createApplication({
        plugins: [
          RuntimePlugin(),
          providerPlugin('fake-database-b', CAPABILITIES.DATABASE, runnerDouble(events)),
          {
            name: 'pre-registered',
            version: '0.0.0',
            priority: PLUGIN_PRIORITY.NORMAL,
            register(ctx: IPluginContext): void {
              ctx.services.register('shared-ledger', sharedInstance);
            },
          },
          DecoratorPlugin({ services: [SharedLedger], controllers: [SharedLedger] }),
        ],
      });
      const outcome = await second.start().then(
        () => 'started',
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain(
        'SharedLedger is already bound to another application',
      );
    } finally {
      await first.stop();
      metadataStore.clear();
    }
  });

  it('keeps two applications on their own transaction runners', async () => {
    metadataStore.clear();
    const eventsA: string[] = [];
    const eventsB: string[] = [];

    @Injectable({ token: 'note-writer' })
    class NoteWriter {
      @Transactional()
      async write(id: string): Promise<string> {
        return id;
      }
    }

    const appA = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('database-a', CAPABILITIES.DATABASE, runnerDouble(eventsA)),
        DecoratorPlugin({ services: [NoteWriter] }),
      ],
    });
    const appB = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('database-b', CAPABILITIES.DATABASE, runnerDouble(eventsB)),
        DecoratorPlugin({ services: [NoteWriter] }),
      ],
    });
    await appA.start();
    try {
      await appB.start();
      try {
        const writerA = appA.services.get<NoteWriter>('note-writer');
        const writerB = appB.services.get<NoteWriter>('note-writer');
        await expect(writerA.write('a1')).resolves.toBe('a1');
        expect(eventsA).toEqual(['tx:begin', 'tx:commit']);
        expect(eventsB).toEqual([]);

        eventsA.length = 0;
        await expect(writerB.write('b1')).resolves.toBe('b1');
        expect(eventsA).toEqual([]);
        expect(eventsB).toEqual(['tx:begin', 'tx:commit']);
      } finally {
        await appB.stop();
      }
    } finally {
      await appA.stop();
      metadataStore.clear();
    }
  });

  it('rejects with DecoratedMethodUnboundError BEFORE the body runs, on an instance the plugin never built', async () => {
    metadataStore.clear();
    const sideEffects: string[] = [];

    class Rogue {
      @Transactional()
      async record(): Promise<void> {
        sideEffects.push('ran');
      }
    }

    const rogue = new Rogue();
    // The refusal is a REJECTED promise, never a synchronous throw — the
    // `.catch` below attaches before anything rejects, so a synchronous
    // escape would fail this test by throwing at the call itself.
    let caught: unknown;
    const handled = rogue.record().catch((error: unknown): void => {
      caught = error;
    });
    await handled;
    expect(caught).toBeInstanceOf(DecoratedMethodUnboundError);
    expect((caught as Error).message).toMatch(/Rogue\.record/);
    expect((caught as Error).message).toMatch(/DecoratorPlugin\(\{ services \}\)/);
    // The decoration never let the body run undecorated.
    expect(sideEffects).toEqual([]);
    metadataStore.clear();
  });

  it('stacks @Transactional and @Cacheable bottom-up: cache outside the transaction', async () => {
    metadataStore.clear();
    const events: string[] = [];

    class OrderReader {
      @Cacheable({ key: () => 'orders:all' })
      @Transactional()
      async list(): Promise<string[]> {
        events.push('method');
        return ['a', 'b'];
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        providerPlugin('fake-cache', CAPABILITIES.CACHE, cacheDouble(events)),
        DecoratorPlugin({ services: [OrderReader] }),
      ],
    });
    await app.start();
    try {
      const reader = app.services.get<{ list(): Promise<string[]> }>('OrderReader');
      expect(await reader.list()).toEqual(['a', 'b']);
      // Bottom-up: @Cacheable's replacement is OUTSIDE, @Transactional's is
      // the loader it calls — the cache lookup precedes the begin.
      expect(events).toEqual(['cache:getOrSet', 'tx:begin', 'method', 'tx:commit']);
      // The second call is a cache hit: the method (and the transaction) never run.
      events.length = 0;
      expect(await reader.list()).toEqual(['a', 'b']);
      expect(events).toEqual(['cache:getOrSet']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('intercepts self-invocation: this.other() runs through its own decoration', async () => {
    metadataStore.clear();
    const events: string[] = [];

    class SelfCalls {
      @Transactional()
      async outer(): Promise<void> {
        events.push('outer');
        await this.inner();
      }

      @Transactional()
      async inner(): Promise<void> {
        events.push('inner');
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ services: [SelfCalls] }),
      ],
    });
    await app.start();
    try {
      const service = app.services.get<{ outer(): Promise<void> }>('SelfCalls');
      await service.outer();
      // Both decorated methods went through transaction(); the inner one
      // would JOIN the outer's transaction on a real service.
      expect(events.filter((event) => event === 'tx:begin')).toHaveLength(2);
      expect(events.filter((event) => event === 'tx:commit')).toHaveLength(2);
      expect(events).toContain('outer');
      expect(events).toContain('inner');
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('keeps DI scopes and disposal unchanged for a decorated class, and an undecorated one', async () => {
    metadataStore.clear();
    const events: string[] = [];

    let transientBuilt = 0;
    @Injectable({ token: 'transient-deco', scope: 'transient' })
    class TransientDeco {
      constructor() {
        transientBuilt += 1;
      }

      @Transactional()
      async noop(): Promise<void> {}
    }

    let singletonBuilt = 0;
    @Injectable({ token: 'plain-singleton' })
    class PlainSingleton {
      constructor() {
        singletonBuilt += 1;
      }
    }

    @Injectable({ token: 'disposable-deco' })
    class DisposableDeco {
      @Transactional()
      async noop(): Promise<void> {}
    }
    const disposedArgs: unknown[] = [];
    let disposable: DisposableDeco | undefined;

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        {
          name: 'disposable-registrar',
          version: '0.0.0',
          dependencies: ['di-plugin'],
          register(ctx: IPluginContext): void {
            ctx.container?.register(
              'disposable-deco',
              { useClass: DisposableDeco },
              {
                dispose: (instance: unknown): void => {
                  disposedArgs.push(instance);
                },
              },
            );
          },
        },
        DecoratorPlugin({ services: [TransientDeco, PlainSingleton, DisposableDeco] }),
      ],
    });
    await app.start();
    try {
      const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
      // Transient: one construction per resolve, interception intact.
      const first = container.resolve<TransientDeco>('transient-deco');
      const second = container.resolve<TransientDeco>('transient-deco');
      expect(transientBuilt).toBe(2);
      expect(first).not.toBe(second);
      await first.noop();
      expect(events).toContain('tx:begin');
      // Undecorated singleton: token and class resolve to ONE instance,
      // constructed once — the useClass merge the plugin always did.
      const viaToken = container.resolve<PlainSingleton>('plain-singleton');
      const viaClass = container.resolve<PlainSingleton>(PlainSingleton);
      expect(viaToken).toBe(viaClass);
      expect(singletonBuilt).toBe(1);
      // Disposal: the decorated instance built by the container is disposed once.
      disposable = container.resolve<DisposableDeco>('disposable-deco');
      await disposable.noop();
    } finally {
      await app.stop();
      metadataStore.clear();
    }
    expect(disposedArgs).toHaveLength(1);
    expect(disposedArgs[0]).toBe(disposable);
    expect(disposable).toBeInstanceOf(DisposableDeco);
  });
});

describe('decorator provider checks at start', () => {
  it('lists the database and cache capabilities as optional dependencies', () => {
    const plugin = DecoratorPlugin();
    expect(plugin.optionalDependencies).toContain(CAPABILITIES.DATABASE);
    expect(plugin.optionalDependencies).toContain(CAPABILITIES.CACHE);
  });

  it('refuses @Cacheable over a plain ICacheStore, naming the token and the custom-store way out', async () => {
    metadataStore.clear();
    const plainStore: ICacheStore = {
      get: async () => null,
      set: async () => undefined,
      delete: async () => true,
      has: async () => false,
      clear: async () => undefined,
    };

    class Reader {
      @Cacheable({ key: () => 'k' })
      async read(): Promise<string> {
        return 'v';
      }
    }

    const refusing = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('plain-cache', CAPABILITIES.CACHE, plainStore),
        DecoratorPlugin({ services: [Reader] }),
      ],
    });
    const outcome = await refusing.start().then(
      () => 'started',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    const message = (outcome as Error).message;
    expect(message).toContain('Reader.read');
    expect(message).toContain('@Cacheable');
    expect(message).toContain("'cache'");
    expect(message).toContain('getOrSet');
    expect(message).toContain("type: 'custom'");

    // The SAME provider serves @CacheEvict, which needs only delete/clear.
    class Evictor {
      @CacheEvict({ allEntries: true })
      async evict(): Promise<void> {}
    }
    const working = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('plain-cache', CAPABILITIES.CACHE, plainStore),
        DecoratorPlugin({ services: [Evictor] }),
      ],
    });
    await working.start();
    try {
      const evictor = working.services.get<{ evict(): Promise<void> }>('Evictor');
      await expect(evictor.evict()).resolves.toBeUndefined();
    } finally {
      await working.stop();
      metadataStore.clear();
    }
  });

  it('refuses each decorator whose provider is absent or shape-mismatched, naming class, method, token and plugin', async () => {
    metadataStore.clear();
    const brokenDatabase: Record<string, unknown> = {
      getRepository: (): never => {
        throw new Error('no repository');
      },
      // transaction deliberately missing.
      query: (): Promise<never> => Promise.reject(new Error('no query')),
      migrate: (): Promise<never> => Promise.reject(new Error('migrations unsupported')),
      isHealthy: () => Promise.resolve(true),
      close: () => Promise.resolve(),
    };

    // Each case builds a fresh class so the metadata cannot bleed between cases.
    const cases: readonly {
      readonly title: string;
      readonly build: () => IPlugin[];
      readonly message: readonly string[];
    }[] = [
      {
        title: '@Transactional with no database provider',
        build: () => {
          class NoDb {
            @Transactional()
            async go(): Promise<void> {}
          }
          return [DecoratorPlugin({ services: [NoDb] })];
        },
        message: ['NoDb.go', '@Transactional', "'database'", 'DatabasePlugin'],
      },
      {
        title: '@Transactional with a named provider missing',
        build: () => {
          class NoReports {
            @Transactional({ database: 'reports' })
            async go(): Promise<void> {}
          }
          return [DecoratorPlugin({ services: [NoReports] })];
        },
        message: ['NoReports.go', "'database.reports'"],
      },
      {
        title: '@Transactional whose provider has no transaction function',
        build: () => {
          class BrokenDb {
            @Transactional()
            async go(): Promise<void> {}
          }
          return [
            providerPlugin('broken-database', CAPABILITIES.DATABASE, brokenDatabase),
            DecoratorPlugin({ services: [BrokenDb] }),
          ];
        },
        message: ['BrokenDb.go', "'database'", 'transaction()'],
      },
      {
        title: '@Cacheable with no cache provider',
        build: () => {
          class NoCache {
            @Cacheable({ key: () => 'k' })
            async go(): Promise<string> {
              return 'v';
            }
          }
          return [DecoratorPlugin({ services: [NoCache] })];
        },
        message: ['NoCache.go', '@Cacheable', "'cache'", 'CachePlugin'],
      },
      {
        title: '@CacheEvict with no cache provider',
        build: () => {
          class NoCacheEvict {
            @CacheEvict({ key: () => 'k' })
            async go(): Promise<void> {}
          }
          return [DecoratorPlugin({ services: [NoCacheEvict] })];
        },
        message: ['NoCacheEvict.go', '@CacheEvict', "'cache'", 'CachePlugin'],
      },
    ];

    try {
      for (const testCase of cases) {
        const app = createApplication({
          plugins: [RuntimePlugin(), ...testCase.build()],
        });
        const outcome = await app.start().then(
          () => 'started',
          (error: unknown) => error,
        );
        expect(outcome, testCase.title).toBeInstanceOf(Error);
        const message = (outcome as Error).message;
        for (const fragment of testCase.message) {
          expect(message, `${testCase.title}: ${fragment}`).toContain(fragment);
        }
      }
    } finally {
      metadataStore.clear();
    }
  });

  it('checks in onInit: a named database registered after DecoratorPlugin is still seen', async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'late-notes' })
    class LateNotes {
      @Transactional({ database: 'reports' })
      async record(): Promise<string> {
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        // Registered AFTER DecoratorPlugin, at the lowest priority, so at
        // DecoratorPlugin's register() the token was still absent. The check
        // runs in onInit, after every plugin has registered.
        DecoratorPlugin({ services: [LateNotes] }),
        {
          name: 'late-reports',
          version: '0.0.0',
          priority: PLUGIN_PRIORITY.LOWEST,
          register(ctx: IPluginContext): void {
            ctx.services.register('database.reports', runnerDouble(events));
          },
        },
      ],
    });
    await app.start();
    try {
      const notes = app.services.get<{ record(): Promise<string> }>('late-notes');
      await expect(notes.record()).resolves.toBe('ok');
      expect(events).toContain('tx:begin');
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });
});

describe('method-binding internals', () => {
  it('refuses a capability the application does not provide, through the binding', () => {
    const resolver = { has: (): boolean => false, get: (): unknown => undefined };
    class Bound {}
    const instance = new Bound();
    bindInstance(instance, resolver, Bound);
    expect(() => requireBinding(instance, 'go').capability('missing-token')).toThrow(
      /'missing-token'/,
    );
    expect(() => requireBinding(instance, 'go').capability('missing-token')).toThrow(/Bound/);
  });

  it('labels an instance with no constructor, and a non-object this, anonymous', () => {
    expect(() => requireBinding(Object.create(null), 'go')).toThrow(/anonymous\.go/);
    expect(() => requireBinding(42, 'go')).toThrow(DecoratedMethodUnboundError);
  });

  it('returns a non-instance value unchanged from the alias binder', () => {
    const resolver = { has: (): boolean => false, get: (): unknown => undefined };
    class Deco {}
    const stranger = { notAnInstance: true };
    expect(bindIfDecoratedInstance(stranger, Deco, resolver)).toBe(stranger);
    expect(bindIfDecoratedInstance(undefined, Deco, resolver)).toBeUndefined();
  });

  it('binds nothing for factory products that cannot carry a class', () => {
    const resolver = { has: (): boolean => false, get: (): unknown => undefined };
    // A primitive product, a null-prototype object with no constructor, and an
    // instance of a class with no intercepted methods.
    expect(bindByRuntimeConstructor(42, resolver)).toBeUndefined();
    expect(bindByRuntimeConstructor(Object.create(null), resolver)).toBeUndefined();
    class Plain {}
    expect(bindByRuntimeConstructor(new Plain(), resolver)).toBeUndefined();
  });

  it('is idempotent for the same application and refuses a second application', () => {
    const appA = { has: (): boolean => true, get: (): unknown => undefined };
    const appB = { has: (): boolean => true, get: (): unknown => undefined };
    class Twice {}
    const instance = new Twice();
    bindInstance(instance, appA, Twice);
    // The same application resolving (and binding) twice is the normal case.
    expect(() => bindInstance(instance, appA, Twice)).not.toThrow();
    expect(() => bindInstance(instance, appB, Twice)).toThrow(
      /Twice is already bound to another application/,
    );
  });

  it('reports whether a class carries an intercepted method', () => {
    metadataStore.clear();
    class Plain {
      async go(): Promise<void> {}
    }
    expect(carriesInterceptedMethods(Plain)).toBe(false);
    class Decorated {
      @Transactional()
      async go(): Promise<void> {}
    }
    expect(carriesInterceptedMethods(Decorated)).toBe(true);
    class CacheDecorated {
      @Cacheable({ key: () => 'k' })
      async go(): Promise<string> {
        return 'v';
      }
    }
    expect(carriesInterceptedMethods(CacheDecorated)).toBe(true);
    class EvictDecorated {
      @CacheEvict({ key: () => 'k' })
      async go(): Promise<void> {}
    }
    expect(carriesInterceptedMethods(EvictDecorated)).toBe(true);
    metadataStore.clear();
  });

  it('fails closed when a hand-wired @CacheEvict carries neither key nor allEntries', async () => {
    metadataStore.clear();
    const resolver: BindingResolver = {
      has: (): boolean => true,
      get: (): unknown => cacheDouble([]),
    };

    let runs = 0;
    class HandWired {
      // @ts-expect-error -- `{}` matches neither union arm; the runtime guard
      // below is the backstop for a declaration that skipped the start walk.
      @CacheEvict({})
      async go(): Promise<string> {
        runs += 1;
        return 'ran';
      }
    }

    // The plugin's start walk refuses this declaration before any application
    // starts; the guard in the replacement is the fail-closed backstop for a
    // call that reaches it anyway.
    const instance = new HandWired();
    bindInstance(instance, resolver, HandWired);
    await expect(instance.go()).rejects.toThrow(TypeError);
    await expect(instance.go()).rejects.toThrow(/neither 'key' nor 'allEntries'/);
    // Refused before the method body: nothing it changes goes un-evicted.
    expect(runs).toBe(0);

    // Both arms set: refused the same way, before the body.
    class BothArms {
      // @ts-expect-error -- both union arms at once is a type error too.
      @CacheEvict({ key: () => 'k', allEntries: true })
      async go(): Promise<string> {
        runs += 1;
        return 'ran';
      }
    }
    const both = new BothArms();
    bindInstance(both, resolver, BothArms);
    await expect(both.go()).rejects.toThrow(/both 'key' and 'allEntries'/);
    expect(runs).toBe(0);
    metadataStore.clear();
  });

  it('rejects — never throws synchronously — when the binding lacks the capability', async () => {
    metadataStore.clear();
    const bodyRan: string[] = [];

    class MissingProvider {
      @Transactional()
      async record(): Promise<string> {
        bodyRan.push('record');
        return 'v';
      }
    }

    // A bound instance whose application provides nothing: the capability
    // refusal surfaces as a rejection the caller's `.catch` handles.
    const instance = new MissingProvider();
    bindInstance(
      instance,
      { has: (): boolean => false, get: (): unknown => undefined },
      MissingProvider,
    );
    let caught: unknown;
    const handled = instance.record().catch((error: unknown): void => {
      caught = error;
    });
    await handled;
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("'database'");
    // The body never ran undecorated.
    expect(bodyRan).toEqual([]);
    metadataStore.clear();
  });
});

describe('compile-time refusals, repeated decorators and instances the plugin did not construct', () => {
  it('refuses a key whose parameters are in the wrong order, at compile time', () => {
    metadataStore.clear();
    class WrongOrder {
      // @ts-expect-error -- the key's parameter tuple must mirror the method's
      // exactly: the method takes (id: string, qty: number), the key declares
      // them swapped, so the decorator cannot pass the method's arguments.
      @Cacheable({ key: (qty: number, id: string) => `${id}:${qty}` })
      async write(id: string, qty: number): Promise<string> {
        return `${id}:${qty}`;
      }
    }
    expect(new WrongOrder()).toBeDefined();
    metadataStore.clear();
  });

  it('refuses a key whose parameter type differs from the method, at compile time', () => {
    metadataStore.clear();
    class WrongType {
      // @ts-expect-error -- the key declares a number where the method takes a
      // string: applying the decorator to the method fails, not just the call.
      @Cacheable({ key: (count: number) => `n:${count}` })
      async read(id: string): Promise<string> {
        return id;
      }
    }
    expect(new WrongType()).toBeDefined();
    metadataStore.clear();
  });

  it('refuses undefined-touched result types on @Cacheable at compile time', () => {
    metadataStore.clear();
    class UndefinedResults {
      // @ts-expect-error -- `Promise<void>` admits undefined; the stores have
      // no JSON form for it.
      @Cacheable({ key: () => 'k' })
      async go(): Promise<void> {}
    }
    class ExplicitUndefined {
      // @ts-expect-error -- `Promise<undefined>` is refused outright.
      @Cacheable({ key: () => 'k' })
      async go(): Promise<undefined> {
        return undefined;
      }
    }
    class UnionWithUndefined {
      // @ts-expect-error -- `Promise<T | undefined>` is refused: a result that
      // could be undefined can never be cached. The key matches the method's
      // parameters, so the result type is the only thing refused.
      @Cacheable({ key: (input: string) => `k:${input}` })
      async go(input: string): Promise<string | undefined> {
        return input;
      }
    }
    class AnyResult {
      // @ts-expect-error -- `Promise<any>` admits undefined, so it is refused.
      @Cacheable({ key: () => 'k' })
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the refused shape under test
      async go(): Promise<any> {
        return 'v';
      }
    }
    class UnknownResult {
      // @ts-expect-error -- `Promise<unknown>` admits undefined, so it is refused.
      @Cacheable({ key: () => 'k' })
      async go(): Promise<unknown> {
        return 'v';
      }
    }
    // Positive control for the union case above: the same parameters with a
    // result that excludes undefined compile.
    class UnionWithoutUndefined {
      @Cacheable({ key: (input: string) => `k:${input}` })
      async go(input: string): Promise<string> {
        return input;
      }
    }
    // The null-tolerant shape compiles and runs; a stored null is a miss.
    class NullTolerant {
      @Cacheable({ key: () => 'k' })
      async go(): Promise<string | null> {
        return null;
      }
    }
    expect([
      UndefinedResults,
      ExplicitUndefined,
      UnionWithUndefined,
      AnyResult,
      UnknownResult,
      UnionWithoutUndefined,
      NullTolerant,
    ]).toHaveLength(7);
    metadataStore.clear();
  });

  it('refuses a second @Transactional on one method at start', async () => {
    metadataStore.clear();
    class RepeatedTransactional {
      @Transactional()
      @Transactional()
      async go(): Promise<string> {
        return 'v';
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ services: [RepeatedTransactional] })],
    });
    const outcome = await app.start().then(
      () => 'started',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('RepeatedTransactional.go');
    expect((outcome as Error).message).toContain('@Transactional');
    expect((outcome as Error).message).toContain('carries 2');
    metadataStore.clear();
  });

  it('refuses a second @Cacheable on one method at start', async () => {
    metadataStore.clear();
    class RepeatedCacheable {
      @Cacheable({ key: () => 'a' })
      @Cacheable({ key: () => 'b' })
      async go(): Promise<string> {
        return 'v';
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ services: [RepeatedCacheable] })],
    });
    const outcome = await app.start().then(
      () => 'started',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('RepeatedCacheable.go');
    expect((outcome as Error).message).toContain('@Cacheable');
    expect((outcome as Error).message).toContain('carries 2');
    metadataStore.clear();
  });

  it('refuses a second @CacheEvict on one method at start', async () => {
    metadataStore.clear();
    class RepeatedEvict {
      @CacheEvict({ key: () => 'a' })
      @CacheEvict({ key: () => 'b' })
      async go(): Promise<string> {
        return 'v';
      }
    }
    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ services: [RepeatedEvict] })],
    });
    const outcome = await app.start().then(
      () => 'started',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('RepeatedEvict.go');
    expect((outcome as Error).message).toContain('@CacheEvict');
    expect((outcome as Error).message).toContain('carries 2');
    metadataStore.clear();
  });

  it('still starts with DIFFERENT decorators stacked on one method', async () => {
    metadataStore.clear();
    const events: string[] = [];

    class Mixed {
      @Cacheable({ key: () => 'mixed' })
      @Transactional()
      async go(): Promise<string> {
        events.push('method');
        return 'v';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        providerPlugin('fake-cache', CAPABILITIES.CACHE, cacheDouble(events)),
        DecoratorPlugin({ services: [Mixed] }),
      ],
    });
    await app.start();
    try {
      const service = app.services.get<{ go(): Promise<string> }>('Mixed');
      await expect(service.go()).resolves.toBe('v');
      expect(events).toEqual(['cache:getOrSet', 'tx:begin', 'method', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('binds an instance the application registered itself in the registry', async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'Pre' })
    class Pre {
      @Transactional()
      async run(): Promise<string> {
        events.push('run');
        return 'ok';
      }
    }

    const pre = new Pre();
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        {
          name: 'pre-registrar',
          version: '0.0.0',
          priority: PLUGIN_PRIORITY.NORMAL,
          register(ctx: IPluginContext): void {
            ctx.services.register('Pre', pre);
          },
        },
        DecoratorPlugin({ services: [Pre] }),
      ],
    });
    await app.start();
    try {
      // The plugin skipped construction — the token was already registered —
      // yet the pre-registered instance must answer, decorated.
      await expect(pre.run()).resolves.toBe('ok');
      expect(events).toEqual(['tx:begin', 'run', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('binds an overrideProvider whose dependencies register later, resolved by its string token only', async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'ledger' })
    class Ledger {
      @Transactional()
      async record(): Promise<string> {
        events.push('record');
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        // The override builds through `late-dep`, which registers LATER (at
        // the lowest priority), so the eager resolve at register() defers.
        overrideProvider('ledger', { useFactory: () => new Ledger(), inject: ['late-dep'] }),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ services: [Ledger] }),
        {
          name: 'late-dep-provider',
          version: '0.0.0',
          priority: PLUGIN_PRIORITY.LOWEST,
          register(ctx: IPluginContext): void {
            ctx.container?.register('late-dep', { useValue: 'dep' });
          },
        },
      ],
    });
    await app.start();
    try {
      const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
      const ledger = container.resolve<Ledger>('ledger');
      await expect(ledger.record()).resolves.toBe('ok');
      expect(events).toEqual(['tx:begin', 'record', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('binds a @Module factory product carrying intercepted methods', async () => {
    metadataStore.clear();
    const events: string[] = [];

    class FactoryLedger {
      @Transactional()
      async record(): Promise<string> {
        events.push('record');
        return 'ok';
      }
    }

    @Module({ providers: [{ provide: 'factory-ledger', useFactory: () => new FactoryLedger() }] })
    class FactoryModule {}

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ modules: [FactoryModule] }),
      ],
    });
    await app.start();
    try {
      const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
      const ledger = container.resolve<{ record(): Promise<string> }>('factory-ledger');
      await expect(ledger.record()).resolves.toBe('ok');
      expect(events).toEqual(['tx:begin', 'record', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('includes a @Module factory product in the start walk', async () => {
    metadataStore.clear();

    class FactoryReader {
      @Cacheable({ key: () => 'k' })
      async read(): Promise<string> {
        return 'v';
      }
    }

    @Module({ providers: [{ provide: 'factory-reader', useFactory: () => new FactoryReader() }] })
    class ReaderModule {}

    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ modules: [ReaderModule] })],
    });
    const outcome = await app.start().then(
      () => 'started',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('FactoryReader.read');
    expect((outcome as Error).message).toContain("'cache'");
    expect((outcome as Error).message).toContain('CachePlugin');
    metadataStore.clear();
  });

  it.each(['missing member', 'valid member', 'request scoped'] as const)(
    'checks a container cache capability at start: %s',
    async (variant) => {
      metadataStore.clear();
      const events: string[] = [];
      let builds = 0;
      const late = variant !== 'request scoped';

      @Injectable({ token: 'report-reader' })
      class ReportReader {
        @Cacheable({ key: () => 'report' })
        async read(): Promise<string> {
          events.push('read');
          return 'report';
        }
      }

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DiPlugin(),
          DecoratorPlugin({ services: [ReportReader] }),
          {
            name: 'container-cache',
            version: '0.0.0',
            priority: PLUGIN_PRIORITY.LOW + 1,
            register(ctx: IPluginContext): void {
              ctx.lifecycle.onInit(() => {
                expect(builds).toBe(0);
                if (late) ctx.container?.register('cache-config', { useValue: {} });
              });
              ctx.container?.register(
                CAPABILITIES.CACHE,
                {
                  useFactory: (): object => {
                    builds++;
                    if (variant === 'missing member') return {};
                    return cacheDouble(events);
                  },
                  inject: late ? ['cache-config'] : [],
                },
                { scope: late ? 'singleton' : 'scoped' },
              );
            },
          },
        ],
      });
      try {
        if (variant !== 'valid member') {
          await expect(app.start()).rejects.toMatchObject({
            name: 'DecoratorCapabilityError',
            message: expect.stringMatching(
              variant === 'missing member'
                ? /ReportReader\.read.*'cache'.*getOrSet/
                : /ReportReader\.read.*'cache'.*singleton or registry provider/,
            ),
          });
          expect(builds).toBe(late ? 1 : 0);
          return;
        }
        await app.start();
        expect(builds).toBe(1);
        const reader = app.services
          .get<IContainer>(CAPABILITIES.DI_CONTAINER)
          .resolve<ReportReader>('report-reader');
        await expect(reader.read()).resolves.toBe('report');
        await expect(reader.read()).resolves.toBe('report');
        expect(events).toEqual(['cache:getOrSet', 'read', 'cache:getOrSet']);
      } finally {
        await app.stop();
        metadataStore.clear();
      }
    },
  );

  it.each(['DI value', 'registry value', 'registry factory'] as const)(
    'binds a decorated subclass under a plain listed token: %s',
    async (registration) => {
      metadataStore.clear();
      const events: string[] = [];

      @Injectable({ token: 'reports' })
      class Reports {
        readonly label = 'reports';
      }

      class CachedReports extends Reports {
        @Cacheable({ key: () => 'reports' })
        async read(): Promise<string> {
          events.push('read');
          return 'report';
        }
      }

      @Injectable({ token: 'plain-reports' })
      class PlainReports {
        readonly label = 'plain';
      }

      const cached = new CachedReports();
      const plain = new PlainReports();
      const withDi = registration === 'DI value';
      const cachedRegistration: IPlugin =
        registration === 'registry factory'
          ? {
              name: 'lazy-reports',
              version: '0.0.0',
              register(ctx: IPluginContext): void {
                ctx.services.registerFactory('reports', () => {
                  ctx.services.get('reports-config');
                  return cached;
                });
              },
            }
          : withDi
            ? overrideProvider('reports', { useValue: cached })
            : providerPlugin('cached-reports', 'reports', cached);
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          ...(withDi ? [DiPlugin()] : []),
          cachedRegistration,
          withDi
            ? overrideProvider('plain-reports', { useValue: plain })
            : providerPlugin('plain-reports', 'plain-reports', plain),
          providerPlugin('fake-cache', CAPABILITIES.CACHE, cacheDouble(events)),
          DecoratorPlugin({ services: [Reports, PlainReports] }),
          {
            name: 'late-reports-config',
            version: '0.0.0',
            priority: PLUGIN_PRIORITY.LOW + 1,
            register(ctx: IPluginContext): void {
              if (registration !== 'registry factory') return;
              ctx.lifecycle.onInit(async () => {
                ctx.services.register('reports-config', {});
                const early = ctx.services.get<CachedReports>('reports');
                await expect(early.read()).rejects.toThrow(DecoratedMethodUnboundError);
              });
            },
          },
        ],
      });
      await app.start();
      try {
        const get = withDi
          ? <T>(token: string): T =>
              app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER).resolve<T>(token)
          : <T extends object>(token: string): T => app.services.get<T>(token);
        const actual = get<CachedReports>('reports');
        expect(actual).toBe(cached);
        expect(get<PlainReports>('plain-reports')).toBe(plain);
        await expect(actual.read()).resolves.toBe('report');
        await expect(actual.read()).resolves.toBe('report');
        expect(events).toEqual(['cache:getOrSet', 'read', 'cache:getOrSet']);
      } finally {
        await app.stop();
        metadataStore.clear();
      }
    },
  );

  it('rejects a singleton class alias for a request-scoped override', async () => {
    metadataStore.clear();
    const token = 'scoped-reports';

    @Injectable({ token })
    class Reports {}

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        overrideProvider(token, { useClass: Reports }, { scope: 'scoped' }),
        DecoratorPlugin({ services: [Reports] }),
      ],
    });
    try {
      await expect(app.start()).rejects.toThrow(/captive: Reports → scoped-reports/);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('binds a scoped decorated subclass through the plain class token in each scope', async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'scoped-reports', scope: 'scoped' })
    class Reports {}

    class CachedReports extends Reports {
      @Transactional()
      async read(): Promise<string> {
        return 'report';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        overrideProvider('scoped-reports', { useClass: CachedReports }, { scope: 'scoped' }),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ services: [Reports] }),
      ],
    });
    try {
      await app.start();
      const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
      const first = container.createScope();
      const second = container.createScope();
      try {
        const firstReports = first.resolve<CachedReports>('scoped-reports');
        const secondReports = second.resolve<CachedReports>('scoped-reports');
        expect(firstReports).not.toBe(secondReports);
        await expect(firstReports.read()).rejects.toThrow(DecoratedMethodUnboundError);
        expect(first.resolve(Reports)).toBe(firstReports);
        await expect(firstReports.read()).resolves.toBe('report');
        await expect(secondReports.read()).rejects.toThrow(DecoratedMethodUnboundError);
        expect(second.resolve(Reports)).toBe(secondReports);
        await expect(secondReports.read()).resolves.toBe('report');
        expect(events).toEqual(['tx:begin', 'tx:commit', 'tx:begin', 'tx:commit']);
      } finally {
        await first.dispose();
        await second.dispose();
      }
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it.each([true, false])(
    'checks a decorated scoped class at start (token override: %s)',
    async (override) => {
      metadataStore.clear();
      const events: string[] = [];

      @Injectable({ token: 'scoped-ledger', scope: 'scoped' })
      class ScopedLedger {
        @Transactional()
        async record(): Promise<string> {
          events.push('record');
          return 'ok';
        }
      }

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DiPlugin(),
          ...(override
            ? [overrideProvider('scoped-ledger', { useClass: ScopedLedger }, { scope: 'scoped' })]
            : []),
          providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
          DecoratorPlugin({ services: [ScopedLedger] }),
        ],
      });
      try {
        if (override) {
          await expect(app.start()).rejects.toMatchObject({
            name: 'DecoratorScopedOverrideError',
            message: expect.stringMatching(
              /scoped-ledger.*ScopedLedger.*Remove the override.*register the class/,
            ),
          });
          return;
        }
        await app.start();
        const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
        const scope = container.createScope();
        try {
          const ledger = scope.resolve<ScopedLedger>('scoped-ledger');
          expect(scope.resolve(ScopedLedger)).toBe(ledger);
          await expect(ledger.record()).resolves.toBe('ok');
          expect(events).toEqual(['tx:begin', 'record', 'tx:commit']);
        } finally {
          await scope.dispose();
        }
      } finally {
        await app.stop();
        metadataStore.clear();
      }
    },
  );

  it('reads a container-only capability provider during the start walk', async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'container-capability-svc' })
    class ContainerCapabilitySvc {
      @Transactional()
      async record(): Promise<string> {
        events.push('record');
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        // No database PLUGIN: the capability lives only in the container.
        {
          name: 'container-db',
          version: '0.0.0',
          dependencies: ['di-plugin'],
          register(ctx: IPluginContext): void {
            ctx.container?.register(CAPABILITIES.DATABASE, {
              useFactory: () => runnerDouble(events),
            });
          },
        },
        DecoratorPlugin({ services: [ContainerCapabilitySvc] }),
      ],
    });
    await app.start();
    try {
      const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
      const service = container.resolve<{ record(): Promise<string> }>('container-capability-svc');
      await expect(service.record()).resolves.toBe('ok');
      expect(events).toEqual(['tx:begin', 'record', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('propagates a capability provider that fails to construct, at start', async () => {
    metadataStore.clear();

    class NeedsCapability {
      @Transactional()
      async go(): Promise<string> {
        return 'v';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        {
          name: 'exploding-db',
          version: '0.0.0',
          dependencies: ['di-plugin'],
          register(ctx: IPluginContext): void {
            ctx.container?.register(CAPABILITIES.DATABASE, {
              useFactory: (): never => {
                throw new Error('capability exploded');
              },
            });
          },
        },
        DecoratorPlugin({ services: [NeedsCapability] }),
      ],
    });
    const outcome = await app.start().then(
      () => 'started',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('capability exploded');
    metadataStore.clear();
  });

  it('binds a scoped factory product inside its request scope', async () => {
    metadataStore.clear();
    const events: string[] = [];

    class ScopedLedger {
      @Transactional()
      async record(): Promise<string> {
        events.push('scoped-record');
        return 'ok';
      }
    }

    @Module({
      providers: [
        // Scoped: the product builds, and binds, in its request scope.
        { provide: 'scoped-ledger', useFactory: () => new ScopedLedger(), scope: 'scoped' },
        // A non-object product carries no class to walk or bind.
        { provide: 'plain-number', useFactory: (): number => 42 },
      ],
    })
    class MixedModule {}

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ modules: [MixedModule] }),
      ],
    });
    await app.start();
    try {
      const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
      const scope = container.createScope();
      const scoped = scope.resolve<{ record(): Promise<string> }>('scoped-ledger');
      await expect(scoped.record()).resolves.toBe('ok');
      expect(events).toEqual(['tx:begin', 'scoped-record', 'tx:commit']);
      await scope.dispose();
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });
});

describe('lazy factories, deferred overrides and inherited decorated methods', () => {
  it('keeps container-arm factories lazy: none runs at start, a throwing one included', async () => {
    metadataStore.clear();
    let builds = 0;

    class TransientLedger {
      @Transactional()
      async record(): Promise<string> {
        return 'ok';
      }
    }

    @Module({
      providers: [
        {
          provide: 'smtp',
          useFactory: (): never => {
            throw new Error('SMTP down at boot');
          },
        },
        {
          provide: 'counted',
          useFactory: (): object => {
            builds += 1;
            return {};
          },
        },
        {
          provide: 'transient-ledger',
          useFactory: (): TransientLedger => {
            builds += 1;
            return new TransientLedger();
          },
          scope: 'transient',
        },
      ],
    })
    class LazyModule {}

    const events: string[] = [];
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ modules: [LazyModule] }),
      ],
    });
    await app.start();
    try {
      // Nothing was built to find its class: start ran no factory.
      expect(builds).toBe(0);
      const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
      const ledger = container.resolve<{ record(): Promise<string> }>('transient-ledger');
      await expect(ledger.record()).resolves.toBe('ok');
      expect(builds).toBe(1);
      expect(events).toEqual(['tx:begin', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('checks a factory product built after start at its first build, every build until it passes', async () => {
    metadataStore.clear();

    class LateReader {
      @Cacheable({ key: () => 'k' })
      async read(): Promise<string> {
        return 'v';
      }
    }

    @Module({
      providers: [
        { provide: 'late-reader', useFactory: () => new LateReader(), scope: 'transient' },
      ],
    })
    class LateModule {}

    const app = createApplication({
      plugins: [RuntimePlugin(), DiPlugin(), DecoratorPlugin({ modules: [LateModule] })],
    });
    // No cache provider, but nothing builds the product: start succeeds.
    await app.start();
    try {
      const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(() => container.resolve('late-reader')).toThrow(
          /LateReader\.read is decorated with @Cacheable.*'cache'.*CachePlugin/s,
        );
      }
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('walks a factory product a later plugin built during register, at start', async () => {
    metadataStore.clear();

    class EarlyReader {
      @Cacheable({ key: () => 'k' })
      async read(): Promise<string> {
        return 'v';
      }
    }

    @Module({ providers: [{ provide: 'early-reader', useFactory: () => new EarlyReader() }] })
    class EarlyModule {}

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        DecoratorPlugin({ modules: [EarlyModule] }),
        {
          name: 'early-consumer',
          version: '0.0.0',
          dependencies: ['decorator-plugin'],
          register(ctx: IPluginContext): void {
            ctx.container?.resolve('early-reader');
          },
        },
      ],
    });
    const outcome = await app.start().then(
      () => 'started',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('EarlyReader.read');
    expect((outcome as Error).message).toContain('CachePlugin');
    metadataStore.clear();
  });

  it.each(['eager', 'late', 'unavailable'] as const)(
    'starts with a pre-registered plain registry factory: %s',
    async (availability) => {
      metadataStore.clear();
      let attempts = 0;

      @Injectable({ token: 'lazy-plain' })
      class LazyPlain {
        ping(): string {
          return 'pong';
        }
      }

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          {
            name: 'lazy-provider',
            version: '0.0.0',
            register(ctx: IPluginContext): void {
              ctx.services.registerFactory<LazyPlain>('lazy-plain', () => {
                attempts++;
                if (availability !== 'eager') ctx.services.get('plain-config');
                return new LazyPlain();
              });
            },
          },
          DecoratorPlugin({ services: [LazyPlain] }),
          {
            name: 'plain-config',
            version: '0.0.0',
            priority: PLUGIN_PRIORITY.LOW + 1,
            register(ctx: IPluginContext): void {
              ctx.lifecycle.onInit(() => {
                if (availability === 'late') ctx.services.register('plain-config', {});
              });
            },
          },
        ],
      });
      try {
        await app.start();
        expect(attempts).toBe(availability === 'eager' ? 1 : 2);
        if (availability === 'unavailable') {
          expect(() => app.services.get('lazy-plain')).toThrow(/plain-config/);
          expect(attempts).toBe(3);
          return;
        }
        expect(app.services.get<LazyPlain>('lazy-plain').ping()).toBe('pong');
        expect(attempts).toBe(availability === 'eager' ? 1 : 2);
      } finally {
        await app.stop();
        metadataStore.clear();
      }
    },
  );

  it.each(['late class', 'late subclass', 'throwing factory'] as const)(
    'starts with a pre-registered plain DI token: %s',
    async (variant) => {
      metadataStore.clear();
      const events: string[] = [];
      const unavailable = new Error('plain provider unavailable');
      let attempts = 0;

      class Plain {
        constructor(readonly label = '') {}

        async read(): Promise<string> {
          return this.label;
        }
      }

      class Cached extends Plain {
        @Cacheable({ key: () => 'plain-report' })
        override async read(): Promise<string> {
          events.push('read');
          return this.label;
        }
      }

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          DiPlugin(),
          overrideProvider<Plain>(
            'Plain',
            variant === 'throwing factory'
              ? {
                  useFactory: (): never => {
                    attempts++;
                    throw unavailable;
                  },
                  inject: [],
                }
              : { useClass: variant === 'late class' ? Plain : Cached, inject: ['late-label'] },
          ),
          providerPlugin('fake-cache', CAPABILITIES.CACHE, cacheDouble(events)),
          DecoratorPlugin({ services: [Plain] }),
          {
            name: 'late-label',
            version: '0.0.0',
            priority: PLUGIN_PRIORITY.LOW + 1,
            register(ctx: IPluginContext): void {
              ctx.lifecycle.onInit(() => {
                ctx.container?.register('late-label', { useValue: 'report' });
              });
            },
          },
        ],
      });
      try {
        await app.start();
        const container = app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER);
        if (variant === 'throwing factory') {
          expect(attempts).toBe(2);
          expect(() => container.resolve('Plain')).toThrow(unavailable);
          expect(attempts).toBe(3);
          return;
        }
        const reports = container.resolve<Plain>('Plain');
        await expect(reports.read()).resolves.toBe('report');
        await expect(reports.read()).resolves.toBe('report');
        expect(events).toEqual(
          variant === 'late subclass' ? ['cache:getOrSet', 'read', 'cache:getOrSet'] : [],
        );
      } finally {
        await app.stop();
        metadataStore.clear();
      }
    },
  );

  it.each(['DI factory', 'DI transient factory', 'DI constructor', 'registry factory'] as const)(
    'fails startup for a plain controller that cannot be built: %s',
    async (provider) => {
      metadataStore.clear();
      const unavailable = new Error('controller unavailable');
      const token = 'reports-controller';
      const fail = (): never => {
        throw unavailable;
      };

      @Injectable({ token })
      @Controller('/reports')
      class ReportsController {
        constructor(available = false) {
          if (!available) fail();
        }

        @Get('/')
        read(): string {
          return 'report';
        }
      }

      const plugins: IPlugin[] = [RuntimePlugin()];
      if (provider === 'registry factory') {
        plugins.push({
          name: 'controller-override',
          version: '0.0.0',
          register(ctx: IPluginContext): void {
            ctx.services.registerFactory(token, fail);
          },
        });
      } else {
        plugins.push(DiPlugin());
        if (provider === 'DI factory') {
          plugins.push(overrideProvider(token, { useFactory: fail, inject: [] }));
        }
        if (provider === 'DI transient factory') {
          let first = true;
          plugins.push(
            overrideProvider(
              token,
              {
                useFactory: () => {
                  if (!first) fail();
                  first = false;
                  return new ReportsController(true);
                },
                inject: [],
              },
              { scope: 'transient' },
            ),
          );
        }
      }
      const app = createApplication({
        plugins: [
          ...plugins,
          DecoratorPlugin({
            controllers: [ReportsController],
            services: provider === 'DI constructor' ? [ReportsController] : [],
          }),
        ],
      });
      try {
        await expect(app.start()).rejects.toBe(unavailable);
      } finally {
        await app.stop();
        metadataStore.clear();
      }
    },
  );

  it.each(['registry', 'DI'] as const)(
    'answers through a plain controller whose override resolves late: %s',
    async (mode) => {
      metadataStore.clear();
      const events: string[] = [];
      let label: string | undefined;

      @Controller('/reports')
      class ReportsController {
        constructor(readonly label = '') {}

        @Get('/')
        async read(): Promise<string> {
          return this.label;
        }
      }

      class CachedController extends ReportsController {
        @Cacheable({ key: () => 'controller-report' })
        override async read(): Promise<string> {
          events.push('read');
          return this.label;
        }
      }

      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          ...(mode === 'DI'
            ? [
                DiPlugin(),
                overrideProvider('ReportsController', {
                  useFactory: (): CachedController => {
                    if (label === undefined) throw new Error('controller label unavailable');
                    return new CachedController(label);
                  },
                  inject: [],
                }),
              ]
            : [
                {
                  name: 'controller-override',
                  version: '0.0.0',
                  register(ctx: IPluginContext): void {
                    ctx.services.registerFactory('ReportsController', () => {
                      ctx.services.get('controller-label');
                      return new CachedController('report');
                    });
                  },
                },
              ]),
          providerPlugin('fake-cache', CAPABILITIES.CACHE, cacheDouble(events)),
          DecoratorPlugin({ controllers: [ReportsController] }),
          {
            name: 'controller-label',
            version: '0.0.0',
            priority: PLUGIN_PRIORITY.LOW + 1,
            register(ctx: IPluginContext): void {
              ctx.lifecycle.onInit(() => {
                ctx.services.register('controller-label', {});
                label = 'report';
              });
            },
          },
        ],
      });
      try {
        await app.start();
        const controller =
          mode === 'DI'
            ? app.services
                .get<IContainer>(CAPABILITIES.DI_CONTAINER)
                .resolve<ReportsController>('ReportsController')
            : app.services.get<ReportsController>('ReportsController');
        await expect(controller.read()).resolves.toBe('report');
        const response = await app.inject({ method: 'GET', url: '/reports' });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toBe('report');
        expect(events).toEqual(['cache:getOrSet', 'read', 'cache:getOrSet']);
      } finally {
        await app.stop();
        metadataStore.clear();
      }
    },
  );

  it('fails the start when a deferred override still cannot resolve in onInit', async () => {
    metadataStore.clear();
    let attempts = 0;

    @Injectable({ token: 'stuck-ledger' })
    class StuckLedger {
      @Transactional()
      async record(): Promise<string> {
        return 'ok';
      }
    }

    // An override whose resolve keeps failing as a validation error: the
    // eager attempt defers it, and the onInit retry must not swallow it.
    const validationError = (): Error => {
      attempts += 1;
      const error = new Error('stuck-ledger cannot resolve');
      error.name = 'ContainerValidationError';
      return error;
    };

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DiPlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble([])),
        {
          name: 'stuck-override',
          version: '0.0.0',
          dependencies: ['di-plugin'],
          register(ctx: IPluginContext): void {
            ctx.container?.register('stuck-ledger', {
              useFactory: (): never => {
                throw validationError();
              },
            });
          },
        },
        DecoratorPlugin({ services: [StuckLedger] }),
      ],
    });
    const outcome = await app.start().then(
      () => 'started',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('stuck-ledger cannot resolve');
    // Once at register (deferred), once in the onInit retry (propagated).
    expect(attempts).toBeGreaterThanOrEqual(2);
    metadataStore.clear();
  });

  it('treats a strict Proxy product as not bindable instead of failing', async () => {
    metadataStore.clear();
    const strict = new Proxy(
      { ping: (): string => 'pong' },
      {
        // Own keys only: `constructor` (inherited) and `then` both throw.
        get(target, key): unknown {
          if (Object.hasOwn(target, key)) return target[key as keyof typeof target];
          throw new Error(`strict proxy: no ${String(key)}`);
        },
      },
    );
    expect(runtimeConstructorOf(strict)).toBeUndefined();
    expect(labelOf(strict)).toBe('anonymous');

    @Module({ providers: [{ provide: 'strict', useFactory: () => strict }] })
    class StrictModule {}

    // Registry arm (no DI) and container arm both build and hand it back.
    for (const withDi of [false, true]) {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          ...(withDi ? [DiPlugin()] : []),
          DecoratorPlugin({ modules: [StrictModule] }),
        ],
      });
      await app.start();
      try {
        const resolved = withDi
          ? app.services.get<IContainer>(CAPABILITIES.DI_CONTAINER).resolve<typeof strict>('strict')
          : app.services.get<typeof strict>('strict');
        expect(resolved.ping()).toBe('pong');
      } finally {
        await app.stop();
      }
    }
    metadataStore.clear();
  });

  it('binds an undecorated subclass of a decorated service, whichever class is read first', async () => {
    for (const order of ['sub-first', 'base-first'] as const) {
      metadataStore.clear();
      const events: string[] = [];

      class BaseLedger {
        @Transactional()
        async record(): Promise<string> {
          events.push(`record:${this.constructor.name}`);
          return 'ok';
        }
      }
      class SubLedger extends BaseLedger {}

      const services = order === 'sub-first' ? [SubLedger, BaseLedger] : [BaseLedger, SubLedger];
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
          DecoratorPlugin({ services }),
        ],
      });
      await app.start();
      try {
        await expect(app.services.get<SubLedger>('SubLedger').record()).resolves.toBe('ok');
        await expect(app.services.get<BaseLedger>('BaseLedger').record()).resolves.toBe('ok');
        expect(events.filter((e) => e === 'tx:begin')).toHaveLength(2);
      } finally {
        await app.stop();
      }
    }
    metadataStore.clear();
  });

  it('lists every decorated method in the chain, an overridden one included', () => {
    metadataStore.clear();

    class Base {
      @Transactional()
      async kept(): Promise<string> {
        return 'base';
      }
      @Cacheable({ key: () => 'k' })
      async overridden(): Promise<string> {
        return 'base';
      }
    }
    @Injectable()
    class Decorated extends Base {
      @CacheEvict({ allEntries: true })
      async own(): Promise<string> {
        return 'own';
      }
      override async overridden(): Promise<string> {
        return 'sub';
      }
    }
    class Plain {
      async go(): Promise<string> {
        return 'plain';
      }
    }

    const names = interceptedMethodsOf(Decorated).map(({ owner, name }) => `${owner.name}.${name}`);
    // The override can reach Base.overridden through `super`, so it stays.
    expect(names.sort()).toEqual(['Base.kept', 'Base.overridden', 'Decorated.own']);
    expect(carriesInterceptedMethods(Decorated)).toBe(true);
    expect(carriesInterceptedMethods(Plain)).toBe(false);
    metadataStore.clear();
  });

  it('runs the start walk over inherited decorated methods', async () => {
    metadataStore.clear();

    class CachedBase {
      @Cacheable({ key: () => 'k' })
      async read(): Promise<string> {
        return 'v';
      }
    }
    class CachedSub extends CachedBase {}

    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ services: [CachedSub] })],
    });
    const outcome = await app.start().then(
      () => 'started',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('CachedSub.read');
    expect((outcome as Error).message).toContain('CachePlugin');
    metadataStore.clear();
  });
});

describe('subclasses, overrides and classes first bound after start', () => {
  it('gives an undecorated subclass its base class method records, but not its class records', () => {
    metadataStore.clear();

    class Retention {
      @Cron('0 3 * * *')
      async sweep(): Promise<void> {}
    }
    class NightlyRetention extends Retention {}

    @Controller('/base')
    class BaseController {}
    class SubController extends BaseController {}

    // Read the subclass first: the base's records must not move to it, and it
    // must still see them.
    expect(metadataStore.getIngress(NightlyRetention)).toHaveLength(1);
    expect(metadataStore.getIngress(Retention)).toHaveLength(1);
    // A class decorator's records stay with the class it decorated.
    expect(metadataStore.getController(SubController)).toBeUndefined();
    expect(metadataStore.getController(BaseController)).toBeDefined();
    metadataStore.clear();
  });

  it('binds a subclass that overrides a decorated method and calls super', async () => {
    metadataStore.clear();
    const events: string[] = [];

    class Ledger {
      @Transactional()
      async save(): Promise<string> {
        events.push('save');
        return 'ok';
      }
    }
    class Audited extends Ledger {
      override async save(): Promise<string> {
        events.push('audit');
        return super.save();
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        DecoratorPlugin({ services: [Audited] }),
      ],
    });
    await app.start();
    try {
      await expect(app.services.get<Audited>('Audited').save()).resolves.toBe('ok');
      expect(events).toEqual(['audit', 'tx:begin', 'save', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('checks an override by its runtime class, which may add decorated methods', async () => {
    metadataStore.clear();

    @Injectable({ token: 'svc' })
    class Svc {
      @Transactional()
      async write(): Promise<string> {
        return 'w';
      }
    }
    class CachingSvc extends Svc {
      @Cacheable({ key: () => 'k' })
      async read(): Promise<string> {
        return 'r';
      }
    }

    for (const withDi of [true, false]) {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          ...(withDi
            ? [DiPlugin(), overrideProvider('svc', { useValue: new CachingSvc() })]
            : [providerPlugin('pre-svc', 'svc', new CachingSvc())]),
          providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble([])),
          DecoratorPlugin({ services: [Svc] }),
        ],
      });
      // No cache provider: the override's own @Cacheable method is checked.
      const outcome = await app.start().then(
        () => 'started',
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain('CachingSvc.read');
      expect((outcome as Error).message).toContain('CachePlugin');
    }
    metadataStore.clear();
  });

  it('binds and checks a class first bound after start, refusing it until its provider exists', async () => {
    metadataStore.clear();

    class Late {
      @Cacheable({ key: () => 'k' })
      async read(): Promise<string> {
        return 'r';
      }
    }
    const resolver: BindingResolver = { has: (): boolean => false, get: (): unknown => undefined };
    const checks: string[] = [];
    const checking: BindingResolver = {
      ...resolver,
      onBound: (target): void => {
        checks.push(target.name);
        throw new Error('refused');
      },
    };
    const instance = new Late();
    expect(() => bindInstance(instance, checking, Late)).toThrow('refused');
    // Refused: the instance is NOT bound, so a later bind asks again.
    await expect(instance.read()).rejects.toThrow(DecoratedMethodUnboundError);
    expect(() => bindInstance(instance, checking, Late)).toThrow('refused');
    expect(checks).toEqual(['Late', 'Late']);
    metadataStore.clear();
  });
});

describe('lazy factories, eager plugins, inherited labels and non-function keys', () => {
  it('binds a lazily pre-registered decorated service in onInit, after later plugins register', async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'lazy-ledger' })
    class LazyLedger {
      audit: { note(): void } | undefined;

      @Transactional()
      async record(): Promise<string> {
        this.audit?.note();
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        {
          name: 'lazy-ledger-provider',
          version: '0.0.0',
          register(ctx: IPluginContext): void {
            // Its factory reads a capability a LATER plugin registers.
            ctx.services.registerFactory<LazyLedger>('lazy-ledger', () => {
              const ledger = new LazyLedger();
              ledger.audit = ctx.services.get<{ note(): void }>('audit-note');
              return ledger;
            });
          },
        },
        DecoratorPlugin({ services: [LazyLedger] }),
        providerPlugin('late-audit', 'audit-note', { note: () => events.push('note') }),
      ],
    });
    await app.start();
    try {
      await expect(app.services.get<LazyLedger>('lazy-ledger').record()).resolves.toBe('ok');
      expect(events).toEqual(['tx:begin', 'note', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it("binds an eager pre-registered instance at register, so an earlier plugin's onInit can call it", async () => {
    metadataStore.clear();
    const events: string[] = [];

    @Injectable({ token: 'eager-ledger' })
    class EagerLedger {
      @Transactional()
      async record(): Promise<string> {
        events.push('record');
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        providerPlugin('fake-database', CAPABILITIES.DATABASE, runnerDouble(events)),
        {
          name: 'seeding-plugin',
          version: '0.0.0',
          register(ctx: IPluginContext): void {
            const ledger = new EagerLedger();
            ctx.services.register('eager-ledger', ledger);
            // Runs before DecoratorPlugin's own onInit hook.
            ctx.lifecycle.onInit(async () => {
              await ledger.record();
            });
          },
        },
        DecoratorPlugin({ services: [EagerLedger] }),
      ],
    });
    await app.start();
    try {
      expect(events).toEqual(['tx:begin', 'record', 'tx:commit']);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('names the declaring class when an inherited decoration is refused', async () => {
    metadataStore.clear();

    class CachedBase {
      @Cacheable({ key: () => 'k' })
      async read(): Promise<string> {
        return 'v';
      }
    }
    class Audited extends CachedBase {
      override async read(): Promise<string> {
        return super.read();
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ services: [Audited] })],
    });
    const outcome = await app.start().then(
      () => 'started',
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('Audited.read (declared on CachedBase)');
    metadataStore.clear();
  });

  it('refuses a key that is not a function, at start and before the body', async () => {
    metadataStore.clear();
    let runs = 0;
    // JavaScript callers only: the option types refuse these at compile time.
    const stringKey = { key: 'report:1' } as unknown as CacheEvictOptions<[]>;

    class JsEvict {
      @CacheEvict(stringKey)
      async go(): Promise<string> {
        runs += 1;
        return 'ran';
      }
    }
    class JsCacheable {
      @Cacheable({ key: 'report:1' } as unknown as CacheableOptions<[]>)
      async go(): Promise<string> {
        return 'v';
      }
    }

    for (const [target, label] of [
      [JsEvict, 'JsEvict.go'],
      [JsCacheable, 'JsCacheable.go'],
    ] as const) {
      const app = createApplication({
        plugins: [
          RuntimePlugin(),
          providerPlugin('fake-cache', CAPABILITIES.CACHE, cacheDouble([])),
          DecoratorPlugin({ services: [target] }),
        ],
      });
      const outcome = await app.start().then(
        () => 'started',
        (error: unknown) => error,
      );
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toContain(`${label} is decorated with`);
      expect((outcome as Error).message).toContain("'key' is not a function");
    }

    // The runtime guard, for a bound instance the start walk never saw.
    const instance = new JsEvict();
    bindInstance(
      instance,
      { has: (): boolean => true, get: (): unknown => cacheDouble([]) },
      JsEvict,
    );
    await expect(instance.go()).rejects.toThrow(/declares a 'key' that is not a function/);
    expect(runs).toBe(0);
    metadataStore.clear();
  });
});
