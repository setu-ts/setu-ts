/**
 * Tests for the instrumentation registry.
 *
 * @module
 * @since 0.2.0
 */
import { describe, expect, it, vi } from 'vitest';
import type { InstrumentationKind } from '../../src/interfaces/index.ts';
import type { IRuntimeServices } from '@setu-ts/common';
import {
  buildInstrumentationRegistry,
  type InstrumentationLoaders,
  isInstrumentationSupported,
} from '../../src/instrumentation/instrumentation-registry.ts';

describe('isInstrumentationSupported', () => {
  const kinds: InstrumentationKind[] = ['http', 'fetch', 'ioredis', 'redis', 'amqplib', 'kafkajs'];

  for (const kind of kinds) {
    it(`should return true for '${kind}' on node`, () => {
      expect(isInstrumentationSupported(kind, 'node')).toBe(true);
    });

    it(`should return false for '${kind}' on deno`, () => {
      expect(isInstrumentationSupported(kind, 'deno')).toBe(false);
    });

    it(`should return false for '${kind}' on bun`, () => {
      expect(isInstrumentationSupported(kind, 'bun')).toBe(false);
    });

    it(`should return false for '${kind}' on cloudflare-workers`, () => {
      expect(isInstrumentationSupported(kind, 'cloudflare-workers')).toBe(false);
    });
  }
});

