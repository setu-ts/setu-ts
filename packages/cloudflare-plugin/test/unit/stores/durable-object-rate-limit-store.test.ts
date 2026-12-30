import { WorkersResponse } from '../../../../../test/node-helpers.ts';
import { afterAll, beforeAll } from 'vitest';
const nativeResponse = globalThis.Response;
beforeAll(() => {
  globalThis.Response = WorkersResponse;
});
afterAll(() => {
  globalThis.Response = nativeResponse;
});
/**
 * `DurableObjectRateLimitStore` through the gated fake namespace, which runs
 * the REAL `RateLimitObjectCore` per object. The gate is the point: a Durable
 * Object executes one request at a time, so parallel increments count in
 * order — the property fifty parallel callers rely on.
 */

import { describe, expect, it } from 'vitest';
import { BackendUnavailableError } from '@setu-ts/common';
import type { IRuntimeServices } from '@setu-ts/common';
import { FakeDurableObjectNamespace } from '../../do-fakes.ts';
import { CloudflareBindingMissingError } from '../../../src/errors.ts';
import { DurableObjectRateLimitStore } from '../../../src/stores/durable-object-rate-limit-store.ts';

/** A runtime with real timers (for the deadline) and a fixed clock. */
function runtime(): IRuntimeServices {
  return {
    platform: () => 'cloudflare-workers',
    version: () => '0.0.0',
    hostname: () => 'localhost',
    uuid: () => 'uuid',
    randomBytes: (length) => new Uint8Array(length),
    subtle: crypto.subtle,
    now: () => 0,
    hrtime: () => 0,
    setTimeout: (fn, ms) => setTimeout(fn, ms) as unknown as number,
    clearTimeout: (handle) => clearTimeout(handle as unknown as ReturnType<typeof setTimeout>),
    setInterval: () => 0,
    clearInterval: () => {},
    env: {},
    exit: () => {
      throw new Error('exit');
    },
  };
}

/** Builds a store over a fresh gated fake namespace. */
function build(options: Record<string, unknown> = {}): {
  namespace: FakeDurableObjectNamespace;
  store: DurableObjectRateLimitStore;
} {
  const namespace = new FakeDurableObjectNamespace('rate-limit');
  const store = new DurableObjectRateLimitStore(namespace, runtime(), {
    namespace: 'app',
    binding: 'RATE_LIMITS',
    ...options,
  });
  return { namespace, store };
}

