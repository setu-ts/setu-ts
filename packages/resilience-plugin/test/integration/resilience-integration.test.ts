/**
 * Integration test: ResiliencePlugin wired into a real kernel app over the real
 * RuntimePlugin, driven through `app.inject` so the resolved IResilienceService
 * runs against the real runtime clock and timers (the REAL path, not the fake).
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type { IResilienceService } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { BulkheadFullError, CircuitOpenError, ResiliencePlugin } from '../../src/index.ts';

describe('ResiliencePlugin integration', () => {
  it('resolves the service and hardens a flaky call end-to-end', async () => {
    // A dependency that fails its first two calls, then recovers.
    let attempts = 0;
    // A dependency that always fails (drives the breaker open).
    let failCalls = 0;

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ResiliencePlugin({
          defaultRetry: { limit: 3, delayMs: 5, backoff: 'exponential' },
        }),
      ],
    });

    let retryGuarded: () => Promise<string> = () => Promise.resolve('');
    let breakerGuarded: () => Promise<string> = () => Promise.resolve('');

    app.register({
      name: 'consumer',
      version: '1.0.0',
      dependencies: ['resilience'],
      register(ctx) {
        const resilience = ctx.services.get<IResilienceService>(CAPABILITIES.RESILIENCE);

        retryGuarded = resilience.wrap(
          () => {
            attempts++;
            if (attempts < 3) return Promise.reject(new Error('transient'));
            return Promise.resolve('recovered');
          },
          { retry: true, timeoutMs: 1000 },
        );

        breakerGuarded = resilience.wrap(
          () => {
            failCalls++;
            return Promise.reject(new Error('down'));
          },
          { circuitBreaker: { threshold: 2, windowMs: 60_000, resetTimeoutMs: 60_000 } },
        );
      },
    });

    app.router.get('/retry', async (ctx) => {
      const value = await retryGuarded();
      return ctx.response.json({ value });
    });

    app.router.get('/breaker', async (ctx) => {
      try {
        await breakerGuarded();
        return ctx.response.json({ error: 'none' });
      } catch (error) {
        return ctx.response.json({ error: (error as Error).name });
      }
    });

    await app.start();
    try {
      // Retry recovers the transient failure end-to-end.
      const retryResponse = await app.inject({
        method: 'GET',
        url: 'http://localhost/retry',
        headers: new Headers(),
      });
      expect(retryResponse.statusCode).toBe(200);
      expect(retryResponse.json<{ value: string }>().value).toBe('recovered');
      expect(attempts).toBe(3);

      // Two failing calls trip the breaker; the third fails fast (fn untouched).
      const first = await app.inject({
        method: 'GET',
        url: 'http://localhost/breaker',
        headers: new Headers(),
      });
      const second = await app.inject({
        method: 'GET',
        url: 'http://localhost/breaker',
        headers: new Headers(),
      });
      const third = await app.inject({
        method: 'GET',
        url: 'http://localhost/breaker',
        headers: new Headers(),
      });
      expect(first.json<{ error: string }>().error).toBe('Error');
      expect(second.json<{ error: string }>().error).toBe('Error');
      expect(third.json<{ error: string }>().error).toBe('CircuitOpenError');
      // The breaker short-circuited the third call — fn ran only twice.
      expect(failCalls).toBe(2);
    } finally {
      await app.stop();
    }
  });
});

/**
 * Starts a real kernel app with the resilience plugin over the real
 * RuntimePlugin and hands `run` the registered service — the same object a
 * consumer plugin resolves under `CAPABILITIES.RESILIENCE`.
 */