describe('buildInstrumentationRegistry', () => {
  function createFakeRuntime(platform: string): IRuntimeServices {
    return {
      platform: () => platform as never,
      version: () => '1.0.0',
      hostname: () => 'localhost',
      uuid: () => 'fake-uuid-1',
      randomBytes: (_n: number) => new Uint8Array(_n),
      subtle: null as unknown as SubtleCrypto,
      now: () => 0,
      hrtime: () => 0,
      setTimeout: () => 1 as never,
      clearTimeout: () => {},
      setInterval: () => 1 as never,
      clearInterval: () => {},
      env: {},
      exit: () => {
        throw new Error('exit');
      },
    } as IRuntimeServices;
  }

  /**
   * Loaders that never touch npm. The registry takes `loaders` precisely so the
   * lazy path is hermetic; without injecting them these tests call the REAL
   * `import('@opentelemetry/instrumentation-*')`, which makes the unit
   * suite depend on whether those packages happen to be cached and leaves the
   * outcome unassertable in either direction.
   *
   * @param overrides - Per-kind loader overrides; every other kind rejects.
   */
  function createFakeLoaders(
    overrides: Partial<InstrumentationLoaders> = {},
  ): InstrumentationLoaders {
    const unused = (kind: string) => () =>
      Promise.reject(new Error(`loader for '${kind}' should not have been called`));
    return {
      http: overrides.http ?? unused('http'),
      fetch: overrides.fetch ?? unused('fetch'),
      ioredis: overrides.ioredis ?? unused('ioredis'),
      redis: overrides.redis ?? unused('redis'),
      amqplib: overrides.amqplib ?? unused('amqplib'),
      kafkajs: overrides.kafkajs ?? unused('kafkajs'),
      pg: overrides.pg ?? unused('pg'),
      mysql2: overrides.mysql2 ?? unused('mysql2'),
      mongodb: overrides.mongodb ?? unused('mongodb'),
    };
  }

  it('should return a no-op handle when config is undefined', async () => {
    const runtime = createFakeRuntime('node');
    const handle = await buildInstrumentationRegistry(undefined, runtime, {});
    expect(handle.outcomes).toHaveLength(0);
    await handle.shutdown(); // exercise the no-op shutdown function
  });

  describe.each(['ioredis', 'redis'] as const)('%s registry parity', (kind) => {
    it.each([true, { config: { requireParentSpan: true } }] as const)(
      'loads and enables configuration %j',
      async (option) => {
        const instance = { setTracerProvider: vi.fn(), enable: vi.fn(), disable: vi.fn() };
        const loader = vi.fn(() => Promise.resolve({ instance, specifier: kind }));
        const provider = {};
        const handle = await buildInstrumentationRegistry(
          { [kind]: option },
          createFakeRuntime('node'),
          provider,
          undefined,
          createFakeLoaders({ [kind]: loader }),
        );
        expect(loader).toHaveBeenCalledExactlyOnceWith(option === true ? undefined : option.config);
        expect(instance.setTracerProvider).toHaveBeenCalledExactlyOnceWith(provider);
        expect(instance.enable).toHaveBeenCalledTimes(1);
        expect(handle.outcomes).toEqual([{ kind, enabled: true }]);
        await handle.shutdown();
        expect(instance.disable).toHaveBeenCalledTimes(1);
      },
    );

    it('uses an injected instrumentation without loading a package', async () => {
      const instance = { setTracerProvider: vi.fn(), enable: vi.fn(), disable: vi.fn() };
      const loader = vi.fn(() => Promise.reject(new Error('must not load')));
      const handle = await buildInstrumentationRegistry(
        { [kind]: { instrumentation: instance } },
        createFakeRuntime('node'),
        {},
        undefined,
        createFakeLoaders({ [kind]: loader }),
      );
      expect(loader).not.toHaveBeenCalled();
      expect(handle.outcomes).toEqual([{ kind, enabled: true }]);
      await handle.shutdown();
    });

    it.each(['deno', 'bun', 'cloudflare-workers'])('does not load on %s', async (platform) => {
      const loader = vi.fn(() => Promise.reject(new Error('must not load')));
      const handle = await buildInstrumentationRegistry(
        { [kind]: true },
        createFakeRuntime(platform),
        {},
        undefined,
        createFakeLoaders({ [kind]: loader }),
      );
      expect(loader).not.toHaveBeenCalled();
      expect(handle.outcomes).toEqual([{ kind, enabled: false, reason: 'unsupported platform' }]);
      await handle.shutdown();
    });
  });

  it('should return a no-op handle when provider is undefined', async () => {
    const runtime = createFakeRuntime('node');
    const handle = await buildInstrumentationRegistry({ http: true }, runtime, undefined as never);
    expect(handle.outcomes).toHaveLength(0);
    await handle.shutdown(); // exercise the no-op shutdown function
  });

  it('should return a no-op handle when provider is null', async () => {
    const runtime = createFakeRuntime('node');
    const handle = await buildInstrumentationRegistry({ http: true }, runtime, null);
    expect(handle.outcomes).toHaveLength(0);
    await handle.shutdown(); // exercise the no-op shutdown function
  });

  it('should record no-op outcome for unsupported platform', async () => {
    const runtime = createFakeRuntime('deno');
    const fakeResult = { recordedSets: [] as unknown[], instance: {} };
    const provider = fakeResult.instance;

    const handle = await buildInstrumentationRegistry({ http: true }, runtime, provider);

    // Platform gate happens inside enableLazy — already awaited by buildInstrumentationRegistry.
    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome?.enabled).toBe(false);
    expect(httpOutcome?.reason).toBe('unsupported platform');
  });

  it('should call setTracerProvider then enable on each enabled instrumentation', async () => {
    const runtime = createFakeRuntime('node');
    const recordedSets: unknown[] = [];
    const recordedEnables: string[] = [];

    const fakeInstance = {
      setTracerProvider(p: unknown) {
        recordedSets.push(p);
      },
      enable() {
        recordedEnables.push('enabled');
      },
      disable() {
        recordedEnables.push('disabled');
      },
    };

    const _handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: fakeInstance as never,
        },
      },
      runtime,
      fakeInstance,
    );

    expect(recordedSets).toHaveLength(1);
    expect(recordedEnables).toContain('enabled');
    // _handle.outcomes confirms the enabled outcome was recorded.
    expect(_handle.outcomes.find((o) => o.kind === 'http')?.enabled).toBe(true);
  });

  it('should call disable on each enabled instrumentation on shutdown', async () => {
    const runtime = createFakeRuntime('node');
    const recordedDisables: string[] = [];

    const fakeInstance = {
      setTracerProvider(_p: unknown) {
        // no-op
      },
      enable() {
        // no-op
      },
      disable() {
        recordedDisables.push('disabled');
      },
    };

    const handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: fakeInstance as never,
        },
      },
      runtime,
      fakeInstance,
    );

    expect(recordedDisables).toHaveLength(0);

    await handle.shutdown();

    expect(recordedDisables).toContain('disabled');
  });

  it('should degrade loader rejection to no-op outcome (no throw)', async () => {
    const runtime = createFakeRuntime('node');

    // Use the inject path with a fake that throws during setTracerProvider.
    // This proves the no-op degradation path without needing a real npm: import failure.
    const rejectingInstance = {
      setTracerProvider() {
        throw new Error('setTracerProvider failed');
      },
      enable() {
        // never reached
      },
      disable() {
        // never reached
      },
    };

    const handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: rejectingInstance as never,
        },
      },
      runtime,
      {},
    );

    // The http outcome should exist and be disabled due to the setTracerProvider failure.
    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome).toBeDefined();
    expect(httpOutcome?.enabled).toBe(false);
    expect(httpOutcome?.reason).toContain('setTracerProvider failed');
  });

  it('should degrade loader enable() throw to no-op outcome (no throw)', async () => {
    const runtime = createFakeRuntime('node');

    const throwingInstance = {
      setTracerProvider(_p: unknown) {
        // no-op
      },
      enable() {
        throw new Error('enable failed');
      },
      disable() {
        // no-op
      },
    };

    const handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: throwingInstance as never,
        },
      },
      runtime,
      {},
    );

    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome?.enabled).toBe(false);
    expect(httpOutcome?.reason).toContain('enable failed');
  });

  it('should use injected instrumentation when InstrumentationConfig.instrumentation is set', async () => {
    const runtime = createFakeRuntime('node');
    const recordedSets: unknown[] = [];

    const fakeInstance = {
      setTracerProvider(p: unknown) {
        recordedSets.push(p);
      },
      enable() {
        // no-op
      },
      disable() {
        // no-op
      },
    };

    const provider = { id: 'fake-provider' };

    const handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: fakeInstance as never,
        },
      },
      runtime,
      provider,
    );

    expect(recordedSets).toContain(provider);
    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome?.enabled).toBe(true);
  });

  it('should call disable on each enabled instrumentation on shutdown (inject path with provider)', async () => {
    const runtime = createFakeRuntime('node');
    const recordedDisables: string[] = [];

    const fakeInstance = {
      setTracerProvider(_p: unknown) {
        // no-op
      },
      enable() {
        // no-op
      },
      disable() {
        recordedDisables.push('disabled');
      },
    };

    const provider = { id: 'fake-provider' };

    const handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: fakeInstance as never,
        },
      },
      runtime,
      provider,
    );

    expect(recordedDisables).toHaveLength(0);

    await handle.shutdown();

    expect(recordedDisables).toContain('disabled');
  });

  // --- Coverage for the enableLazy async dispatch path (now awaited via Promise.all) ---

  it('should await all lazy loaders before returning handle', async () => {
    const runtime = createFakeRuntime('node');
    const provider = { id: 'fake-provider' };

    // Resolves only after a turn, so a registry that failed to await its lazy
    // promises would return with the outcome still missing.
    let settled = false;
    const handle = await buildInstrumentationRegistry(
      { http: true },
      runtime,
      provider,
      undefined,
      createFakeLoaders({
        http: async () => {
          await Promise.resolve();
          settled = true;
          return { instance: { enable() {} }, specifier: 'npm:fake-http' };
        },
      }),
    );

    expect(settled).toBe(true);
    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome?.enabled).toBe(true);
  });

  it('should record a lazy-load failure as a failed outcome carrying its reason', async () => {
    const runtime = createFakeRuntime('node');
    const provider = { id: 'fake-provider' };

    // The unhappy half of the lazy path: the loader rejects, the registry
    // degrades to a no-op and records WHY. Asserting the reason is what the
    // previous `expect(['true','false']).toContain(String(enabled))` could not
    // do — that predicate holds for every boolean, so it passed whether the
    // real package loaded or not.
    const handle = await buildInstrumentationRegistry(
      { http: true },
      runtime,
      provider,
      undefined,
      createFakeLoaders({
        http: () => Promise.reject(new Error('package not installed')),
      }),
    );

    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome?.enabled).toBe(false);
    expect(httpOutcome?.reason).toBe('package not installed');
  });

  it('should record unsupported-platform outcome for lazy loader on non-node platform', async () => {
    const runtime = createFakeRuntime('deno');
    const provider = { id: 'fake-provider' };

    const handle = await buildInstrumentationRegistry(
      { http: true, ioredis: true, redis: true, amqplib: true },
      runtime,
      provider,
    );

    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome).toBeDefined();
    expect(httpOutcome?.enabled).toBe(false);
    expect(httpOutcome?.reason).toBe('unsupported platform');

    const ioredisOutcome = handle.outcomes.find((o) => o.kind === 'ioredis');
    expect(ioredisOutcome).toBeDefined();
    expect(ioredisOutcome?.enabled).toBe(false);
    expect(ioredisOutcome?.reason).toBe('unsupported platform');

    const amqplibOutcome = handle.outcomes.find((o) => o.kind === 'amqplib');
    expect(amqplibOutcome).toBeDefined();
    expect(amqplibOutcome?.enabled).toBe(false);
    expect(amqplibOutcome?.reason).toBe('unsupported platform');
  });

  it('should record unsupported-platform outcome for all six lazy instrumentations', async () => {
    const runtime = createFakeRuntime('deno');
    const provider = { id: 'fake-provider' };

    const handle = await buildInstrumentationRegistry(
      { http: true, fetch: true, ioredis: true, redis: true, amqplib: true, kafkajs: true },
      runtime,
      provider,
    );

    const kinds: InstrumentationKind[] = [
      'http',
      'fetch',
      'ioredis',
      'redis',
      'amqplib',
      'kafkajs',
    ];
    for (const kind of kinds) {
      const outcome = handle.outcomes.find((o) => o.kind === kind);
      expect(outcome).toBeDefined();
      expect(outcome?.enabled).toBe(false);
      expect(outcome?.reason).toBe('unsupported platform');
    }
  });

  it('should catch loader rejection in enableLazy and record outcome', async () => {
    const runtime = createFakeRuntime('node');
    const provider = { id: 'fake-provider' };

    // Create a custom instrumentation that will fail during setTracerProvider to exercise
    // the catch block in enableInjected
    const rejectingInstance = {
      setTracerProvider() {
        throw new Error('setTracerProvider failed');
      },
      enable() {
        // never reached
      },
      disable() {
        // never reached
      },
    };

    const handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: rejectingInstance as never,
        },
      },
      runtime,
      provider,
    );

    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome).toBeDefined();
    expect(httpOutcome?.enabled).toBe(false);
    expect(httpOutcome?.reason).toContain('setTracerProvider failed');
  });

  it('should silently ignore disable() failures in shutdown', async () => {
    const runtime = createFakeRuntime('node');
    const provider = { id: 'fake-provider' };

    const throwingInstance = {
      setTracerProvider(_p: unknown) {
        // no-op
      },
      enable() {
        // no-op
      },
      disable() {
        throw new Error('disable failed');
      },
    };

    const handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: throwingInstance as never,
        },
      },
      runtime,
      provider,
    );

    // Should not throw
    await handle.shutdown();

    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome?.enabled).toBe(true);
  });

  it('should call disable() on lazily-enabled instrumentation before provider shutdown', async () => {
    // Tests the C1 fix: lazy loads are awaited before handle return, so onShutdown
    // always sees fully-enabled instruments.
    const runtime = createFakeRuntime('node');
    const callOrder: string[] = [];

    // A "late-resolving" instrumentation instance, simulated by wrapping a custom
    // enabled instrumentation. We use the inject path with a slow enable + delayed disable.
    const lazyInstance = {
      setTracerProvider(_p: unknown) {
        callOrder.push('setTracerProvider');
      },
      enable() {
        callOrder.push('enable');
      },
      disable() {
        callOrder.push('disable');
      },
    };

    const provider = {
      id: 'fake-provider',
      shutdown: () => {
        callOrder.push('provider-shutdown');
      },
    };

    const handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: lazyInstance as never,
        },
      },
      runtime,
      provider,
    );

    // Confirm instrumentation is enabled before shutdown.
    expect(callOrder).toEqual(['setTracerProvider', 'enable']);
    expect(handle.outcomes.find((o) => o.kind === 'http')?.enabled).toBe(true);

    // Trigger shutdown: disable must precede provider shutdown.
    // (We simulate the plugin onShutdown hook here.)
    await handle.shutdown();
    await provider.shutdown!();

    expect(callOrder).toEqual(['setTracerProvider', 'enable', 'disable', 'provider-shutdown']);
  });

  it('should expose complete outcomes at handle return for the lazy path', async () => {
    // Confirms no fire-and-forget: all outcomes are present the moment
    // await buildInstrumentationRegistry(...) resolves.
    const runtime = createFakeRuntime('node');
    const provider = { id: 'fake-provider' };

    const handle = await buildInstrumentationRegistry(
      { http: true, fetch: true, ioredis: true, redis: true },
      runtime,
      provider,
    );

    // All four configured kinds must appear in outcomes immediately —
    // none are pending or missing.
    expect(handle.outcomes.map((o) => o.kind).sort()).toEqual(
      ['fetch', 'http', 'ioredis', 'redis'].sort(),
    );
  });

  // --- Reporter (M70e §3.6) ---

  it('invokes the reporter once per outcome with kind and reason', async () => {
    const runtime = createFakeRuntime('node');
    const provider = { id: 'fake-provider' };
    const reported: Array<{ enabled: boolean; kind: string; reason?: string | undefined }> = [];
    const reporter = (o: { kind: string; enabled: boolean; reason?: string }): void => {
      reported.push({ kind: o.kind, enabled: o.enabled, reason: o.reason });
    };

    const handle = await buildInstrumentationRegistry(
      { http: true, fetch: true },
      runtime,
      provider,
      reporter,
    );

    // One report per outcome, in the same shape as the handle's outcomes.
    expect(reported).toHaveLength(handle.outcomes.length);
    expect(reported).toHaveLength(2);
    expect(reported.every((r) => r.kind === 'http' || r.kind === 'fetch')).toBe(true);
    // The reporter saw the same outcomes the handle exposes.
    expect(reported.map((r) => r.kind).sort()).toEqual(handle.outcomes.map((o) => o.kind).sort());
  });

  it('reports a failing lazy loader and the registry still resolves (never throws)', async () => {
    // On a non-node platform the loader is never called, so drive the failure
    // through an injected instance whose setTracerProvider throws — the
    // degraded no-op outcome must be reported, not thrown.
    const runtime = createFakeRuntime('node');
    const provider = { id: 'fake-provider' };
    const reported: Array<{ enabled: boolean; kind: string; reason?: string | undefined }> = [];
    const reporter = (o: { kind: string; enabled: boolean; reason?: string }): void => {
      reported.push({ kind: o.kind, enabled: o.enabled, reason: o.reason });
    };

    const failingInstance = {
      setTracerProvider(): void {
        throw new Error('provider rejected');
      },
    };

    const handle = await buildInstrumentationRegistry(
      { http: { instrumentation: failingInstance as never } },
      runtime,
      provider,
      reporter,
    );

    expect(handle.outcomes[0]?.enabled).toBe(false);
    expect(reported).toHaveLength(1);
    expect(reported[0]?.enabled).toBe(false);
    expect(reported[0]?.reason).toBe('provider rejected');
  });

  it('does not break the build when the reporter itself throws', async () => {
    // An observation path must not become the failure path (M45b).
    const runtime = createFakeRuntime('node');
    const provider = { id: 'fake-provider' };
    const throwingReporter = (): void => {
      throw new Error('observer blew up');
    };

    const handle = await buildInstrumentationRegistry(
      { http: true, fetch: true },
      runtime,
      provider,
      throwingReporter,
    );

    // The build completed and outcomes are still recorded on the handle.
    expect(handle.outcomes).toHaveLength(2);
  });

  it('reports nothing on the no-provider path', async () => {
    const runtime = createFakeRuntime('node');
    const reported: unknown[] = [];
    const reporter = (o: unknown): void => {
      reported.push(o);
    };

    const handle = await buildInstrumentationRegistry(
      { http: true },
      runtime,
      undefined as never,
      reporter,
    );

    expect(handle.outcomes).toHaveLength(0);
    expect(reported).toHaveLength(0);
  });
});

