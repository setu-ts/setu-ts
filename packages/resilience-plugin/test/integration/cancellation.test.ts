/**
 * Integration test: cancellation through a real kernel app over the real
 * RuntimePlugin, so the deadline is driven by the real runtime timers rather
 * than a fake clock.
 *
 * These are the tests that fail against the pre-Milestone-47 implementation,
 * which raced the protected call against a timer and left it running.
 */
import { describe, expect, it } from 'vitest';
import { CAPABILITIES } from '@setu-ts/common';
import type {
  HardenedCall,
  IResiliencePolicy,
  IResilienceService,
  WrapOptions,
} from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { ResiliencePlugin, TimeoutError } from '../../src/index.ts';
import type { ResiliencePluginOptions } from '../../src/index.ts';

/**
 * A long-running dependency that honors an `AbortSignal`, and records whether
 * it ran to completion. The recorded flag is the evidence: before the fix it
 * flipped to `true` after the caller had already given up.
 */
function createAbortableWork(): {
  readonly call: (signal: AbortSignal) => Promise<string>;
  readonly didComplete: () => boolean;
  readonly wasAborted: () => boolean;
} {
  let completed = false;
  let aborted = false;
  return {
    call: (signal: AbortSignal): Promise<string> =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          completed = true;
          resolve('completed');
        }, 2_000);
        signal.addEventListener(
          'abort',
          () => {
            aborted = true;
            clearTimeout(timer);
            reject(signal.reason);
          },
          { once: true },
        );
      }),
    didComplete: () => completed,
    wasAborted: () => aborted,
  };
}

describe('ResiliencePlugin cancellation integration', () => {
  it('cancels the protected call when the timeout deadline elapses', async () => {
    const work = createAbortableWork();

    const app = createApplication({
      plugins: [RuntimePlugin(), ResiliencePlugin()],
    });

    let guarded: HardenedCall<string> = () => Promise.resolve('');
    app.register({
      name: 'consumer',
      version: '1.0.0',
      dependencies: ['resilience'],
      register(ctx) {
        const resilience = ctx.services.get<IResilienceService>(CAPABILITIES.RESILIENCE);
        guarded = resilience.wrap(work.call, { timeoutMs: 20 });
      },
    });

    await app.start();

    await expect(guarded()).rejects.toBeInstanceOf(TimeoutError);

    // The call observed the cancellation and tore down its own work...
    expect(work.wasAborted()).toBe(true);
    // ...and, crucially, never ran to completion in the background. Waiting
    // past the dependency's own 2s duration would be slow, so instead assert
    // the teardown that makes completion impossible.
    expect(work.didComplete()).toBe(false);

    await app.stop();
  });

  it('cancels the protected call when the caller aborts from outside', async () => {
    const work = createAbortableWork();

    const app = createApplication({
      plugins: [RuntimePlugin(), ResiliencePlugin()],
    });

    let guarded: HardenedCall<string> = () => Promise.resolve('');
    app.register({
      name: 'consumer',
      version: '1.0.0',
      dependencies: ['resilience'],
      register(ctx) {
        const resilience = ctx.services.get<IResilienceService>(CAPABILITIES.RESILIENCE);
        guarded = resilience.wrap(work.call, { timeoutMs: 10_000 });
      },
    });

    await app.start();

    const controller = new AbortController();
    const pending = guarded(controller.signal);
    controller.abort(new Error('client disconnected'));

    await expect(pending).rejects.toThrow('client disconnected');
    expect(work.wasAborted()).toBe(true);
    expect(work.didComplete()).toBe(false);

    await app.stop();
  });

  it('does not retry a call the caller cancelled', async () => {
    let attempts = 0;

    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        ResiliencePlugin({ defaultRetry: { limit: 5, delayMs: 10, backoff: 'fixed' } }),
      ],
    });

    const controller = new AbortController();
    let guarded: HardenedCall<string> = () => Promise.resolve('');
    app.register({
      name: 'consumer',
      version: '1.0.0',
      dependencies: ['resilience'],
      register(ctx) {
        const resilience = ctx.services.get<IResilienceService>(CAPABILITIES.RESILIENCE);
        guarded = resilience.wrap(
          () => {
            attempts++;
            controller.abort(new Error('gave up'));
            return Promise.reject(new Error('transient'));
          },
          { retry: true },
        );
      },
    });

    await app.start();

    await expect(guarded(controller.signal)).rejects.toThrow('gave up');
    // One attempt, not five: cancellation ends the sequence.
    expect(attempts).toBe(1);

    await app.stop();
  });
});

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

