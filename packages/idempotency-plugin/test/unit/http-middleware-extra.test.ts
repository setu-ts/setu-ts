/**
 * Additional HTTP-middleware cases (plan §3.6, §3.8, §3.10): the `bodyField`
 * key source, the recorded-without-body warnings, and the `lost` settle warns.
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
import { createHttpMiddleware } from '../../src/middleware/http-middleware.ts';
import { createClockRuntime } from '../fixtures/clock-runtime.ts';

/** A store answering one outcome and recording its settle calls. */
function recordingStore(outcome: IdempotencyClaimResult, settle: 'settled' | 'lost' = 'settled') {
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
      return Promise.resolve(settle);
    },
    release: (key, token) => {
      calls.release.push([key, token]);
      return Promise.resolve(settle);
    },
  };
  return { store, calls };
}

/** A fake context. */
function makeCtx(options: {
  json?: () => Promise<unknown>;
  headers?: Headers;
  snapshot?: ResponseSnapshot;
  user?: { id: string };
  path?: string;
  body?: Uint8Array;
}) {
  const captured = { status: 0, json: undefined as unknown };
  const request = {
    method: 'POST',
    path: options.path ?? '/orders',
    url: `https://x${options.path ?? '/orders'}`,
    headers: options.headers ?? new Headers({ 'Idempotency-Key': 'k' }),
    user: options.user ?? { id: 'u1' },
    json: options.json ?? (() => Promise.resolve({})),
    bytes: () => Promise.resolve(options.body ?? new Uint8Array()),
  };
  const response = {
    status: (code: number) => {
      captured.status = code;
      return response;
    },
    header: () => response,
    json: (body: unknown) => {
      captured.json = body;
      return undefined;
    },
    send: () => undefined,
    snapshot: () =>
      options.snapshot ?? { streaming: false, status: 200, headers: new Headers(), body: 'ok' },
  };
  const ctx = {
    request,
    response,
    state: new Map(),
    services: { has: () => false, get: () => undefined },
  } as unknown as IRequestContext;
  return { ctx, captured };
}

/** A fresh streaming snapshot (a body stream can be read only once). */
function streaming(): ResponseSnapshot {
  return {
    streaming: true,
    status: 200,
    headers: new Headers(),
    body: new ReadableStream<Uint8Array>(),
  } as ResponseSnapshot;
}

/** Builds the middleware under test. */
function middleware(store: IIdempotencyStore, options: IdempotentRouteOptions, logger?: ILogger) {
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

describe('createHttpMiddleware — bodyField key source (M109a §3.6 step 2)', () => {
  it('uses a string field', async () => {
    const { store, calls } = recordingStore({ outcome: 'claimed', takeover: false });
    const { ctx } = makeCtx({
      headers: new Headers({ 'content-type': 'application/json' }),
      json: () => Promise.resolve({ id: 'k1' }),
    });
    await middleware(store, { key: { bodyField: 'id' } })(ctx, () => Promise.resolve());
    expect(calls.claim).toHaveLength(1);
  });

  it('answers 400 for an absent field, a non-string field and a non-object body', async () => {
    const cases = [
      () => Promise.resolve({}),
      () => Promise.resolve({ id: 1 }),
      () => Promise.resolve([]),
    ];
    for (const json of cases) {
      const { store, calls } = recordingStore({ outcome: 'claimed', takeover: false });
      const { ctx, captured } = makeCtx({
        headers: new Headers({ 'content-type': 'application/json' }),
        json,
      });
      await middleware(store, { key: { bodyField: 'id' } })(ctx, () => Promise.resolve());
      expect(captured.status).toBe(400);
      expect(calls.claim).toHaveLength(0);
    }
  });

  it('reads the key from a urlencoded and a multipart form', async () => {
    const encoder = new TextEncoder();
    const urlencoded = makeCtx({
      headers: new Headers({ 'content-type': 'application/x-www-form-urlencoded' }),
      body: encoder.encode('id=key-1&x=1'),
    });
    const { store: urlStore, calls: urlCalls } = recordingStore({
      outcome: 'claimed',
      takeover: false,
    });
    await middleware(urlStore, { key: { bodyField: 'id' } })(urlencoded.ctx, () =>
      Promise.resolve(),
    );
    expect(urlencoded.captured.status).toBe(0);
    expect(urlCalls.claim).toHaveLength(1);

    const boundary = 'test-boundary';
    const body = encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="id"\r\n\r\nkey-1\r\n--${boundary}--\r\n`,
    );
    const multipart = makeCtx({
      headers: new Headers({ 'content-type': `multipart/form-data; boundary=${boundary}` }),
      body,
    });
    const { store: multiStore, calls: multiCalls } = recordingStore({
      outcome: 'claimed',
      takeover: false,
    });
    await middleware(multiStore, { key: { bodyField: 'id' } })(multipart.ctx, () =>
      Promise.resolve(),
    );
    expect(multipart.captured.status).toBe(0);
    expect(multiCalls.claim).toHaveLength(1);
  });

  it('answers 400 for a missing form field, a file part and blank text', async () => {
    const encoder = new TextEncoder();
    const boundary = 'test-boundary';
    const cases: { headers: Headers; body: Uint8Array }[] = [
      {
        headers: new Headers({ 'content-type': 'application/x-www-form-urlencoded' }),
        body: encoder.encode('x=1'),
      },
      {
        headers: new Headers({ 'content-type': 'application/x-www-form-urlencoded' }),
        body: encoder.encode('id='),
      },
      {
        headers: new Headers({ 'content-type': `multipart/form-data; boundary=${boundary}` }),
        body: encoder.encode(`--${boundary}--\r\n`),
      },
      {
        headers: new Headers({ 'content-type': `multipart/form-data; boundary=${boundary}` }),
        body: encoder.encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="id"; filename="id.txt"\r\nContent-Type: text/plain\r\n\r\nkey-1\r\n--${boundary}--\r\n`,
        ),
      },
    ];
    for (const input of cases) {
      const { store, calls } = recordingStore({ outcome: 'claimed', takeover: false });
      const { ctx, captured } = makeCtx(input);
      await middleware(store, { key: { bodyField: 'id' } })(ctx, () => Promise.resolve());
      expect(captured.status).toBe(400);
      expect(calls.claim).toHaveLength(0);
    }
  });
});

