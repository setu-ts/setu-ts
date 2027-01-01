/**
 * `@Retryable` against a real kernel app: the decorated method and a
 * hand-written `resilience.wrap` call with the same partial retry go through
 * ONE merge (over a non-default `defaultRetry`) and make the same number of
 * calls with the same outcome; a missing `ResiliencePlugin` refuses at start
 * with the named error; a 404 the default predicate refuses is called exactly
 * once; a bare `@Retryable()` passes `retry: true` while an argument passes
 * the policy object; and a recorded policy the provider would refuse — an
 * out-of-range field, or a bare call with no `defaultRetry` — refuses start.
 *
 * @module
 */
/* eslint-disable require-await -- test fixtures use sync bodies matching async method signatures */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES, withHttpStatusHint } from '@setu-ts/common';
import type { IPlugin, IPluginContext, IResilienceService, ResilientCall } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { ResiliencePlugin } from '@setu-ts/resilience-plugin';
import { RuntimePlugin } from '@setu-ts/runtime';

import { DecoratorPlugin, Injectable, Retryable } from '../../src/index.ts';
import { metadataStore } from '../../src/metadata/metadata-store.ts';

/**
 * A recording `IResilienceService`: every `wrap` records the `retry` value it
 * received and returns a callable that runs the protected call exactly once.
 * `policy` — required by the interface — answers with the same run-exactly-
 * once shape, without recording: `@Retryable` only ever calls `wrap`.
 */
function recorderService(seen: unknown[]): IResilienceService {
  return {
    wrap(fn, options) {
      seen.push(options?.retry);
      return (signal?: AbortSignal) => fn(signal ?? new AbortController().signal);
    },
    policy: () => ({
      execute: <T>(fn: ResilientCall<T>, signal?: AbortSignal): Promise<T> =>
        fn(signal ?? new AbortController().signal),
    }),
  };
}

/** Registers the recording service under `CAPABILITIES.RESILIENCE`. */
function recorderPlugin(name: string, seen: unknown[]): IPlugin {
  return {
    name,
    version: '0.0.0',
    provides: [CAPABILITIES.RESILIENCE],
    register(ctx: IPluginContext): void {
      ctx.services.register(CAPABILITIES.RESILIENCE, recorderService(seen));
    },
  };
}

