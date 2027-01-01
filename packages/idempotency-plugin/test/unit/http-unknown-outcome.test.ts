/**
 * Unit tests for the deferred settle of a thrown handler error: the answer the
 * client was given decides, not the error's class.
 *
 * @module
 */
import { describe, expect, it } from 'vitest';
import type {
  IdempotencyClaimResult,
  IIdempotencyStore,
  ILogger,
  IRedactionService,
  IRequestContext,
  ResponseSnapshot,
} from '@setu-ts/common';
import type { IdempotentRouteOptions } from '@setu-ts/common';
import { resolveDefaults, resolveRouteOptions } from '../../src/core/options.ts';
import { keepSentAnswer } from '../../src/core/sent-answer.ts';
import { createHttpMiddleware } from '../../src/middleware/http-middleware.ts';
import { createClockRuntime } from '../fixtures/clock-runtime.ts';

/** A store recording its settle calls. */
function recordingStore(outcome: IdempotencyClaimResult = { outcome: 'claimed', takeover: false }) {
  const calls = { claim: [] as unknown[], complete: [] as unknown[], release: [] as unknown[] };
  const store: IIdempotencyStore = {
    name: 'recording',
    connect: () => Promise.resolve(),
    claim: (request) => {
      calls.claim.push(request);
      return Promise.resolve(outcome);
    },
    complete: (key, token, record, ttl) => {
      calls.complete.push([key, token, record, ttl]);
      return Promise.resolve('settled');
    },
    release: (key, token) => {
      calls.release.push([key, token]);
      return Promise.resolve('settled');
    },
  };
  return { store, calls };
}

/** A fake context that stores deferred cleanups instead of handing them to a kernel. */
function makeCtx(options: { snapshot?: () => ResponseSnapshot; withDefer?: boolean } = {}) {
  const deferred: (() => void | Promise<void>)[] = [];
  const captured = { status: 0 };
  const request = {
    method: 'POST',
    path: '/orders',
    url: 'https://example.test/orders',
    headers: new Headers({ 'Idempotency-Key': 'k' }),
    user: { id: 'u1' },
    json: () => Promise.resolve({}),
    bytes: () => Promise.resolve(new Uint8Array([1])),
  };
  const response = {
    status: (code: number) => {
      captured.status = code;
      return response;
    },
    header: () => response,
    json: () => undefined,
    send: () => undefined,
    snapshot: options.snapshot ?? ((): ResponseSnapshot => failSnapshot('not configured')),
  };
  const base = {
    request,
    response,
    state: new Map<string, unknown>(),
    services: { has: () => false, get: () => undefined },
  };
  const ctx = (options.withDefer === false
    ? base
    : {
        ...base,
        defer: (cleanup: () => void | Promise<void>): void => void deferred.push(cleanup),
      }) as unknown as IRequestContext;
  return { ctx, deferred, captured };
}

function failSnapshot(what: string): ResponseSnapshot {
  throw new Error(what);
}

const thrown504 = (): ResponseSnapshot =>
  ({
    streaming: false,
    status: 504,
    headers: new Headers({ 'content-type': 'application/json' }),
    body: '{"error":"timeout"}',
  }) as ResponseSnapshot;

function failRedaction(): never {
  throw new Error('redaction failed');
}

/** Builds the middleware under test. */
function middleware(store: IIdempotencyStore, options?: IdempotentRouteOptions, logger?: ILogger) {
  const defaults = resolveDefaults(undefined);
  return createHttpMiddleware(
    {
      transactionalConfigured: false,
      store,
      runtime: createClockRuntime(),
      logger: () => logger,
      defaults,
    },
    resolveRouteOptions(options, defaults),
  );
}