describe('policy().execute', () => {
  /**
   * Starts a real kernel app and hands `run` the policy the registered
   * service builds from `options` — the same resolution path a consumer
   * plugin takes under `CAPABILITIES.RESILIENCE`.
   */
  async function withPolicy<T>(
    pluginOptions: ResiliencePluginOptions,
    options: WrapOptions,
    run: (policy: IResiliencePolicy) => Promise<T>,
  ): Promise<T> {
    const app = createApplication({
      plugins: [RuntimePlugin(), ResiliencePlugin(pluginOptions)],
    });

    await app.start();
    try {
      return await run(app.services.get(CAPABILITIES.RESILIENCE).policy(options));
    } finally {
      await app.stop();
    }
  }

  // §3.5: `execute(fn, signal)` links the caller's signal into every layer
  // exactly as `HardenedCall` does — the file's cancellation cases, run
  // through the policy entry point.
  it('rejects a pre-aborted signal before fn runs, as a rejected promise', async () => {
    await withPolicy(
      { defaultRetry: { limit: 3, delayMs: 5, backoff: 'fixed' } },
      { timeoutMs: 10_000, retry: true, bulkhead: { maxConcurrent: 1, maxQueue: 1 } },
      async (policy) => {
        const controller = new AbortController();
        const reason = new Error('caller gave up');
        controller.abort(reason);

        let started = false;
        const fn = (): Promise<string> => {
          started = true;
          return Promise.resolve('ok');
        };

        // A REJECTED promise, never a synchronous throw: the call site gets a
        // promise to catch, and the work never starts.
        const pending = policy.execute(fn, controller.signal);
        expect(pending).toBeInstanceOf(Promise);
        await expect(pending).rejects.toBe(reason);
        expect(started).toBe(false);
      },
    );
  });

  it('aborts the protected call when the caller aborts from outside', async () => {
    const work = createAbortableWork();
    await withPolicy({}, { timeoutMs: 10_000 }, async (policy) => {
      const controller = new AbortController();
      const pending = policy.execute(work.call, controller.signal);
      controller.abort(new Error('client disconnected'));

      await expect(pending).rejects.toThrow('client disconnected');
      // The signal the protected call received was aborted...
      expect(work.wasAborted()).toBe(true);
      // ...and the work never ran to completion in the background.
      expect(work.didComplete()).toBe(false);
    });
  });

  it('does not retry a call the caller cancelled between attempts', async () => {
    let attempts = 0;
    await withPolicy(
      { defaultRetry: { limit: 5, delayMs: 10, backoff: 'fixed' } },
      { retry: true },
      async (policy) => {
        const controller = new AbortController();
        const fn = (): Promise<string> => {
          attempts++;
          controller.abort(new Error('gave up'));
          return Promise.reject(new Error('transient'));
        };

        await expect(policy.execute(fn, controller.signal)).rejects.toThrow('gave up');
        // One attempt, not five: cancellation ends the sequence.
        expect(attempts).toBe(1);
      },
    );
  });

  it('rejects a waiter queued behind the bulkhead when its signal aborts', async () => {
    await withPolicy({}, { bulkhead: { maxConcurrent: 1, maxQueue: 1 } }, async (policy) => {
      const gate = deferred<string>();
      // The first call occupies the only slot.
      const first = policy.execute(() => gate.promise);
      // The second queues behind it.
      const controller = new AbortController();
      const second = policy.execute(() => Promise.resolve('queued'), controller.signal);

      // Aborting the queued caller leaves the queue and rejects with the
      // caller's own reason — its work never starts.
      controller.abort(new Error('queued caller gave up'));
      await expect(second).rejects.toThrow('queued caller gave up');

      gate.resolve('done');
      expect(await first).toBe('done');
    });
  });
});