describe('@Retryable on a real kernel app', () => {
  it('decorated and hand-wrapped calls share one merged policy', async () => {
    metadataStore.clear();

    @Injectable({ token: 'flaky' })
    class Flaky {
      runCalls = 0;
      doomedCalls = 0;
      overrideCalls = 0;

      @Retryable({ delayMs: 0 })
      async run(): Promise<string> {
        this.runCalls++;
        if (this.runCalls < 3) throw new Error('transient');
        return 'ok';
      }

      @Retryable({ delayMs: 0 })
      async doomed(): Promise<never> {
        this.doomedCalls++;
        throw new Error('doomed');
      }

      @Retryable({ limit: 2, delayMs: 0, retryOn: () => false })
      async override(): Promise<never> {
        this.overrideCalls++;
        throw new Error('refused by the partial predicate');
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        // A NON-default defaultRetry: every partial below merges over it.
        ResiliencePlugin({ defaultRetry: { limit: 4, delayMs: 100, backoff: 'fixed' } }),
        DecoratorPlugin({ services: [Flaky] }),
      ],
    });
    await app.start();
    try {
      const resilience = app.services.get(CAPABILITIES.RESILIENCE);
      const flaky = app.services.get<Flaky>('flaky');

      // The decorated entry point: { delayMs: 0 } merges over the default, so
      // limit comes from the default and the call succeeds on attempt 3.
      await expect(flaky.run()).resolves.toBe('ok');
      expect(flaky.runCalls).toBe(3);

      // The hand-wrapped entry point with the SAME partial: same merge, same
      // number of calls, same result.
      let handCalls = 0;
      await expect(
        resilience.wrap(
          () => {
            handCalls++;
            return handCalls < 3 ? Promise.reject(new Error('transient')) : Promise.resolve('ok');
          },
          { retry: { delayMs: 0 } },
        )(),
      ).resolves.toBe('ok');
      expect(handCalls).toBe(flaky.runCalls);

      // The merged limit comes from the default (the partial carries none): a
      // method that never succeeds exhausts `limit` attempts through BOTH
      // entry points and rejects with its own error.
      await expect(flaky.doomed()).rejects.toThrow('doomed');
      expect(flaky.doomedCalls).toBe(4);
      let handDoomed = 0;
      await expect(
        resilience.wrap(
          () => {
            handDoomed++;
            return Promise.reject(new Error('doomed'));
          },
          { retry: { delayMs: 0 } },
        )(),
      ).rejects.toThrow('doomed');
      expect(handDoomed).toBe(flaky.doomedCalls);

      // A partial field overrides the default: limit 2 and a refusing
      // predicate end the sequence after ONE attempt through BOTH entry
      // points.
      await expect(flaky.override()).rejects.toThrow('refused by the partial predicate');
      expect(flaky.overrideCalls).toBe(1);
      let handOverride = 0;
      await expect(
        resilience.wrap(
          () => {
            handOverride++;
            return Promise.reject(new Error('refused by the partial predicate'));
          },
          { retry: { limit: 2, delayMs: 0, retryOn: () => false } },
        )(),
      ).rejects.toThrow('refused by the partial predicate');
      expect(handOverride).toBe(flaky.overrideCalls);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('refuses at start when no ResiliencePlugin is registered', async () => {
    metadataStore.clear();

    @Injectable({ token: 'orphan' })
    class Orphan {
      @Retryable()
      async run(): Promise<string> {
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), DecoratorPlugin({ services: [Orphan] })],
    });
    try {
      await expect(app.start()).rejects.toMatchObject({
        name: 'DecoratorCapabilityError',
        message: expect.stringMatching(/Orphan\.run.*'resilience'.*ResiliencePlugin/),
      });
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('does not retry a 404 the default predicate refuses', async () => {
    metadataStore.clear();

    @Injectable({ token: 'not-found' })
    class NotFoundService {
      calls = 0;

      @Retryable({ delayMs: 0 })
      async run(): Promise<never> {
        this.calls++;
        throw withHttpStatusHint(new Error('missing'), {
          status: 404,
          title: 'Not Found',
          detail: 'Missing.',
        });
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ResiliencePlugin({ defaultRetry: { limit: 4, delayMs: 100, backoff: 'fixed' } }),
        DecoratorPlugin({ services: [NotFoundService] }),
      ],
    });
    await app.start();
    try {
      const service = app.services.get<NotFoundService>('not-found');
      await expect(service.run()).rejects.toThrow('missing');
      expect(service.calls).toBe(1);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('passes retry: true for a bare @Retryable() — validated at start, passed at call time', async () => {
    metadataStore.clear();
    const seen: unknown[] = [];

    @Injectable({ token: 'bare-retry' })
    class Bare {
      @Retryable()
      async run(): Promise<string> {
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DecoratorPlugin({ services: [Bare] }),
        recorderPlugin('bare-recorder', seen),
      ],
    });
    await app.start();
    try {
      const bare = app.services.get<{ run(): Promise<string> }>('bare-retry');
      await expect(bare.run()).resolves.toBe('ok');
      // The start-time probe and the call each passed `retry: true` — a bare
      // decorator never passes an empty object, so a provider written to the
      // older `boolean | RetryPolicy` contract still sees a valid value.
      expect(seen).toEqual([true, true]);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('passes the policy object for @Retryable(policy) — validated at start, passed at call time', async () => {
    metadataStore.clear();
    const seen: unknown[] = [];

    @Injectable({ token: 'policy-retry' })
    class WithPolicy {
      @Retryable({ limit: 2, delayMs: 0 })
      async run(): Promise<string> {
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        DecoratorPlugin({ services: [WithPolicy] }),
        recorderPlugin('policy-recorder', seen),
      ],
    });
    await app.start();
    try {
      const svc = app.services.get<{ run(): Promise<string> }>('policy-retry');
      await expect(svc.run()).resolves.toBe('ok');
      expect(seen).toEqual([
        { limit: 2, delayMs: 0 },
        { limit: 2, delayMs: 0 },
      ]);
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('refuses at start a @Retryable policy the provider would refuse', async () => {
    metadataStore.clear();

    @Injectable({ token: 'bad-policy' })
    class BadPolicy {
      @Retryable({ maxDelayMs: -1 })
      async run(): Promise<string> {
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ResiliencePlugin({ defaultRetry: { limit: 3, delayMs: 100, backoff: 'fixed' } }),
        DecoratorPlugin({ services: [BadPolicy] }),
      ],
    });
    try {
      // The merged policy { limit: 3, delayMs: 100, backoff: 'fixed', maxDelayMs:
      // -1 } fails the provider's own validation — refused at START, naming
      // the class and method, instead of on the first call.
      await expect(app.start()).rejects.toMatchObject({
        message: expect.stringMatching(/BadPolicy\.run.*@Retryable.*maxDelayMs/),
      });
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });

  it('refuses at start a bare @Retryable() with no defaultRetry configured', async () => {
    metadataStore.clear();

    @Injectable({ token: 'bare-orphan' })
    class BareOrphan {
      @Retryable()
      async run(): Promise<string> {
        return 'ok';
      }
    }

    const app = createApplication({
      plugins: [RuntimePlugin(), ResiliencePlugin(), DecoratorPlugin({ services: [BareOrphan] })],
    });
    try {
      // A bare decorator passes `retry: true`, and `true` with no
      // `defaultRetry` configured is exactly what the provider refuses.
      await expect(app.start()).rejects.toMatchObject({
        message: expect.stringMatching(/BareOrphan\.run.*@Retryable.*defaultRetry/),
      });
    } finally {
      await app.stop();
      metadataStore.clear();
    }
  });
});