describe('DurableObjectRateLimitStore', () => {
  it('counts a fixed window per key, exactly as the memory store does', async () => {
    const { namespace, store } = build();
    expect(await store.increment('ip:1', 1_000)).toEqual({ count: 1, resetTime: 1_000 });
    expect(await store.increment('ip:1', 1_000)).toEqual({ count: 2, resetTime: 1_000 });
    expect(await store.increment('ip:2', 1_000)).toEqual({ count: 1, resetTime: 1_000 });
    // One object per key, named prefix:namespace:key.
    expect(namespace.requestedNames).toEqual([
      'rate-limit:app:ip:1',
      'rate-limit:app:ip:1',
      'rate-limit:app:ip:2',
    ]);
  });

  it('a call at or after resetTime opens a new window', async () => {
    const { namespace, store } = build();
    await store.increment('ip:1', 1_000);
    namespace.now = () => 1_000; // At the boundary the window is over.
    expect(await store.increment('ip:1', 1_000)).toEqual({ count: 1, resetTime: 2_000 });
  });

  it('fifty parallel increments count to fifty', async () => {
    const { store } = build();
    const results = await Promise.all(
      Array.from({ length: 50 }, () => store.increment('ip:1', 60_000)),
    );
    expect(results.at(-1)?.count).toBe(50);
    expect(results.map((result) => result.count)).toEqual(
      Array.from({ length: 50 }, (_unused, index) => index + 1),
    );
    // One window: resetTime never moved.
    expect(new Set(results.map((result) => result.resetTime))).toHaveLength(1);
  });

  it('reset clears the key, so its next increment opens a fresh window', async () => {
    const { store } = build();
    await store.increment('ip:1', 1_000);
    await store.increment('ip:1', 1_000);
    await store.reset('ip:1');
    expect(await store.increment('ip:1', 1_000)).toEqual({ count: 1, resetTime: 1_000 });
  });

  it('refuses a window that is not a whole number of at least 1 ms', async () => {
    const cases: readonly number[] = [0, -1, 1.5, Number.NaN];
    for (const windowMs of cases) {
      const { namespace, store } = build();
      const caught = await store.increment('ip:1', windowMs).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(caught, String(windowMs)).toBeInstanceOf(RangeError);
      // Refused before any object call.
      expect(namespace.requestedNames, String(windowMs)).toEqual([]);
    }
  });

  it('refuses invalid options before any call', () => {
    const cases: readonly { readonly name: string; readonly options: Record<string, unknown> }[] = [
      { name: 'a missing namespace', options: {} },
      { name: 'a wrong-shaped namespace', options: { namespace: 'Bad Space' } },
      { name: 'an empty keyPrefix', options: { namespace: 'app', keyPrefix: '' } },
      { name: 'a long keyPrefix', options: { namespace: 'app', keyPrefix: 'p'.repeat(65) } },
      { name: 'a non-string binding', options: { namespace: 'app', binding: 7 } },
      { name: 'a negative timeout', options: { namespace: 'app', timeoutMs: -1 } },
      { name: 'a fractional timeout', options: { namespace: 'app', timeoutMs: 1.5 } },
      {
        name: 'a timeout past the 32-bit range',
        options: { namespace: 'app', timeoutMs: 2_147_483_648 },
      },
    ];
    for (const { name, options } of cases) {
      const namespace = new FakeDurableObjectNamespace('rate-limit');
      expect(
        () => new DurableObjectRateLimitStore(namespace, runtime(), options as never),
        name,
      ).toThrow();
    }
  });

  it('refuses a binding that is not a Durable Object namespace', () => {
    expect(
      () =>
        new DurableObjectRateLimitStore({}, runtime(), {
          namespace: 'app',
          binding: 'RATE_LIMITS',
        }),
    ).toThrow(CloudflareBindingMissingError);
  });

  describe('unavailable answers', () => {
    /** A namespace whose object answers `status` instead of handling the call. */
    function refusing(status: number): FakeDurableObjectNamespace {
      const namespace = new FakeDurableObjectNamespace('rate-limit');
      namespace.status = status;
      return namespace;
    }

    /** A namespace whose stub rejects, as a broken binding does. */
    class RejectingNamespace {
      idFromName(name: string): unknown {
        return name;
      }

      get(): { fetch: () => Promise<Response> } {
        return { fetch: (): Promise<Response> => Promise.reject(new Error('stub fetch failed')) };
      }
    }

    /** A namespace whose stub never answers, so the deadline fires. */
    class HangingNamespace {
      idFromName(name: string): unknown {
        return name;
      }

      get(): { fetch: () => Promise<Response> } {
        return { fetch: (): Promise<Response> => new Promise<Response>(() => {}) };
      }
    }

    /** A namespace answering 200 with a body the store cannot read. */
    class MisshapenNamespace {
      idFromName(name: string): unknown {
        return name;
      }

      get(): { fetch: () => Promise<Response> } {
        return {
          fetch: (): Promise<Response> => Promise.resolve(new Response('{"count":0}')),
        };
      }
    }

    async function caughtOf(run: () => Promise<unknown>): Promise<unknown> {
      return await run().then(
        () => undefined,
        (error: unknown) => error,
      );
    }

    it('a non-ok answer is a backend fault carrying the advice as its cause', async () => {
      const store = new DurableObjectRateLimitStore(refusing(503), runtime(), {
        namespace: 'app',
        binding: 'RATE_LIMITS',
      });
      const error = (await caughtOf(() =>
        store.increment('ip:1', 1_000),
      )) as BackendUnavailableError;
      expect(error).toBeInstanceOf(BackendUnavailableError);
      const cause = error.cause as Error;
      expect(cause.message).toContain('503');
      expect(cause.message).toContain('RateLimitObject');
    });

    it('a rejecting stub is a backend fault carrying the failure as its cause', async () => {
      const store = new DurableObjectRateLimitStore(new RejectingNamespace() as never, runtime(), {
        namespace: 'app',
      });
      const error = (await caughtOf(() =>
        store.increment('ip:1', 1_000),
      )) as BackendUnavailableError;
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect((error.cause as Error).message).toBe('stub fetch failed');
    });

    it('a hanging object is a backend fault once the bound elapses', async () => {
      const store = new DurableObjectRateLimitStore(new HangingNamespace() as never, runtime(), {
        namespace: 'app',
        timeoutMs: 20,
      });
      const error = (await caughtOf(() => store.reset('ip:1'))) as BackendUnavailableError;
      expect(error).toBeInstanceOf(BackendUnavailableError);
      expect((error.cause as Error).message).toContain('20 ms');
    }, 5_000);

    it('a misshapen answer is a backend fault', async () => {
      const store = new DurableObjectRateLimitStore(new MisshapenNamespace() as never, runtime(), {
        namespace: 'app',
      });
      expect(await caughtOf(() => store.increment('ip:1', 1_000))).toBeInstanceOf(
        BackendUnavailableError,
      );
    });
  });
});
