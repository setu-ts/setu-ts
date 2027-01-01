import { createServer } from 'node:http';
import { createClient } from '@setu-ts/sdk';
/**
 * A thrown handler error settles on the answer the client was given, through a
 * REAL kernel application: the answer-format table, the recorded and released
 * thrown-error tables, and the store-failure and codec edges.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type {
  HandlerResult,
  IIdempotencyService,
  IIdempotencyStore,
  IPluginContext,
  ITransactionalIdempotencyStore,
  IRequestContext,
} from '@setu-ts/common';
import type { IdempotentRouteOptions } from '@setu-ts/common';
import {
  BackendOutcomeUnknownError,
  CAPABILITIES,
  DATABASE_PROBLEM_TYPES,
  withHttpStatusHint,
} from '@setu-ts/common';
import type { TransactionalIdempotencyClaim } from '@setu-ts/common';
import { createApplication } from '@setu-ts/kernel';
import { RuntimePlugin } from '@setu-ts/runtime';
import { errorHandler, HttpError } from '@setu-ts/exceptions';
import type { IKernelApplication } from '@setu-ts/kernel';
import { IdempotencyPlugin, idempotent } from '../../src/index.ts';
import type { IdempotencyPluginOptions } from '../../src/index.ts';

/** The 504 the thrown-error tables throw. */
const TIMEOUT_MESSAGE = 'upstream timed out';

interface AppOptions {
  /** The `errorHandler` options, or `undefined` for no error handler at all. */
  readonly errors?: Parameters<typeof errorHandler>[0];
  /** The route's idempotency options. */
  readonly route?: IdempotentRouteOptions;
  /** Extra plugin options (a custom store, a transactional store). */
  readonly plugin?: IdempotencyPluginOptions;
}

/** The request state the handlers share. */
interface RouteState {
  count: number;
}

/** Builds an application with one throwing POST route and counts its runs. */
async function buildApp(
  options: AppOptions,
  handler: (c: IRequestContext, state: RouteState) => HandlerResult | Promise<HandlerResult> = (
    _c,
    state,
  ) => {
    state.count += 1;
    throw new HttpError(504, TIMEOUT_MESSAGE);
  },
): Promise<{ app: IKernelApplication; state: RouteState }> {
  const state: RouteState = { count: 0 };
  const app = createApplication({
    plugins: [
      RuntimePlugin(),
      IdempotencyPlugin(options.plugin),
      {
        name: 'test-idempotent-throw-routes',
        version: '1.0.0',
        register(ctx: IPluginContext): void {
          if (options.errors !== undefined) ctx.middleware.add(errorHandler(options.errors));
          ctx.middleware.add(idempotent({ principal: 'optional', ...options.route }));
          ctx.router.post('/payments', (c) => handler(c, state));
        },
      },
    ],
  });
  await app.start();
  return { app, state };
}

/** Sends one keyed POST. */
const send = (app: IKernelApplication, key: string, body = '{"amount":1}'): Promise<Response> =>
  app.fetch(
    new Request('http://localhost/payments', {
      method: 'POST',
      headers: { 'Idempotency-Key': key, 'content-type': 'application/json' },
      body,
    }),
  );