async function withResilienceService<T>(
  run: (service: IResilienceService) => Promise<T>,
): Promise<T> {
  const app = createApplication({
    plugins: [RuntimePlugin(), ResiliencePlugin()],
  });

  await app.start();
  try {
    return await run(app.services.get(CAPABILITIES.RESILIENCE));
  } finally {
    await app.stop();
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('ResiliencePlugin policy integration', () => {
  // §3.3: one policy holds one breaker and one bulkhead; every execute of it
  // shares them, and calls carry their own arguments in their closures.
  const BREAKER_OPTIONS = {
    circuitBreaker: { threshold: 5, windowMs: 10_000, resetTimeoutMs: 60_000 },
  } as const;

  it('shares one breaker across policy calls carrying different per-request arguments', async () => {
    await withResilienceService(async (service) => {
      const policy = service.policy(BREAKER_OPTIONS);

      // One always-failing fake dependency that RECORDS the argument object it
      // received — the evidence that each call's own arguments travelled with
      // it through the shared chain.
      const recordedArgs: Array<{ items: number[] }> = [];
      let quoteCalls = 0;
      const quote = (
        args: { items: number[] },
        _options: { signal: AbortSignal },
      ): Promise<string> => {
        quoteCalls++;
        recordedArgs.push(args);
        return Promise.reject(new Error('billing is down'));
      };

      // Five calls whose closures carry five DIFFERENT argument objects.
      const argsList = Array.from({ length: 5 }, (_unused, index) => ({ items: [index] }));
      const outcomes: unknown[] = [];
      for (const args of argsList) {
        outcomes.push(
          await policy
            .execute((signal) => quote(args, { signal }))
            .catch((error: unknown) => error),
        );
      }

      // Every one of the five ran and failed with the dependency's own error...
      expect(quoteCalls).toBe(5);
      for (const outcome of outcomes) {
        if (!(outcome instanceof Error)) {
          throw new Error('expected the dependency error');
        }
        expect(outcome.message).toBe('billing is down');
        expect(outcome).not.toBeInstanceOf(CircuitOpenError);
      }

      // ...and the recorded args ARE the five distinct objects, per call.
      expect(recordedArgs).toHaveLength(5);
      for (let i = 0; i < 5; i++) {
        expect(recordedArgs[i]).toBe(argsList[i]);
      }

      // The sixth call fails fast: the breaker is open and quote is NOT
      // called a sixth time.
      const sixth = await policy
        .execute((signal) => quote({ items: [5] }, { signal }))
        .catch((error: unknown) => error);
      expect(sixth).toBeInstanceOf(CircuitOpenError);
      expect(quoteCalls).toBe(5);
    });
  });

  it('keeps a second policy() with the same options closed after the first opened', async () => {
    await withResilienceService(async (service) => {
      const first = service.policy(BREAKER_OPTIONS);
      const second = service.policy(BREAKER_OPTIONS);
      const quote = (): Promise<string> => Promise.reject(new Error('billing is down'));

      // Drive the FIRST policy's breaker to open.
      for (let i = 0; i < 5; i++) {
        await first.execute(quote).catch((error: unknown) => error);
      }
      const open = await first.execute(quote).catch((error: unknown) => error);
      expect(open).toBeInstanceOf(CircuitOpenError);

      // The SECOND policy() call built its own chain: its call still reaches
      // the dependency — the open breaker above is not shared.
      const reached = await second.execute(quote).catch((error: unknown) => error);
      if (!(reached instanceof Error)) {
        throw new Error('expected the dependency error');
      }
      expect(reached).not.toBeInstanceOf(CircuitOpenError);
      expect(reached.message).toBe('billing is down');
    });
  });

  it('shares one bulkhead across policy calls', async () => {
    await withResilienceService(async (service) => {
      const policy = service.policy({ bulkhead: { maxConcurrent: 1, maxQueue: 0 } });

      const gate = deferred<string>();
      // The first call occupies the only slot and waits on the deferred.
      const first = policy.execute(() => gate.promise);
      // The second is shed while the first is in flight: the queue is full.
      const shed = await policy
        .execute(() => Promise.resolve('shed'))
        .catch((error: unknown) => error);
      expect(shed).toBeInstanceOf(BulkheadFullError);

      // Resolving the first releases the slot, and it resolves with its value.
      gate.resolve('done');
      expect(await first).toBe('done');
    });
  });

  it('runs calls of different result types through one policy', async () => {
    await withResilienceService(async (service) => {
      const policy = service.policy(BREAKER_OPTIONS);
      // Each execute's result type is its own: a number, then a string — the
      // breaker counts outcomes and stores no result, so the two settle
      // against one shared chain.
      const numberResult: number = await policy.execute(() => Promise.resolve(1));
      const stringResult: string = await policy.execute(() => Promise.resolve('a'));
      expect(numberResult).toBe(1);
      expect(stringResult).toBe('a');
    });
  });
});
