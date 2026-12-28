/**
 * Unit tests for rateLimitMiddleware.
 *
 * Covers: under-limit pass-through with headers, 429 short-circuit (downstream
 * NOT invoked), custom keyGenerator isolation, standardHeaders toggle on both
 * paths, custom message, injected store, and the default-memory-store path.
 */

import { describe, expect, it, vi } from 'vitest';
import { describeValueKind } from '@setu-ts/common';
import {
  defaultRateLimitKey,
  rateLimitMiddleware,
  serializeSfString,
} from '../../src/middleware/rate-limit-middleware.ts';
import type { RateLimitResult, RateLimitStore } from '../../src/stores/rate-limit-store.ts';
import { MemoryRateLimitStore } from '../../src/stores/rate-limit-store.ts';
import { createFakeRuntime } from '../fixtures/fake-runtime.ts';
import { createContext } from '../fixtures/rate-limit-context.ts';
import { CLIENT_IP_STATE_KEY, rateLimitMetadataOf } from '@setu-ts/common';

describe('rateLimitMiddleware', () => {
  it('carries a rate-limit brand whose standardHeaders follows the option (M137b)', () => {
    for (const [standardHeaders, expected] of [
      [undefined, true],
      [true, true],
      [false, false],
    ] as const) {
      const limiter = rateLimitMiddleware({
        windowMs: 1000,
        max: 1,
        ...(standardHeaders === undefined ? {} : { standardHeaders }),
      });
      expect(rateLimitMetadataOf(limiter)).toEqual({ standardHeaders: expected });
    }
  });

  it('under-limit request calls next and sets the draft-11 header fields', async () => {
    const runtime = createFakeRuntime();
    const middleware = rateLimitMiddleware({ windowMs: 60000, max: 100 });
    const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });
    let nextCalled = false;

    await middleware(ctx, () => {
      nextCalled = true;
      return Promise.resolve();
    });

    expect(nextCalled).toBe(true);
    expect(captured.status).toBe(200);
    expect(captured.headers.get('RateLimit-Policy')).toBe('"default";q=100;w=60');
    expect(captured.headers.get('RateLimit')).toBe('"default";r=99;t=60');
    // The pre-draft-11 fields are gone.
    expect(captured.headers.get('RateLimit-Limit')).toBeNull();
    expect(captured.headers.get('RateLimit-Remaining')).toBeNull();
    expect(captured.headers.get('RateLimit-Reset')).toBeNull();
    expect(captured.headers.get('Retry-After')).toBeNull(); // only on 429
  });

  it('the max+1-th request returns 429 and the downstream is NOT invoked', async () => {
    const runtime = createFakeRuntime();
    const middleware = rateLimitMiddleware({ windowMs: 60000, max: 2 });
    let downstreamInvocations = 0;
    const next = () => {
      downstreamInvocations++;
      return Promise.resolve();
    };

    const first = createContext(runtime, { ip: '5.6.7.8' });
    await middleware(first.ctx, next);
    const second = createContext(runtime, { ip: '5.6.7.8' });
    await middleware(second.ctx, next);
    expect(downstreamInvocations).toBe(2);

    const third = createContext(runtime, { ip: '5.6.7.8' });
    await middleware(third.ctx, next);

    expect(downstreamInvocations).toBe(2); // downstream NOT invoked
    expect(third.captured.status).toBe(429);
    expect(third.captured.headers.get('Retry-After')).toBe('60'); // ceil(60000/1000)
    expect(third.captured.headers.get('RateLimit-Policy')).toBe('"default";q=2;w=60');
    expect(third.captured.headers.get('RateLimit')).toBe('"default";r=0;t=60');
    expect(third.captured.headers.get('RateLimit-Limit')).toBeNull();
    expect(third.captured.headers.get('RateLimit-Remaining')).toBeNull();
    expect(third.captured.headers.get('RateLimit-Reset')).toBeNull();
    // `detail`, not `message` (M90a §3.7). The 429 now goes through
    // `respondWithError`, so with no `errorHandler` registered it takes that
    // seam's `{ error, detail? }` fallback — the shape M70f converged every
    // other first-party short-circuit onto. A BREAKING body change, recorded
    // in the CHANGELOG.
    expect(third.captured.body).toEqual({
      error: 'Too Many Requests',
      detail: 'Rate limit exceeded',
    });
    // `next()` is what the pipeline reads to continue, and it was not called —
    // the middleware no longer returns a `HandlerResult`, because
    // `respondWithError` writes the response and returns `void` (the shape
    // every other first-party short-circuit already used).
  });

  it('uses a custom message in the 429 body', async () => {
    const runtime = createFakeRuntime();
    const middleware = rateLimitMiddleware({
      windowMs: 60000,
      max: 0,
      message: 'Slow down',
    });
    const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

    await middleware(ctx, () => Promise.resolve());

    expect(captured.status).toBe(429);
    // The configured `message` is served as the responder seam's `detail`.
    expect(captured.body).toEqual({ error: 'Too Many Requests', detail: 'Slow down' });
  });

  it.each(['', undefined, 42])(
    'refuses a keyGenerator answering %j with a TypeError that names the generator, not the value',
    async (answer) => {
      const runtime = createFakeRuntime();
      const increment = vi.fn<RateLimitStore['increment']>().mockResolvedValue({
        count: 1,
        resetTime: runtime.now() + 1000,
      });
      const middleware = rateLimitMiddleware({
        windowMs: 60_000,
        max: 1,
        store: { increment, reset: () => Promise.resolve() },
        // Deliberately breaks the option's type, as configuration written without types does.
        keyGenerator: () => answer as string,
      });
      const { ctx } = createContext(runtime, { ip: '1.2.3.4' });
      let nextCalled = false;
      const rejection = middleware(ctx, () => {
        nextCalled = true;
        return Promise.resolve();
      });
      await expect(rejection).rejects.toThrow(
        new TypeError('rateLimitMiddleware: keyGenerator must answer a non-empty string'),
      );
      expect(increment).not.toHaveBeenCalled();
      expect(nextCalled).toBe(false);
      // Nothing was written to the response either.
      expect(ctx.response.snapshot().status).toBe(200);
    },
  );

  it('custom keyGenerator isolates callers into separate counters', async () => {
    const runtime = createFakeRuntime();
    const middleware = rateLimitMiddleware({
      windowMs: 60000,
      max: 1,
      keyGenerator: (ctx) => ctx.request.user?.id ?? 'anonymous',
    });
    let nextCount = 0;
    const next = () => {
      nextCount++;
      return Promise.resolve();
    };

    const a1 = createContext(runtime, { user: { id: 'user-a' } });
    await middleware(a1.ctx, next);
    expect(nextCount).toBe(1);

    const a2 = createContext(runtime, { user: { id: 'user-a' } });
    await middleware(a2.ctx, next);
    expect(a2.captured.status).toBe(429); // user A over limit

    const b1 = createContext(runtime, { user: { id: 'user-b' } });
    await middleware(b1.ctx, next);
    expect(nextCount).toBe(2); // user B unaffected
  });

  it('standardHeaders: false omits both draft-11 fields on the under-limit path', async () => {
    const runtime = createFakeRuntime();
    const middleware = rateLimitMiddleware({
      windowMs: 60000,
      max: 100,
      standardHeaders: false,
    });
    const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

    await middleware(ctx, () => Promise.resolve());

    expect(captured.headers.get('RateLimit')).toBeNull();
    expect(captured.headers.get('RateLimit-Policy')).toBeNull();
  });

  it('standardHeaders: false keeps Retry-After on the 429 path', async () => {
    const runtime = createFakeRuntime();
    const middleware = rateLimitMiddleware({
      windowMs: 60000,
      max: 0,
      standardHeaders: false,
    });
    const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

    await middleware(ctx, () => Promise.resolve());

    expect(captured.status).toBe(429);
    expect(captured.headers.get('Retry-After')).toBe('60');
    expect(captured.headers.get('RateLimit')).toBeNull();
    expect(captured.headers.get('RateLimit-Policy')).toBeNull();
  });

  it('uses a custom policyName in both header fields', async () => {
    const runtime = createFakeRuntime();
    const middleware = rateLimitMiddleware({
      windowMs: 60000,
      max: 10,
      policyName: 'per-user',
    });
    const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

    await middleware(ctx, () => Promise.resolve());

    expect(captured.headers.get('RateLimit-Policy')).toBe('"per-user";q=10;w=60');
    expect(captured.headers.get('RateLimit')).toBe('"per-user";r=9;t=60');
  });

  it('escapes quotes and backslashes in the sf-string policy name', async () => {
    const runtime = createFakeRuntime();
    const middleware = rateLimitMiddleware({
      windowMs: 60000,
      max: 100,
      policyName: 'a"b\\c',
    });
    const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

    await middleware(ctx, () => Promise.resolve());

    expect(captured.headers.get('RateLimit-Policy')).toBe('"a\\"b\\\\c";q=100;w=60');
    expect(captured.headers.get('RateLimit')).toBe('"a\\"b\\\\c";r=99;t=60');
    expect(serializeSfString('a"b\\c')).toBe('"a\\"b\\\\c"');
  });

  it('rounds the window up to whole seconds', async () => {
    for (const [windowMs, seconds] of [
      [1500, 2],
      [500, 1],
    ] as const) {
      const runtime = createFakeRuntime();
      const middleware = rateLimitMiddleware({ windowMs, max: 10 });
      const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

      await middleware(ctx, () => Promise.resolve());

      expect(captured.headers.get('RateLimit-Policy')).toBe(`"default";q=10;w=${seconds}`);
    }
  });

  it('clamps a reset time in the past to zero in both t and Retry-After', async () => {
    const runtime = createFakeRuntime();
    const store: RateLimitStore = {
      increment: (): Promise<RateLimitResult> =>
        Promise.resolve({ count: 1, resetTime: runtime.now() - 5000 }),
      reset: () => Promise.resolve(),
    };
    const middleware = rateLimitMiddleware({ windowMs: 60000, max: 0, store });
    const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

    await middleware(ctx, () => Promise.resolve());

    expect(captured.status).toBe(429);
    expect(captured.headers.get('RateLimit')).toBe('"default";r=0;t=0');
    // A negative delta-seconds is not a valid Retry-After (RFC 9110 §10.2.3).
    expect(captured.headers.get('Retry-After')).toBe('0');
  });

  it('caps a far-future reset time at the sf-integer maximum in t and Retry-After', async () => {
    const runtime = createFakeRuntime();
    const store: RateLimitStore = {
      increment: (): Promise<RateLimitResult> =>
        Promise.resolve({ count: 6, resetTime: runtime.now() + 1e20 }),
      reset: () => Promise.resolve(),
    };
    const middleware = rateLimitMiddleware({ windowMs: 30000, max: 5, store });
    const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

    await middleware(ctx, () => Promise.resolve());

    expect(captured.status).toBe(429);
    expect(captured.headers.get('RateLimit')).toBe('"default";r=0;t=999999999999999');
    expect(captured.headers.get('Retry-After')).toBe('999999999999999');
  });

  it('fails closed when the store result is not a finite whole number', async () => {
    const cases: Array<[string, (now: number) => RateLimitResult]> = [
      ['NaN count', (now) => ({ count: Number.NaN, resetTime: now + 30000 })],
      ['fractional count', (now) => ({ count: 1.5, resetTime: now + 30000 })],
      ['negative count', (now) => ({ count: -1, resetTime: now + 30000 })],
      ['infinite count', (now) => ({ count: Number.POSITIVE_INFINITY, resetTime: now + 30000 })],
      ['NaN resetTime', () => ({ count: 1, resetTime: Number.NaN })],
      ['infinite resetTime', () => ({ count: 1, resetTime: Number.POSITIVE_INFINITY })],
    ];

    for (const [label, makeResult] of cases) {
      const runtime = createFakeRuntime();
      let nextCalled = false;
      const store: RateLimitStore = {
        increment: (): Promise<RateLimitResult> => Promise.resolve(makeResult(runtime.now())),
        reset: () => Promise.resolve(),
      };
      const middleware = rateLimitMiddleware({ windowMs: 30000, max: 5, store });
      const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

      await middleware(ctx, () => {
        nextCalled = true;
        return Promise.resolve();
      });

      expect(captured.status, label).toBe(429);
      expect(nextCalled, label).toBe(false);
      expect(captured.headers.get('RateLimit'), label).toBe('"default";r=0;t=30');
      expect(captured.headers.get('Retry-After'), label).toBe('30');
    }

    // Positive control: a readable result still serves the request.
    const runtime = createFakeRuntime();
    let nextCalled = false;
    const store: RateLimitStore = {
      increment: (): Promise<RateLimitResult> =>
        Promise.resolve({ count: 1, resetTime: runtime.now() + 30000 }),
      reset: () => Promise.resolve(),
    };
    const middleware = rateLimitMiddleware({ windowMs: 30000, max: 5, store });
    const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

    await middleware(ctx, () => {
      nextCalled = true;
      return Promise.resolve();
    });

    expect(captured.status).toBe(200);
    expect(nextCalled).toBe(true);
    expect(captured.headers.get('RateLimit')).toBe('"default";r=4;t=30');
  });

  it('two stacked limiters append one member each to both List fields', async () => {
    const runtime = createFakeRuntime();
    const outer = rateLimitMiddleware({ windowMs: 60000, max: 10, policyName: 'a' });
    const inner = rateLimitMiddleware({ windowMs: 60000, max: 5, policyName: 'b' });
    const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

    await outer(ctx, async () => {
      await inner(ctx, () => Promise.resolve());
    });

    expect(captured.headers.get('RateLimit-Policy')).toBe('"a";q=10;w=60, "b";q=5;w=60');
    expect(captured.headers.get('RateLimit')).toBe('"a";r=9;t=60, "b";r=4;t=60');
  });

  describe('factory-time validation', () => {
    it('rejects a negative, fractional, or over-ceiling max', () => {
      for (const max of [-1, 1.5, 1_000_000_000_000_000, Number.MAX_SAFE_INTEGER]) {
        expect(() => rateLimitMiddleware({ windowMs: 60000, max })).toThrow(
          new RangeError(
            'rateLimitMiddleware: max must be an integer from 0 to 999999999999999; received a number',
          ),
        );
      }
    });

    it('accepts max at the sf-integer ceiling and emits it as q', async () => {
      const runtime = createFakeRuntime();
      const middleware = rateLimitMiddleware({ windowMs: 60000, max: 999_999_999_999_999 });
      const { ctx, captured } = createContext(runtime, { ip: '1.2.3.4' });

      await middleware(ctx, () => Promise.resolve());

      expect(captured.status).toBe(200);
      expect(captured.headers.get('RateLimit-Policy')).toBe('"default";q=999999999999999;w=60');
    });

    it('rejects a non-positive or non-integer windowMs without echoing the value', () => {
      // A number outside the rule shows only its kind, never its digits;
      // `NaN`'s kind is itself.
      const refused: readonly (readonly [number, string])[] = [
        [1500.5, 'a number'],
        [0.5, 'a number'],
        [1e20, 'a number'],
        [Number.NaN, 'NaN'],
        [Number.POSITIVE_INFINITY, 'a number'],
        [-1, 'a number'],
        [0, 'a number'],
      ];
      for (const [windowMs, kind] of refused) {
        let caught: unknown;
        try {
          rateLimitMiddleware({ windowMs, max: 1 });
        } catch (error) {
          caught = error;
        }
        expect(caught, String(windowMs)).toBeInstanceOf(RangeError);
        expect((caught as Error).message, String(windowMs)).toBe(
          `rateLimitMiddleware: windowMs must be a positive integer number of milliseconds; received ${kind}`,
        );
        if (kind !== 'NaN') {
          expect((caught as Error).message, String(windowMs)).not.toContain(String(windowMs));
        }
      }
    });

    it('refuses a policyName that is not a non-empty printable-ASCII string, naming its kind', () => {
      const refused: readonly unknown[] = [
        null,
        42,
        {},
        ['a'],
        true,
        Promise.resolve('a'),
        '',
        'é',
        'a\nb',
      ];
      for (const policyName of refused) {
        let caught: unknown;
        try {
          rateLimitMiddleware({ windowMs: 60000, max: 1, policyName } as never);
        } catch (error) {
          caught = error;
        }
        expect(caught, String(policyName)).toBeInstanceOf(TypeError);
        expect((caught as Error).message, String(policyName)).toBe(
          `rateLimitMiddleware: policyName must be non-empty printable ASCII; received ${describeValueKind(policyName)}`,
        );
      }
      for (const policyName of [undefined, 'default', 'a"b\\c']) {
        expect(
          () =>
            rateLimitMiddleware({
              windowMs: 60000,
              max: 1,
              ...(policyName === undefined ? {} : { policyName }),
            }),
          String(policyName),
        ).not.toThrow();
      }
    });

    it('refuses an ipv6Prefix outside 32 to 128, or not a whole number', () => {
      const message = new RangeError(
        'rateLimitMiddleware: ipv6Prefix must be an integer from 32 to 128',
      );
      const refused: readonly unknown[] = [31, 129, 64.5, Number.NaN, Infinity, -64, 0, 1e20];
      for (const ipv6Prefix of refused) {
        expect(
          () => rateLimitMiddleware({ windowMs: 60000, max: 1, ipv6Prefix: ipv6Prefix as number }),
          String(ipv6Prefix),
        ).toThrow(message);
      }
      // The same values as untyped configuration hands them over.
      for (const ipv6Prefix of ['64', null, '32']) {
        expect(
          () =>
            rateLimitMiddleware({
              windowMs: 60000,
              max: 1,
              ipv6Prefix: ipv6Prefix as unknown as number,
            }),
          String(ipv6Prefix),
        ).toThrow(message);
      }
      for (const ipv6Prefix of [32, 56, 64, 128]) {
        expect(() => rateLimitMiddleware({ windowMs: 60000, max: 1, ipv6Prefix })).not.toThrow();
      }
    });

    it('refuses ipv6Prefix beside keyGenerator, naming where the length goes', () => {
      const message =
        'rateLimitMiddleware: ipv6Prefix is not read beside keyGenerator; pass it to ' +
        'defaultRateLimitKey(ctx, ipv6Prefix) inside the generator instead';
      for (const ipv6Prefix of [32, 64, 128]) {
        expect(() =>
          rateLimitMiddleware({ windowMs: 60000, max: 1, ipv6Prefix, keyGenerator: () => 'k' }),
        ).toThrow(new TypeError(message));
      }
      // Neither option alone is refused.
      expect(() => rateLimitMiddleware({ windowMs: 60000, max: 1, ipv6Prefix: 48 })).not.toThrow();
      expect(() =>
        rateLimitMiddleware({ windowMs: 60000, max: 1, keyGenerator: (ctx) => ctx.id }),
      ).not.toThrow();
    });
  });

  describe('build-time option kinds', () => {
    // Every wrong kind is refused when the middleware is built, and the refusal
    // names the kind. Only `undefined` means "left out"; `null` is refused.
    it.each([
      ['standardHeaders', null],
      ['standardHeaders', 'true'],
      ['standardHeaders', {}],
      ['standardHeaders', [true]],
      ['standardHeaders', Promise.resolve(true)],
      ['message', null],
      ['message', 429],
      ['message', {}],
      ['message', ['slow down']],
      ['message', Promise.resolve('slow down')],
      ['keyGenerator', null],
      ['keyGenerator', 'k'],
      ['keyGenerator', 42],
      ['keyGenerator', {}],
      ['keyGenerator', [() => 'k']],
      ['keyGenerator', Promise.resolve(() => 'k')],
      ['store', null],
      ['store', 'memory'],
      ['exclude', null],
      ['exclude', 'skip'],
      ['exclude', {}],
      ['exclude', Promise.resolve([])],
    ])('refuses %s set to %j, naming the kind', (option, value) => {
      let caught: unknown;
      try {
        rateLimitMiddleware({ windowMs: 60_000, max: 1, [option]: value } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught, `${option}: ${String(value)}`).toBeInstanceOf(TypeError);
      const message = (caught as Error).message;
      expect(message, `${option}: ${String(value)}`).toContain(`'${option}' must be`);
      expect(message, `${option}: ${String(value)}`).toContain(
        `received ${describeValueKind(value)}`,
      );
    });

    it.each([
      ['an object without it', { reset: (): Promise<void> => Promise.resolve() }],
      ['a list', ['store']],
      ['a promise', Promise.resolve({})],
    ])('refuses a store that lacks the one required method (%s), naming it', (_label, store) => {
      let caught: unknown;
      try {
        rateLimitMiddleware({ windowMs: 60_000, max: 1, store } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toBe(
        "rateLimitMiddleware: 'store.increment' must be a function; received undefined. Supply a callback.",
      );
    });

    it('accepts any object that carries the method', () => {
      const store = Object.assign(new Map(), {
        increment: (): Promise<RateLimitResult> => Promise.resolve({ count: 1, resetTime: 0 }),
      });
      expect(() => rateLimitMiddleware({ windowMs: 60_000, max: 1, store } as never)).not.toThrow();
    });

    it('refuses an exclude entry that is no path or regular expression, naming the entry', () => {
      let caught: unknown;
      try {
        rateLimitMiddleware({ windowMs: 60_000, max: 1, exclude: ['no-slash'] } as never);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(TypeError);
      expect((caught as Error).message).toContain("'exclude[0]' must be");
    });

    it('keeps the working values working and drives a limiter through requests', async () => {
      const runtime = createFakeRuntime();
      // Left out, and left out explicitly.
      expect(() => rateLimitMiddleware({ windowMs: 60_000, max: 1 })).not.toThrow();
      expect(() =>
        rateLimitMiddleware({
          windowMs: 60_000,
          max: 1,
          standardHeaders: undefined,
          message: undefined,
          keyGenerator: undefined,
        } as never),
      ).not.toThrow();
      // `false`, an empty message, an async keyGenerator.
      const quiet = rateLimitMiddleware({ windowMs: 60_000, max: 1, standardHeaders: false });
      const silent = rateLimitMiddleware({ windowMs: 60_000, max: 1, message: '' });
      const keyed = rateLimitMiddleware({
        windowMs: 60_000,
        max: 10,
        keyGenerator: async () => await Promise.resolve('user-1'),
      });
      // Drive them: the async-keyed limiter passes and writes the header
      // fields, the quiet one omits them, and the empty message still spends
      // its budget into a 429.
      const keyedRequest = createContext(runtime, { ip: '1.2.3.4' });
      await keyed(keyedRequest.ctx, () => Promise.resolve());
      expect(keyedRequest.captured.status).toBe(200);
      expect(keyedRequest.captured.headers.get('RateLimit')).toContain('r=9');

      const quietRequest = createContext(runtime, { ip: '2.2.2.2' });
      await quiet(quietRequest.ctx, () => Promise.resolve());
      expect(quietRequest.captured.status).toBe(200);
      expect(quietRequest.captured.headers.get('RateLimit')).toBeNull();

      await silent(createContext(runtime, { ip: '3.3.3.3' }).ctx, () => Promise.resolve());
      const spent = createContext(runtime, { ip: '3.3.3.3' });
      await silent(spent.ctx, () => Promise.resolve());
      expect(spent.captured.status).toBe(429);
      expect(spent.captured.body).not.toMatchObject({ detail: 'Rate limit exceeded' });
    });
  });

  describe('store and exclude options', () => {
    /**
     * A store whose methods sit on the prototype and read the instance through
     * `this` — the shape a real backend store has. The check must accept it
     * without calling a method or copying the object.
     */
    class CountingStore implements RateLimitStore {
      counted = 0;
      lastKey = '';
      readonly #start: number;

      constructor(start: number) {
        this.#start = start;
      }

      increment(key: string, windowMs: number): Promise<RateLimitResult> {
        this.counted += 1;
        this.lastKey = key;
        return Promise.resolve({ count: this.counted, resetTime: this.#start + windowMs });
      }

      reset(): Promise<void> {
        this.counted = 0;
        return Promise.resolve();
      }
    }

    it('drives a limiter through real calls on a class instance whose methods use this', async () => {
      const runtime = createFakeRuntime();
      const store = new CountingStore(runtime.now());
      const limiter = rateLimitMiddleware({ windowMs: 60_000, max: 1, store });

      const first = createContext(runtime, { ip: '1.2.3.4' });
      await limiter(first.ctx, () => Promise.resolve());
      expect(first.captured.status).toBe(200);

      const second = createContext(runtime, { ip: '1.2.3.4' });
      await limiter(second.ctx, () => Promise.resolve());
      expect(second.captured.status).toBe(429);

      // The methods ran on the instance itself: the state `this` reads counted
      // both calls, and the last key arrived complete.
      expect(store.counted).toBe(2);
      expect(store.lastKey).toBe('p:7:default|w:60000|ip:1.2.3.4');
    });

    it('keeps the working values working: left out, the shipped memory store, the default list', async () => {
      const runtime = createFakeRuntime();
      // Left out: the memory store counts, so the second identical request is limited.
      const leftOut = rateLimitMiddleware({ windowMs: 60_000, max: 1 });
      await leftOut(createContext(runtime, { ip: '9.9.9.9' }).ctx, () => Promise.resolve());
      const spent = createContext(runtime, { ip: '9.9.9.9' });
      await leftOut(spent.ctx, () => Promise.resolve());
      expect(spent.captured.status).toBe(429);
      // The shipped memory store passed directly is accepted.
      const shipped = rateLimitMiddleware({
        windowMs: 60_000,
        max: 1,
        store: new MemoryRateLimitStore(runtime),
      });
      const shippedRequest = createContext(runtime, { ip: '8.8.8.8' });
      await shipped(shippedRequest.ctx, () => Promise.resolve());
      expect(shippedRequest.captured.status).toBe(200);
      // `exclude` left out exempts the operational paths; `[]` exempts nothing.
      const withDefaultList = rateLimitMiddleware({ windowMs: 60_000, max: 0 });
      const probe = createContext(runtime, { ip: '7.7.7.7', path: '/live' });
      await withDefaultList(probe.ctx, () => Promise.resolve());
      expect(probe.captured.status).toBe(200);
      const nothingExempt = rateLimitMiddleware({
        windowMs: 60_000,
        max: 0,
        exclude: [],
      });
      const limited = createContext(runtime, { ip: '7.7.7.7', path: '/live' });
      await nothingExempt(limited.ctx, () => Promise.resolve());
      expect(limited.captured.status).toBe(429);
      // `policyName` left out reads as the default name in the header fields.
      const unnamed = rateLimitMiddleware({ windowMs: 60_000, max: 1 });
      const named = createContext(runtime, { ip: '6.6.6.6' });
      await unnamed(named.ctx, () => Promise.resolve());
      expect(named.captured.headers.get('RateLimit-Policy')).toBe('"default";q=1;w=60');
    });
  });

  it('default key falls back to anonymous when the request has no IP', async () => {
    const runtime = createFakeRuntime();
    const middleware = rateLimitMiddleware({ windowMs: 60000, max: 1 });

    const first = createContext(runtime); // no ip
    await middleware(first.ctx, () => Promise.resolve());
    expect(first.captured.status).toBe(200);

    const second = createContext(runtime); // no ip — same 'anonymous' key
    await middleware(second.ctx, () => Promise.resolve());
    expect(second.captured.status).toBe(429);
  });

  it('uses an injected store and passes windowMs through to increment', async () => {
    const runtime = createFakeRuntime();
    const calls: { key: string; windowMs: number }[] = [];
    const store: RateLimitStore = {
      increment: (key: string, windowMs: number): Promise<RateLimitResult> => {
        calls.push({ key, windowMs });
        return Promise.resolve({ count: 999, resetTime: runtime.now() + 5000 });
      },
      reset: () => Promise.resolve(),
    };
    const middleware = rateLimitMiddleware({ windowMs: 12345, max: 10, store });
    const { ctx, captured } = createContext(runtime, { ip: '9.9.9.9' });

    await middleware(ctx, () => Promise.resolve());

    // The default key namespaces its source (`ip:` / `user:`) so an id that
    // happens to equal an address cannot share a bucket with it.
    expect(calls).toEqual([{ key: 'p:7:default|w:12345|ip:9.9.9.9', windowMs: 12345 }]);
    expect(captured.status).toBe(429); // injected store's count drives the decision
    expect(captured.headers.get('Retry-After')).toBe('5'); // ceil(5000/1000)
  });

  // V13-298: limiters sharing a store must not move each other's counters.
  it('two limiters with different policy names on one store count separately', async () => {
    const runtime = createFakeRuntime();
    const store = new MemoryRateLimitStore(runtime);
    const upload = rateLimitMiddleware({
      windowMs: 3_600_000,
      max: 3,
      store,
      policyName: 'upload',
    });
    const search = rateLimitMiddleware({ windowMs: 1_000, max: 2, store, policyName: 'search' });
    const status = async (limiter: typeof upload): Promise<number> => {
      const { ctx, captured } = createContext(runtime, { ip: '203.0.113.9' });
      await limiter(ctx, () => Promise.resolve());
      return captured.status;
    };

    for (let i = 0; i < 3; i++) {
      expect(await status(upload)).toBe(200);
    }
    // Three uploads leave the search budget untouched...
    expect(await status(search)).toBe(200);
    expect(await status(search)).toBe(200);
    // ...and the search window's reset does not refill the upload budget.
    runtime.setNow(runtime.now() + 1_500);
    expect(await status(upload)).toBe(429);
  });

  it('two limiters with the same policy name and window share one budget, deliberately', async () => {
    const runtime = createFakeRuntime();
    const store = new MemoryRateLimitStore(runtime);
    const first = rateLimitMiddleware({ windowMs: 60_000, max: 2, store, policyName: 'api' });
    const second = rateLimitMiddleware({ windowMs: 60_000, max: 2, store, policyName: 'api' });
    const other = rateLimitMiddleware({ windowMs: 30_000, max: 2, store, policyName: 'api' });
    const status = async (limiter: typeof first): Promise<number> => {
      const { ctx, captured } = createContext(runtime, { ip: '203.0.113.9' });
      await limiter(ctx, () => Promise.resolve());
      return captured.status;
    };
    expect(await status(first)).toBe(200);
    expect(await status(second)).toBe(200);
    expect(await status(first)).toBe(429);
    // A different window is a different policy, even under the same name.
    expect(await status(other)).toBe(200);
  });

  it('builds the default memory store once and shares it across requests', async () => {
    const runtime = createFakeRuntime();
    const middleware = rateLimitMiddleware({ windowMs: 60000, max: 2 });

    // Three requests through the SAME middleware instance share one counter,
    // proving the lazily-built store is memoized rather than rebuilt.
    const r1 = createContext(runtime, { ip: '8.8.8.8' });
    await middleware(r1.ctx, () => Promise.resolve());
    const r2 = createContext(runtime, { ip: '8.8.8.8' });
    await middleware(r2.ctx, () => Promise.resolve());
    const r3 = createContext(runtime, { ip: '8.8.8.8' });
    await middleware(r3.ctx, () => Promise.resolve());

    expect(r1.captured.status).toBe(200);
    expect(r2.captured.status).toBe(200);
    expect(r3.captured.status).toBe(429);
  });

  // Retro review (Part 6): the default key went straight from `ctx.request.ip`
  // to 'anonymous', and no first-party adapter populates `ip` (M23) — so the
  // limiter was ONE GLOBAL counter: `max` requests per window across all
  // callers, starving legitimate traffic and limiting no individual client.
  describe('defaultRateLimitKey', () => {
    it('prefers the authenticated principal', () => {
      const { ctx } = createContext(createFakeRuntime(0), {
        ip: '1.2.3.4',
        user: { id: 'u-42' },
      });
      expect(defaultRateLimitKey(ctx)).toBe('user:u-42');
    });

    it('falls back to the clientIp published by ipSecurityMiddleware', () => {
      const { ctx } = createContext(createFakeRuntime(0));
      ctx.state.set(CLIENT_IP_STATE_KEY, '9.9.9.9');
      expect(defaultRateLimitKey(ctx)).toBe('ip:9.9.9.9');
    });

    it('falls back to request.ip when a custom adapter sets it', () => {
      const { ctx } = createContext(createFakeRuntime(0), { ip: '1.2.3.4' });
      expect(defaultRateLimitKey(ctx)).toBe('ip:1.2.3.4');
    });

    it("returns 'anonymous' only when nothing identifies the caller", () => {
      const { ctx } = createContext(createFakeRuntime(0));
      expect(defaultRateLimitKey(ctx)).toBe('anonymous');
    });

    it('counts an IPv6 client by its network and an IPv4 client by its address', () => {
      const key = (ip: string, ipv6Prefix?: number): string => {
        const { ctx } = createContext(createFakeRuntime(0), { ip });
        return defaultRateLimitKey(ctx, ipv6Prefix);
      };
      // Two addresses of one /64 share a key; the next /64 has its own.
      expect(key('2001:DB8:1:2::1')).toBe('ip:2001:db8:1:2::/64');
      expect(key('2001:db8:1:2:ffff::abcd')).toBe('ip:2001:db8:1:2::/64');
      expect(key('2001:db8:1:3::1')).toBe('ip:2001:db8:1:3::/64');
      expect(key('fe80::1%eth0')).toBe('ip:fe80::/64');
      // The published client IP is read the same way as the socket peer.
      const { ctx } = createContext(createFakeRuntime(0));
      ctx.state.set(CLIENT_IP_STATE_KEY, '2001:db8:1:2::1');
      expect(defaultRateLimitKey(ctx, 48)).toBe('ip:2001:db8:1::/48');
      expect(defaultRateLimitKey(ctx, 128)).toBe('ip:2001:db8:1:2::1/128');
      expect(defaultRateLimitKey(ctx, 32)).toBe('ip:2001:db8::/32');
      // An IPv4 address, mapped or not, is counted by the address.
      expect(key('1.2.3.4', 48)).toBe('ip:1.2.3.4');
      expect(key('::ffff:192.0.2.1', 48)).toBe('ip:192.0.2.1');
    });

    it('refuses a network length outside 32 to 128, whatever the caller', () => {
      const message = new RangeError(
        'defaultRateLimitKey: ipv6Prefix must be an integer from 32 to 128',
      );
      for (const ipv6Prefix of [31, 129, 64.5, Number.NaN, Infinity, 0]) {
        // Even for a request keyed by its user, which never reads the length.
        const byUser = createContext(createFakeRuntime(0), { user: { id: 'u-42' } });
        expect(() => defaultRateLimitKey(byUser.ctx, ipv6Prefix), String(ipv6Prefix)).toThrow(
          message,
        );
        for (const ip of ['2001:db8::1', '1.2.3.4']) {
          const { ctx } = createContext(createFakeRuntime(0), { ip });
          expect(() => defaultRateLimitKey(ctx, ipv6Prefix), String(ipv6Prefix)).toThrow(message);
        }
      }
      for (const ipv6Prefix of [32, 64, 128]) {
        const { ctx } = createContext(createFakeRuntime(0), { ip: '2001:db8::1' });
        expect(() => defaultRateLimitKey(ctx, ipv6Prefix)).not.toThrow();
      }
    });

    it('counts two different users separately by default', async () => {
      const runtime = createFakeRuntime(0);
      const mw = rateLimitMiddleware({ windowMs: 60_000, max: 1 });

      const alice = createContext(runtime, { user: { id: 'alice' } });
      const bob = createContext(runtime, { user: { id: 'bob' } });
      let bobRan = false;

      await mw(alice.ctx, () => Promise.resolve());
      await mw(bob.ctx, () => {
        bobRan = true;
        return Promise.resolve();
      });

      // With the old 'anonymous' default, Alice's single request would have
      // exhausted Bob's budget too.
      expect(bobRan).toBe(true);
      expect(bob.captured.status).toBe(200);
    });
  });
});