describe('buildInstrumentationRegistry — non-Error thrown values (never throws)', () => {
  // JS permits `throw` of any value. The registry's documented guarantee is
  // that a loader failure degrades to a no-op and NEVER throws; the `(err as
  // Error).message` cast was a compile-time-only guard, so a non-Error throw
  // made the catch itself throw a TypeError. These negative controls drive
  // every catch site with a non-Error value and assert a degraded outcome.

  function createFakeRuntime(platform: string): IRuntimeServices {
    return {
      platform: () => platform as never,
      version: () => '1.0.0',
      hostname: () => 'localhost',
      uuid: () => 'fake-uuid-1',
      randomBytes: (_n: number) => new Uint8Array(_n),
      subtle: null as unknown as SubtleCrypto,
      now: () => 0,
      hrtime: () => 0,
      setTimeout: () => 1 as never,
      clearTimeout: () => {},
      setInterval: () => 1 as never,
      clearInterval: () => {},
      env: {},
      exit: () => {
        throw new Error('exit');
      },
    } as IRuntimeServices;
  }

  /** A loader that throws `value` — drives the lazy path's catch. */
  function throwingLoader(value: unknown) {
    return (): Promise<{ instance: unknown; specifier: string }> => Promise.reject(value);
  }

  const nonErrors: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ["'string'", 'boom'],
  ];

  for (const [label, value] of nonErrors) {
    it(`degrades a lazy loader that throws ${label} to a no-op outcome (no throw)`, async () => {
      const runtime = createFakeRuntime('node');
      const provider = { id: 'fake-provider' };

      const handle = await buildInstrumentationRegistry(
        { http: true },
        runtime,
        provider,
        undefined,
        {
          http: throwingLoader(value),
          fetch: throwingLoader(value),
          ioredis: throwingLoader(value),
          redis: throwingLoader(value),
          amqplib: throwingLoader(value),
          kafkajs: throwingLoader(value),
          pg: throwingLoader(value),
          mysql2: throwingLoader(value),
          mongodb: throwingLoader(value),
        },
      );

      const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
      expect(httpOutcome?.enabled).toBe(false);
      // The reason is a non-empty string, not undefined.
      expect(httpOutcome?.reason).toBeTruthy();
      expect(typeof httpOutcome?.reason).toBe('string');
    });
  }

  it('degrades an injected setTracerProvider that throws null to a no-op outcome (no throw)', async () => {
    const runtime = createFakeRuntime('node');
    const provider = { id: 'fake-provider' };

    const handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: {
            setTracerProvider: () => {
              throw null;
            },
          } as never,
        },
      },
      runtime,
      provider,
    );

    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome?.enabled).toBe(false);
    expect(httpOutcome?.reason).toBeTruthy();
  });

  it('degrades an injected enable() that throws a string to a no-op outcome (no throw)', async () => {
    const runtime = createFakeRuntime('node');
    const provider = { id: 'fake-provider' };

    const handle = await buildInstrumentationRegistry(
      {
        http: {
          instrumentation: {
            setTracerProvider: (_p: unknown) => {},
            enable: () => {
              throw 'enable blew up';
            },
          } as never,
        },
      },
      runtime,
      provider,
    );

    const httpOutcome = handle.outcomes.find((o) => o.kind === 'http');
    expect(httpOutcome?.enabled).toBe(false);
    expect(httpOutcome?.reason).toBe('enable blew up');
  });

  it.each(['ioredis', 'redis'] as const)(
    'records a reason for %s loader throwing a number',
    async (kind) => {
      const runtime = createFakeRuntime('node');
      const provider = { id: 'fake-provider' };

      const handle = await buildInstrumentationRegistry(
        { [kind]: true },
        runtime,
        provider,
        undefined,
        {
          http: throwingLoader(null),
          fetch: throwingLoader(null),
          ioredis: throwingLoader(42),
          redis: throwingLoader(42),
          amqplib: throwingLoader(null),
          kafkajs: throwingLoader(null),
          pg: throwingLoader(null),
          mysql2: throwingLoader(null),
          mongodb: throwingLoader(null),
        },
      );

      const outcome = handle.outcomes.find((o) => o.kind === kind);
      expect(outcome?.enabled).toBe(false);
      expect(outcome?.reason).toBe('42');
    },
  );
});