describe('outbound HTTP failures in an idempotent route', () => {
  it.each([
    ['SDK deadline', 504, 1],
    ['SDK refused connection', 503, 2],
    ['SDK lost connection', 504, 1],
    ['plain fetch deadline', 500, 2],
  ] as const)('%s answers %d and runs the handler %d times', async (mode, status, runs) => {
    const upstream = createServer((request) => {
      if (mode === 'SDK lost connection') request.socket.destroy();
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    if (address === null || typeof address === 'string') throw new Error('No test listener');
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const stopUpstream = () =>
      new Promise<void>((resolve) => {
        upstream.closeAllConnections();
        upstream.close(() => resolve());
      });
    if (mode === 'SDK refused connection') await stopUpstream();
    const client = createClient({ baseUrl, timeoutMs: 30 });
    const { app, state } = await buildApp(
      { errors: { logErrors: false } },
      async (ctx, current) => {
        current.count += 1;
        if (mode === 'plain fetch deadline') {
          await fetch(baseUrl, { signal: AbortSignal.timeout(30) });
        } else {
          await client.request({ method: 'POST', path: 'payments' });
        }
        return ctx.response.send();
      },
    );
    try {
      const first = await send(app, 'outbound');
      expect(first.status).toBe(status);
      expect(await first.clone().text()).not.toContain(baseUrl);
      const repeat = await send(app, 'outbound');
      expect(repeat.status).toBe(status);
      expect(repeat.headers.get('Idempotent-Replayed')).toBe(runs === 1 ? 'true' : null);
      if (runs === 1) expect(await repeat.text()).toBe(await first.text());
      expect(state.count).toBe(runs);
    } finally {
      await app.stop();
      if (mode !== 'SDK refused connection') await stopUpstream();
    }
  });
});

describe('a thrown 504 is recorded under the key', () => {
  it.each([
    ['the default format', { logErrors: false } as const],
    ['rfc9457', { format: 'rfc9457', logErrors: false } as const],
    [
      'a custom formatter',
      {
        format: (error: Error): Record<string, unknown> => ({
          custom: true,
          statusCode: error instanceof HttpError ? error.statusCode : 500,
        }),
        logErrors: false,
      },
    ],
    [
      'a respond hook answering 504 as HTML',
      {
        logErrors: false,
        respond: (error: HttpError, c: IRequestContext) =>
          error.statusCode === 504
            ? c.response
                .status(504)
                .header('content-type', 'text/html; charset=utf-8')
                .send(new TextEncoder().encode('<h1>timeout</h1>'))
            : undefined,
      },
    ],
  ])('%s: the repeat has the same status, type and body', async (_name, errors) => {
    const { app, state } = await buildApp({ errors });
    try {
      const first = await send(app, 'fmt-1');
      expect(first.status).toBe(504);
      const expectedBody = await first.text();
      const expectedType = first.headers.get('content-type');
      expect(first.headers.get('Idempotent-Replayed')).toBeNull();

      const repeat = await send(app, 'fmt-1');
      expect(repeat.status).toBe(504);
      expect(repeat.headers.get('content-type')).toBe(expectedType);
      expect(await repeat.text()).toBe(expectedBody);
      expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
      expect(state.count).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it.each([
    [
      'BackendOutcomeUnknownError',
      'thrown-backend-unknown',
      (): Error => new BackendOutcomeUnknownError('orders-db', { cause: new Error('driver down') }),
      undefined,
    ],
    [
      'an error branded 504 with a database problem type',
      'thrown-db-problem',
      (): Error =>
        withHttpStatusHint(new Error('db timeout'), {
          status: 504,
          title: 'Gateway Timeout',
          detail: 'The backend did not answer.',
          problem: DATABASE_PROBLEM_TYPES['database-timeout'],
        }),
      DATABASE_PROBLEM_TYPES['database-timeout'].type,
    ],
    [
      'new HttpError(504)',
      'thrown-http-504',
      (): Error => new HttpError(504, TIMEOUT_MESSAGE),
      undefined,
    ],
  ] as const)(
    '%s is recorded, with its problem type on the repeat',
    async (_name, slug, make, type) => {
      const { app, state } = await buildApp(
        { errors: { format: 'rfc9457', logErrors: false } },
        (_c, counts) => {
          counts.count += 1;
          throw make();
        },
      );
      try {
        const first = await send(app, slug);
        expect(first.status).toBe(504);
        const body = (await first.json()) as Record<string, unknown>;
        if (type !== undefined) expect(body['type']).toBe(type);

        const repeat = await send(app, slug);
        expect(repeat.status).toBe(504);
        const repeatBody = (await repeat.json()) as Record<string, unknown>;
        if (type !== undefined) expect(repeatBody['type']).toBe(type);
        expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
        expect(state.count).toBe(1);
      } finally {
        await app.stop();
      }
    },
  );
});

describe('a thrown error is released when its answer is not a 504', () => {
  const runs = async (
    options: AppOptions,
    handler?: Parameters<typeof buildApp>[1],
    body = '{"amount":1}',
  ): Promise<number> => {
    const { app, state } = await buildApp(options, handler);
    try {
      const first = await send(app, 'release-1', body);
      const repeat = await send(app, 'release-1', body);
      expect(state.count).toBe(2);
      expect(repeat.status).toBe(first.status);
      expect(repeat.headers.get('Idempotent-Replayed')).toBeNull();
      return first.status;
    } finally {
      await app.stop();
    }
  };

  it('a plain error answers 500 twice', async () => {
    const status = await runs({ errors: { logErrors: false } }, (_c, state) => {
      state.count += 1;
      throw new Error('handler failed');
    });
    expect(status).toBe(500);
  });

  it('an error hinted 503 answers 503 twice', async () => {
    const status = await runs({ errors: { logErrors: false } }, (_c, state) => {
      state.count += 1;
      throw withHttpStatusHint(new Error('db down'), {
        status: 503,
        title: 'Service Unavailable',
        detail: 'The backend is unavailable.',
      });
    });
    expect(status).toBe(503);
  });
  it('a returned 504 answers 504 twice', async () => {
    const status = await runs({}, (c, state) => {
      state.count += 1;
      return c.response.status(504).json({ late: true });
    });
    expect(status).toBe(504);
  });

  it('a respond hook answering another status for a 504 error answers that status twice', async () => {
    const status = await runs({
      errors: {
        logErrors: false,
        respond: (error: HttpError, c: IRequestContext) =>
          error.statusCode === 504 ? c.response.status(502).json({ badGateway: true }) : undefined,
      },
    });
    expect(status).toBe(502);
  });

  it('no errorHandler at all answers the masked 500 twice', async () => {
    const status = await runs({}, (_c, state) => {
      state.count += 1;
      throw new BackendOutcomeUnknownError('orders-db', { cause: new Error('driver down') });
    });
    expect(status).toBe(500);
  });

  it('onUnknownOutcome: "release" frees the key as for any other thrown error', async () => {
    const status = await runs({
      errors: { logErrors: false },
      route: { onUnknownOutcome: 'release' },
    });
    expect(status).toBe(504);
  });

  it('an error from the within callback is released, not recorded', async () => {
    const transactional: ITransactionalIdempotencyStore = {
      find: () => Promise.resolve(undefined),
      run: async <R>(
        _claim: TransactionalIdempotencyClaim,
        work: (scope: unknown) => Promise<{ readonly result: string; readonly value: R }>,
      ): Promise<R> => (await work({})).value,
      purge: () => Promise.resolve(0),
      verify: () => Promise.resolve(),
    };
    const status = await runs(
      {
        errors: { logErrors: false },
        plugin: { transactional: { store: transactional, purge: { schedule: false } } },
      },
      async (c, state) => {
        state.count += 1;
        const service = c.services.get<IIdempotencyService>(CAPABILITIES.IDEMPOTENCY);
        await service.within({ key: 'txn-1', namespace: 'orders', scope: 's1' }, () =>
          Promise.reject(new HttpError(504, 'the transaction rolled back')),
        );
        return c.response.json({ ok: true });
      },
    );
    expect(status).toBe(504);
  });

  it('a within-callback error wrapped as cause is released, not recorded', async () => {
    const transactional: ITransactionalIdempotencyStore = {
      find: () => Promise.resolve(undefined),
      run: async <R>(
        _claim: TransactionalIdempotencyClaim,
        work: (scope: unknown) => Promise<{ readonly result: string; readonly value: R }>,
      ): Promise<R> => (await work({})).value,
      purge: () => Promise.resolve(0),
      verify: () => Promise.resolve(),
    };
    const status = await runs(
      {
        errors: { logErrors: false },
        plugin: { transactional: { store: transactional, purge: { schedule: false } } },
      },
      async (c, state) => {
        state.count += 1;
        const service = c.services.get<IIdempotencyService>(CAPABILITIES.IDEMPOTENCY);
        try {
          await service.within({ key: 'txn-1', namespace: 'orders', scope: 's1' }, () =>
            Promise.reject(new Error('the transaction rolled back')),
          );
        } catch (error) {
          throw withHttpStatusHint(new Error('wrapped', { cause: error }), {
            status: 504,
            title: 'Gateway Timeout',
            detail: 'The backend did not answer.',
          });
        }
        return c.response.json({ ok: true });
      },
    );
    expect(status).toBe(504);
  });
});

describe('the edges around a recorded 504', () => {
  it('answers 422 for another body under the same key', async () => {
    const { app } = await buildApp({ errors: { logErrors: false } });
    try {
      const first = await send(app, 'mismatch-1');
      expect(first.status).toBe(504);
      const other = await send(app, 'mismatch-1', '{"amount":2}');
      expect(other.status).toBe(422);
    } finally {
      await app.stop();
    }
  });

  it('the client still gets its answer when complete rejects', async () => {
    const failing: IIdempotencyStore = {
      name: 'failing-complete',
      connect: () => Promise.resolve(),
      claim: () => Promise.resolve({ outcome: 'claimed', takeover: false }),
      complete: () => Promise.reject(new Error('complete down')),
      release: () => Promise.resolve('settled'),
    };
    const { app, state } = await buildApp({
      errors: { logErrors: false },
      plugin: { store: { type: 'custom', store: failing } },
    });
    try {
      const first = await send(app, 'complete-1');
      expect(first.status).toBe(504);
      expect(state.count).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('the client still gets its answer when release rejects', async () => {
    const failing: IIdempotencyStore = {
      name: 'failing-release',
      connect: () => Promise.resolve(),
      claim: () => Promise.resolve({ outcome: 'claimed', takeover: false }),
      complete: () => Promise.resolve('settled'),
      release: () => Promise.reject(new Error('release down')),
    };
    const { app, state } = await buildApp({
      plugin: { store: { type: 'custom', store: failing } },
    });
    try {
      const first = await send(app, 'release-fail-1', '{"plain":true}');
      expect(first.status).toBe(500);
      const repeat = await send(app, 'release-fail-1', '{"plain":true}');
      expect(repeat.status).toBe(500);
      expect(state.count).toBe(2);
    } finally {
      await app.stop();
    }
  });

  it('response: "status" replays the recorded 504 without a body', async () => {
    const { app, state } = await buildApp({
      errors: { logErrors: false },
      route: { response: 'status' },
    });
    try {
      const first = await send(app, 'status-1');
      expect(first.status).toBe(504);
      expect(await first.text()).not.toBe('');

      const repeat = await send(app, 'status-1');
      expect(repeat.status).toBe(504);
      expect(await repeat.text()).toBe('');
      expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
      expect(state.count).toBe(1);
    } finally {
      await app.stop();
    }
  });

  it('a redaction policy is applied to the recorded 504', async () => {
    const { app } = await buildApp({
      errors: { logErrors: false },
      route: { redaction: { fields: { message: 'secret' } } },
    });
    try {
      const first = await send(app, 'redact-1');
      expect(first.status).toBe(504);
      expect((await first.json()) as Record<string, unknown>).toMatchObject({
        message: TIMEOUT_MESSAGE,
      });
      const repeat = await send(app, 'redact-1');
      expect(repeat.status).toBe(504);
      expect((await repeat.json()) as Record<string, unknown>).toMatchObject({
        message: '[Redacted]',
      });
    } finally {
      await app.stop();
    }
  });

  it.each([500, 502, 503, 505])('a tampered record with status %i answers 503', async (status) => {
    const preset: IIdempotencyStore = {
      name: 'preset',
      connect: () => Promise.resolve(),
      claim: () =>
        Promise.resolve({
          outcome: 'completed',
          record: JSON.stringify({ v: 1, s: status, h: [], b: null }),
        }),
      complete: () => Promise.resolve('settled'),
      release: () => Promise.resolve('settled'),
    };
    const { app } = await buildApp({ plugin: { store: { type: 'custom', store: preset } } });
    try {
      const response = await send(app, 'tampered-1');
      expect(response.status).toBe(503);
    } finally {
      await app.stop();
    }
  });

  it('a tampered record with status 504 replays', async () => {
    const preset: IIdempotencyStore = {
      name: 'preset',
      connect: () => Promise.resolve(),
      claim: () =>
        Promise.resolve({
          outcome: 'completed',
          record: JSON.stringify({ v: 1, s: 504, h: [], b: null }),
        }),
      complete: () => Promise.resolve('settled'),
      release: () => Promise.resolve('settled'),
    };
    const { app } = await buildApp({ plugin: { store: { type: 'custom', store: preset } } });
    try {
      const response = await send(app, 'tampered-ok-1');
      expect(response.status).toBe(504);
      expect(response.headers.get('Idempotent-Replayed')).toBe('true');
    } finally {
      await app.stop();
    }
  });
});

describe('a time limit answers 504 while the handler is still running', () => {
  /** A route whose handler waits until the test lets it finish. */
  interface LateApp {
    readonly app: IKernelApplication;
    readonly runs: () => number;
    readonly finish: () => void;
  }

  /** What single cases add to the application. */
  interface LateExtra {
    /** The error handler's options; `null` leaves it out. */
    readonly errors?: Parameters<typeof errorHandler>[0] | null;
    /** A second `idempotent()` directly around the handler. */
    readonly inner?: IdempotentRouteOptions;
    /** An `onResponse` hook of another plugin, registered after this one's. */
    readonly hook?: (c: IRequestContext) => void | Promise<void>;
  }

  /** Builds the route: `idempotent()`, then a limit that throws, then the slow handler. */
  async function buildLate(
    end: (c: IRequestContext) => HandlerResult | Promise<HandlerResult>,
    route: IdempotentRouteOptions = {},
    order: 'inside' | 'outside' = 'inside',
    extra: LateExtra = {},
  ): Promise<LateApp> {
    let count = 0;
    let finish: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const app = createApplication({
      plugins: [
        RuntimePlugin(),
        IdempotencyPlugin(),
        {
          name: 'test-time-limit-routes',
          version: '1.0.0',
          register(ctx: IPluginContext): void {
            if (extra.errors !== null) {
              ctx.middleware.add(errorHandler({ logErrors: false, ...extra.errors }));
            }
            if (extra.hook !== undefined) ctx.lifecycle.onResponse(extra.hook);
            const keyed = idempotent({ principal: 'optional', ...route });
            if (order === 'inside') ctx.middleware.add(keyed);
            ctx.middleware.add(async (c, next) => {
              let timer: ReturnType<typeof setTimeout> | undefined;
              // The limit starts with the handler, so a request that never reaches
              // it cannot time out on a slow machine.
              const limit = new Promise<never>((_resolve, reject) => {
                c.state.set('test-start-limit', () => {
                  timer = setTimeout(() => reject(new HttpError(504, TIMEOUT_MESSAGE)), 10);
                });
              });
              try {
                await Promise.race([next(), limit]);
              } finally {
                clearTimeout(timer);
              }
            });
            // One stage that still has to finish after the late handler.
            ctx.middleware.add(async (_c, next) => {
              await next();
              await Promise.resolve();
            });
            if (order === 'outside') ctx.middleware.add(keyed);
            if (extra.inner !== undefined) {
              ctx.middleware.add(idempotent({ principal: 'optional', ...extra.inner }));
            }
            ctx.router.post('/payments', async (c) => {
              count += 1;
              (c.state.get('test-start-limit') as (() => void) | undefined)?.();
              await gate;
              return end(c);
            });
          },
        },
      ],
    });
    await app.start();
    return { app, runs: () => count, finish: () => finish() };
  }

  /** Lets the late handler and the cleanups that wait for it finish. */
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

  describe.each(['inside', 'outside'] as const)('with the limit %s idempotent()', (order) => {
    it.each([
      [
        'status(201).json()',
        (c: IRequestContext): HandlerResult => c.response.status(201).json({ late: 'created' }),
      ],
      ['json()', (c: IRequestContext): HandlerResult => c.response.json({ late: 'ok' })],
      [
        'a header and json()',
        (c: IRequestContext): HandlerResult =>
          c.response.header('x-late', 'yes').json({ late: 'header' }),
      ],
      [
        'a 504 of its own',
        (c: IRequestContext): HandlerResult => c.response.status(504).json({ late: 'own 504' }),
      ],
      [
        'an error of its own',
        (): HandlerResult => {
          throw new Error('late failure');
        },
      ],
    ])('a handler that ends with %s: the repeat gets the 504 that was sent', async (_name, end) => {
      const { app, runs, finish } = await buildLate(end, {}, order);
      try {
        const first = await send(app, 'late-1');
        expect(first.status).toBe(504);
        const sent = await first.text();
        const sentType = first.headers.get('content-type');

        const during = await send(app, 'late-1');
        expect(during.status).toBe(409);

        finish();
        await settle();

        const repeat = await send(app, 'late-1');
        expect(repeat.status).toBe(504);
        expect(await repeat.text()).toBe(sent);
        expect(repeat.headers.get('content-type')).toBe(sentType);
        expect(repeat.headers.get('x-late')).toBeNull();
        expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
        expect(runs()).toBe(1);
      } finally {
        finish();
        await app.stop();
      }
    });
  });

  describe.each(['inside', 'outside'] as const)('edges with the limit %s idempotent()', (order) => {
    it('a handler that answers 504 in time frees the key', async () => {
      const { app, runs, finish } = await buildLate(
        (c) => c.response.status(504).json({ own: true }),
        {},
        order,
      );
      finish();
      try {
        for (const expected of [1, 2]) {
          const answer = await send(app, 'own-504');
          expect(answer.status).toBe(504);
          expect(await answer.json()).toEqual({ own: true });
          expect(answer.headers.get('Idempotent-Replayed')).toBeNull();
          expect(runs()).toBe(expected);
        }
      } finally {
        await app.stop();
      }
    });

    it('a streamed 504 is sent whole and stored without its body', async () => {
      let pulls = 0;
      const { app, runs, finish } = await buildLate(
        (c) => c.response.json({ late: 'ok' }),
        {},
        order,
        {
          errors: {
            respond: (_error: HttpError, c: IRequestContext) =>
              c.response.status(504).stream(
                new ReadableStream<Uint8Array>(
                  {
                    pull(controller): void {
                      pulls += 1;
                      controller.enqueue(new TextEncoder().encode('timeout'));
                      controller.close();
                    },
                  },
                  { highWaterMark: 0 },
                ),
              ),
          },
        },
      );
      try {
        const first = await send(app, 'stream-1');
        expect(first.status).toBe(504);
        expect(await first.text()).toBe('timeout');
        finish();
        await settle();
        const repeat = await send(app, 'stream-1');
        expect(repeat.status).toBe(504);
        expect(await repeat.text()).toBe('');
        expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
        expect(repeat.headers.get('Idempotent-Body-Omitted')).toBe('true');
        expect(pulls).toBe(1);
        expect(runs()).toBe(1);
      } finally {
        finish();
        await app.stop();
      }
    });

    it("another plugin's later hook changes the sent 504, not the stored one", async () => {
      let marked = false;
      const { app, runs, finish } = await buildLate(
        (c) => c.response.json({ late: 'ok' }),
        { replayHeaders: ['x-hook'] },
        order,
        {
          hook: (c) => {
            // The replay runs the hook too, so only the first answer is marked.
            if (marked) return;
            marked = true;
            c.response.header('x-hook', 'added');
          },
        },
      );
      try {
        const first = await send(app, 'hook-1');
        expect(first.headers.get('x-hook')).toBe('added');
        const sent = await first.text();
        finish();
        await settle();
        const repeat = await send(app, 'hook-1');
        expect(repeat.status).toBe(504);
        expect(repeat.headers.get('x-hook')).toBeNull();
        expect(await repeat.text()).toBe(sent);
        expect(runs()).toBe(1);
      } finally {
        finish();
        await app.stop();
      }
    });

    it.each([
      ['json()', (c: IRequestContext): HandlerResult => c.response.json({ late: 'ok' })],
      [
        'status(201).json()',
        (c: IRequestContext): HandlerResult => c.response.status(201).json({ late: 'created' }),
      ],
    ])('a later hook that waits while the handler ends with %s: one run', async (_name, end) => {
      let release: () => void = () => {};
      const { app, runs, finish } = await buildLate(end, {}, order, {
        hook: async () => {
          release();
          await settle();
        },
      });
      release = finish;
      try {
        await send(app, 'wait-1');
        await settle();
        const repeat = await send(app, 'wait-1');
        expect(repeat.status).toBe(504);
        expect(await repeat.json()).toMatchObject({ message: TIMEOUT_MESSAGE });
        expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
        expect(runs()).toBe(1);
      } finally {
        finish();
        await app.stop();
      }
    });

    it('without errorHandler the key is freed once the handler has ended', async () => {
      const { app, runs, finish } = await buildLate(
        () => {
          throw new Error('late failure');
        },
        {},
        order,
        { errors: null },
      );
      try {
        expect((await send(app, 'bare-1')).status).toBe(500);
        expect((await send(app, 'bare-1')).status).toBe(409);
        expect(runs()).toBe(1);
        finish();
        await settle();
        expect((await send(app, 'bare-1')).status).toBe(500);
        expect(runs()).toBe(2);
      } finally {
        finish();
        await app.stop();
      }
    });
  });

  it('"release" with the limit outside records a late success with nothing from the 504', async () => {
    const { app, runs, finish } = await buildLate(
      (c) => c.response.status(201).json({ late: 'created' }),
      { onUnknownOutcome: 'release' },
      'outside',
      { errors: { format: 'rfc9457' } },
    );
    try {
      const first = await send(app, 'late-success');
      expect(first.headers.get('content-type')).toBe('application/problem+json');
      finish();
      await settle();
      const repeat = await send(app, 'late-success');
      expect(repeat.status).toBe(201);
      expect(await repeat.json()).toEqual({ late: 'created' });
      expect(repeat.headers.get('content-type')).toMatch(/^application\/json/);
      expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
      expect(runs()).toBe(1);
    } finally {
      finish();
      await app.stop();
    }
  });

  it.each([
    ['record', 'release'],
    ['release', 'record'],
  ] as const)('two layers, outer %s and inner %s, each follow their own setting', async (a, b) => {
    const { app, runs, finish } = await buildLate(
      (c) => c.response.status(201).json({ late: 'created' }),
      { namespace: 'outer', onUnknownOutcome: a },
      'inside',
      { inner: { namespace: 'inner', onUnknownOutcome: b } },
    );
    try {
      expect((await send(app, 'layers-1')).status).toBe(504);
      finish();
      await settle();
      const repeat = await send(app, 'layers-1');
      // Outer 'record' replays the 504 itself. Outer 'release' lets the repeat
      // through to the inner layer, which replays the 504 it recorded.
      expect(repeat.status).toBe(504);
      expect(repeat.headers.get('Idempotent-Replayed')).toBe('true');
      expect(runs()).toBe(1);
    } finally {
      finish();
      await app.stop();
    }
  });

  it('a handler that never finishes keeps the key claimed', async () => {
    const { app, runs, finish } = await buildLate((c) => c.response.json({ late: 'never' }));
    try {
      expect((await send(app, 'never-1')).status).toBe(504);
      await settle();
      const repeat = await send(app, 'never-1');
      expect(repeat.status).toBe(409);
      expect(runs()).toBe(1);
    } finally {
      // Released only so that the application can stop.
      finish();
      await app.stop();
    }
  });

  it('onUnknownOutcome: "release" frees the key at once and stores no late answer', async () => {
    const { app, runs, finish } = await buildLate(
      (c) => c.response.status(201).json({ late: 'created' }),
      { onUnknownOutcome: 'release' },
    );
    try {
      expect((await send(app, 'free-1')).status).toBe(504);
      const repeat = await send(app, 'free-1');
      expect(repeat.status).toBe(504);
      expect(repeat.headers.get('Idempotent-Replayed')).toBeNull();
      expect(runs()).toBe(2);

      finish();
      await settle();
      const third = await send(app, 'free-1');
      expect(third.status).toBe(201);
      expect(third.headers.get('Idempotent-Replayed')).toBeNull();
      expect(runs()).toBe(3);
    } finally {
      finish();
      await app.stop();
    }
  });
});