describe('createHttpMiddleware — recorded-without-body warnings (M109a §3.10)', () => {
  const captureLogger = () => {
    const warnings: string[] = [];
    const logger = {
      level: 'info',
      warn: (m: string) => void warnings.push(m),
    } as unknown as ILogger;
    return { logger, warnings };
  };

  it('warns once for a streaming response', async () => {
    const { logger, warnings } = captureLogger();
    const { store } = recordingStore({ outcome: 'claimed', takeover: false });
    const streaming = {
      streaming: true,
      status: 200,
      headers: new Headers(),
      body: new ReadableStream<Uint8Array>(),
    } as ResponseSnapshot;
    const mw = middleware(store, {}, logger);
    const first = makeCtx({ snapshot: streaming });
    await mw(first.ctx, () => Promise.resolve());
    const second = makeCtx({ snapshot: streaming });
    await mw(second.ctx, () => Promise.resolve());
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('streaming');
  });

  it('bounds the warnings a caller can cause with distinct paths (M109a audit F1)', async () => {
    // The default namespace carries the request path. An uncapped set kept
    // every distinct path for the life of the process and warned for each.
    const { logger, warnings } = captureLogger();
    const { store } = recordingStore({ outcome: 'claimed', takeover: false });
    const mw = middleware(store, {}, logger);
    for (let n = 0; n < 1_000; n++) {
      await mw(makeCtx({ snapshot: streaming(), path: `/orders/${n}` }).ctx, () =>
        Promise.resolve(),
      );
    }
    // 256 distinct (reason, namespace) pairs, then ONE suppression line.
    expect(warnings).toHaveLength(257);
    expect(warnings.filter((w) => w.includes('suppressed'))).toHaveLength(1);
    expect(warnings.at(-1)).toContain('suppressed');
  });

  it('warns once per route when one instance serves several routes (round 2, N1)', async () => {
    // Keyed by reason alone, a shared instance warned for the first route only.
    const { logger, warnings } = captureLogger();
    const { store } = recordingStore({ outcome: 'claimed', takeover: false });
    const mw = middleware(store, {}, logger);
    for (let n = 0; n < 3; n++) {
      for (const path of ['/items', '/other']) {
        await mw(makeCtx({ snapshot: streaming(), path }).ctx, () => Promise.resolve());
      }
    }
    expect(warnings).toHaveLength(2);
    expect(warnings.every((w) => w.includes('streaming'))).toBe(true);
  });

  it('a throwing logger never changes the outcome (M109a audit round 3, O1)', async () => {
    // A broken log transport used to throw out of the warn between next() and
    // complete(): the handler had run, the client got a 500, and the key
    // stayed claimed until the lease lapsed.
    const throwing = {
      level: 'info',
      warn: () => {
        throw new Error('log transport down');
      },
      error: () => {
        throw new Error('log transport down');
      },
    } as unknown as ILogger;
    // The omission-warning path: the handler's response is recorded.
    const { store, calls } = recordingStore({ outcome: 'claimed', takeover: false });
    let ran = 0;
    await middleware(
      store,
      {},
      throwing,
    )(makeCtx({ snapshot: streaming() }).ctx, () => {
      ran += 1;
      return Promise.resolve();
    });
    expect(ran).toBe(1);
    expect(calls.complete).toHaveLength(1);
    expect(calls.release).toHaveLength(0);
    // The takeover-warning path: the handler still runs and the record settles.
    const takeover = recordingStore({ outcome: 'claimed', takeover: true });
    await middleware(takeover.store, {}, throwing)(makeCtx({}).ctx, () => Promise.resolve());
    expect(takeover.calls.complete).toHaveLength(1);
    // A handler failure is rethrown as ITSELF, not as the logger's error.
    const failing = recordingStore({ outcome: 'claimed', takeover: false }, 'lost');
    const original = new Error('handler failed');
    await expect(
      middleware(failing.store, {}, throwing)(makeCtx({}).ctx, () => Promise.reject(original)),
    ).rejects.toBe(original);
    expect(failing.calls.release).toHaveLength(1);
  });

  it('a store rejection with no string form answers 503, not 500 (audit round 5)', async () => {
    const store: IIdempotencyStore = {
      name: 'hostile',
      connect: () => Promise.resolve(),
      claim: () => Promise.reject(Object.create(null)),
      complete: () => Promise.resolve('settled'),
      release: () => Promise.resolve('settled'),
    };
    const { ctx, captured } = makeCtx({});
    let ran = 0;
    await middleware(store, {})(ctx, () => {
      ran += 1;
      return Promise.resolve();
    });
    expect(captured.status).toBe(503);
    expect(ran).toBe(0);
  });

  it('warns for an oversize body and a redaction miss', async () => {
    const { logger, warnings } = captureLogger();
    const { store } = recordingStore({ outcome: 'claimed', takeover: false });
    const oversize = { streaming: false, status: 200, headers: new Headers(), body: 'x' };
    await middleware(
      store,
      { maxResponseBytes: 0 },
      logger,
    )(makeCtx({ snapshot: oversize } as never).ctx, () => Promise.resolve());
    expect(warnings.join(' ')).toContain('exceeds maxResponseBytes');
  });

  it('warns for a redaction miss', async () => {
    const { logger, warnings } = captureLogger();
    const redaction: IRedactionService = { redactValue: (_p, v) => v, redactRecord: (r) => r };
    const { store } = recordingStore({ outcome: 'claimed', takeover: false });
    const plain = {
      streaming: false,
      status: 200,
      headers: new Headers({ 'content-type': 'text/plain' }),
      body: 'x',
    };
    await middleware(
      store,
      { redaction },
      logger,
    )(makeCtx({ snapshot: plain } as never).ctx, () => Promise.resolve());
    expect(warnings.join(' ')).toContain('not a JSON object');
  });

  it('warns and completes without a body when a redactor throws', async () => {
    const { logger, warnings } = captureLogger();
    const redaction: IRedactionService = {
      redactValue: (_p, v) => v,
      redactRecord: () => {
        throw new Error('redactor failed');
      },
    };
    const { store, calls } = recordingStore({ outcome: 'claimed', takeover: false });
    const json = {
      streaming: false,
      status: 201,
      headers: new Headers({ 'content-type': 'application/json' }),
      body: '{"card":4242}',
    };
    let ran = 0;
    await middleware(
      store,
      { redaction },
      logger,
    )(makeCtx({ snapshot: json } as never).ctx, () => {
      ran += 1;
      return Promise.resolve();
    });
    // The handler's answer stands and the claim completes without a body.
    expect(ran).toBe(1);
    expect(calls.release).toHaveLength(0);
    expect(calls.complete).toHaveLength(1);
    const record = JSON.parse((calls.complete[0] as unknown[])[2] as string) as {
      s: number;
      b: unknown;
      o: unknown;
    };
    expect(record.s).toBe(201);
    expect(record.b).toBeNull();
    expect(record.o).toBe(true);
    expect(warnings.join(' ')).toContain('redacting the response body failed');
  });

  it('warns when the record exceeds the store limit', async () => {
    const { logger, warnings } = captureLogger();
    const { store } = recordingStore({ outcome: 'claimed', takeover: false });
    (store as { maxRecordBytes?: number }).maxRecordBytes = 5;
    const big = { streaming: false, status: 200, headers: new Headers(), body: 'x'.repeat(100) };
    await middleware(
      store,
      {},
      logger,
    )(makeCtx({ snapshot: big } as never).ctx, () => Promise.resolve());
    expect(warnings.join(' ')).toContain('store limit');
  });
});

describe('createHttpMiddleware — lost settle warns (M109a §3.8)', () => {
  it('warns on a lost complete and a lost release', async () => {
    const warnings: string[] = [];
    const logger = {
      level: 'info',
      warn: (m: string) => void warnings.push(m),
    } as unknown as ILogger;

    const completed = recordingStore({ outcome: 'claimed', takeover: false }, 'lost');
    await middleware(
      completed.store,
      {},
      logger,
    )(
      makeCtx({ snapshot: { streaming: false, status: 201, headers: new Headers(), body: null } })
        .ctx,
      () => Promise.resolve(),
    );

    const released = recordingStore({ outcome: 'claimed', takeover: false }, 'lost');
    await middleware(
      released.store,
      {},
      logger,
    )(
      makeCtx({ snapshot: { streaming: false, status: 503, headers: new Headers(), body: null } })
        .ctx,
      () => Promise.resolve(),
    );

    expect(warnings.filter((message) => message.includes('lease lapsed')).length).toBe(2);
  });
});