describe('createHttpMiddleware — a thrown error settles on the answer it was given', () => {
  it('releases at once and rethrows the original error when ctx.defer is absent', async () => {
    const { store, calls } = recordingStore();
    const { ctx } = makeCtx({ withDefer: false, snapshot: thrown504 });
    const boom = new Error('handler failed');
    await expect(middleware(store)(ctx, () => Promise.reject(boom))).rejects.toBe(boom);
    expect(calls.release).toHaveLength(1);
    expect(calls.complete).toHaveLength(0);
  });

  it('records the 504 answer through the deferred cleanup', async () => {
    const { store, calls } = recordingStore();
    const { ctx, deferred } = makeCtx({ snapshot: thrown504 });
    const boom = new Error('handler failed');
    await expect(middleware(store)(ctx, () => Promise.reject(boom))).rejects.toBe(boom);
    expect(deferred).toHaveLength(1);
    expect(calls.complete).toHaveLength(0);
    expect(calls.release).toHaveLength(0);
    // The kernel runs the plugin's `onResponse` hook before any cleanup.
    keepSentAnswer(ctx);
    await deferred[0]!();
    expect(calls.complete).toHaveLength(1);
    expect(calls.release).toHaveLength(0);
    const record = JSON.parse((calls.complete[0] as unknown[])[2] as string) as { s: number };
    expect(record.s).toBe(504);
  });

  it('releases through the deferred cleanup when the answer is not a 504', async () => {
    const { store, calls } = recordingStore();
    const { ctx, deferred } = makeCtx({
      snapshot: () =>
        ({ streaming: false, status: 500, headers: new Headers(), body: 'no' }) as ResponseSnapshot,
    });
    const boom = new Error('handler failed');
    await expect(middleware(store)(ctx, () => Promise.reject(boom))).rejects.toBe(boom);
    // The kernel runs the plugin's `onResponse` hook before any cleanup.
    keepSentAnswer(ctx);
    await deferred[0]!();
    expect(calls.release).toHaveLength(1);
    expect(calls.complete).toHaveLength(0);
  });

  it('keeps the claim, and never throws, when the 504 cannot be recorded', async () => {
    const errors: string[] = [];
    const logger = {
      level: 'info',
      error: (m: string) => void errors.push(m),
    } as unknown as ILogger;
    const { store, calls } = recordingStore();
    // The settle itself fails, so the 504 cannot be recorded.
    store.complete = () => Promise.reject(new Error('store down'));
    const { ctx, deferred } = makeCtx({ snapshot: thrown504 });
    const boom = new Error('handler failed');
    await expect(
      middleware(store, undefined, logger)(ctx, () => Promise.reject(boom)),
    ).rejects.toBe(boom);
    keepSentAnswer(ctx);
    await expect(deferred[0]!()).resolves.toBeUndefined();
    expect(calls.release).toHaveLength(0);
    expect(calls.complete).toHaveLength(0);
    expect(errors).toContain('idempotency complete failed');
  });

  it('records the 504 answer without its body when a redactor throws', async () => {
    const redaction: IRedactionService = {
      redactRecord: () => failRedaction(),
      redactValue: () => failRedaction(),
    };
    const { store, calls } = recordingStore();
    const { ctx, deferred } = makeCtx({ snapshot: thrown504 });
    const boom = new Error('handler failed');
    await expect(middleware(store, { redaction })(ctx, () => Promise.reject(boom))).rejects.toBe(
      boom,
    );
    keepSentAnswer(ctx);
    await deferred[0]!();
    expect(calls.release).toHaveLength(0);
    expect(calls.complete).toHaveLength(1);
    const record = JSON.parse((calls.complete[0] as unknown[])[2] as string) as {
      s: number;
      b: unknown;
      o: unknown;
    };
    expect(record.s).toBe(504);
    expect(record.b).toBeNull();
    expect(record.o).toBe(true);
  });

  it('releases at once with onUnknownOutcome: "release" and registers no cleanup', async () => {
    const { store, calls } = recordingStore();
    const { ctx, deferred } = makeCtx({ snapshot: thrown504 });
    const boom = new Error('handler failed');
    await expect(
      middleware(store, { onUnknownOutcome: 'release' })(ctx, () => Promise.reject(boom)),
    ).rejects.toBe(boom);
    expect(calls.release).toHaveLength(1);
    expect(calls.complete).toHaveLength(0);
    expect(deferred).toHaveLength(0);
  });
});
